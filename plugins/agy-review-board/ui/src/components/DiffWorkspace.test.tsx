import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type DiffFileSummary,
  type FileImageDiffState,
  type PatchKeyScope,
  type ReviewComment,
  type ReviewRound,
  type TurnSummary,
} from '../api/types';
import * as formatLib from '../lib/format';
import { DiffErrorBoundary } from './DiffErrorBoundary';
import { DiffWorkspace, normalizeSelectedLineRange, type ActiveTurnInfo } from './DiffWorkspace';

const fileDiffRenderSpy = vi.fn();
const contextFileRenderSpy = vi.fn();
const parsePatchFilesSpy = vi.fn();
let mockVirtualizerOverride: Record<string, unknown> | null = null;

vi.mock('@pierre/diffs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/diffs')>();
  return {
    ...actual,
    parsePatchFiles: (...args: Parameters<typeof actual.parsePatchFiles>) => {
      parsePatchFilesSpy(...args);
      return actual.parsePatchFiles(...args);
    },
  };
});

vi.mock('@pierre/diffs/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/diffs/react')>();
  return {
    ...actual,
    useVirtualizer: () => {
      const real = actual.useVirtualizer();
      return mockVirtualizerOverride ?? real;
    },
    FileDiff: (props: {
      fileDiff: { cacheKey?: string; name?: string };
      lineAnnotations?: Array<{ side: string; lineNumber: number; metadata: unknown }>;
      renderAnnotation?: (annotation: {
        side: string;
        lineNumber: number;
        metadata: unknown;
      }) => React.ReactNode;
    }) => {
      fileDiffRenderSpy(props);
      return (
        <div data-testid="mock-file-diff" data-cache-key={props.fileDiff?.cacheKey ?? ''}>
          {props.lineAnnotations?.map((ann) => (
            <div key={`${ann.side}:${ann.lineNumber}`} data-testid="mock-line-annotation">
              {props.renderAnnotation?.(ann)}
            </div>
          ))}
        </div>
      );
    },
    File: (props: {
      file: { name: string; contents: string };
      lineAnnotations?: Array<{ lineNumber: number; metadata: unknown }>;
      renderAnnotation?: (
        annotation: { lineNumber: number; metadata: unknown },
        file: { name: string; contents: string },
      ) => React.ReactNode;
    }) => {
      contextFileRenderSpy(props.file.name);
      return (
        <div data-testid="mock-pierre-file" data-file-name={props.file.name}>
          {(props.lineAnnotations ?? []).map((ann) => (
            <div key={`ctx-ann:${ann.lineNumber}`} data-testid={`ctx-ann-${ann.lineNumber}`}>
              {props.renderAnnotation?.(ann, props.file)}
            </div>
          ))}
        </div>
      );
    },
  };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeFile(path: string, overrides: Partial<DiffFileSummary> = {}): DiffFileSummary {
  return {
    path,
    status: 'M',
    additions: 5,
    deletions: 2,
    isBinary: false,
    contentHash: `hash-${path}`,
    hasUncommitted: false,
    ...overrides,
  };
}

function makeComment(
  id: string,
  filePath: string,
  overrides: Partial<ReviewComment> = {},
): ReviewComment {
  return {
    id,
    filePath,
    side: 'additions',
    lineNumber: 3,
    endLineNumber: undefined,
    quote: 'const x = 1;',
    anchor: { before: [], after: [] },
    body: `Comment ${id}`,
    resolved: false,
    roundId: null,
    createdAt: '2026-12-23T19:00:00Z',
    ...overrides,
  };
}

describe('DiffErrorBoundary', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('catches a synchronous throw and renders an error notice with the raw patch', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rawPatch = [
      'diff --git a/link b/link',
      'deleted file mode 120000',
      '--- a/link',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-target',
      'diff --git a/link b/link',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/link',
      '@@ -0,0 +1 @@',
      '+regular',
    ].join('\n');

    // biome-ignore lint/correctness/noComponentHookFactories: test-only helper component for error boundary verification
    function ThrowingChild(): never {
      throw new Error('FileDiff: Provided patch must contain exactly 1 file diff');
    }

    await act(async () => {
      root.render(
        <DiffErrorBoundary filePath="link" rawPatch={rawPatch}>
          <ThrowingChild />
        </DiffErrorBoundary>,
      );
    });

    expect(consoleSpy).toHaveBeenCalled();
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('exactly 1 file diff');
    const pre = container.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe(rawPatch);
  });
});

describe('normalizeSelectedLineRange', () => {
  const twoHunkPatch = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,4 +1,5 @@',
    ' line 1',
    '+line 2',
    '+line 3',
    ' line 4',
    ' line 5',
    '@@ -20,4 +21,5 @@',
    ' line 21',
    '-old 22',
    '+new 22',
    '+new 23',
    ' line 24',
  ].join('\n');

  it('treats omitted endSide as same-side selection', () => {
    const result = normalizeSelectedLineRange(twoHunkPatch, {
      start: 1,
      end: 5,
      side: 'additions',
    });
    expect(result).toEqual({
      side: 'additions',
      startLine: 1,
      endLine: 5,
    });
  });

  it('anchors cross-side drags to the end endpoint on endSide', () => {
    const result = normalizeSelectedLineRange(twoHunkPatch, {
      start: 22,
      end: 23,
      side: 'deletions',
      endSide: 'additions',
    });
    expect(result).toEqual({
      side: 'additions',
      startLine: 23,
      endLine: 23,
    });
  });

  it('clamps downward cross-hunk drags to the contiguous run containing range.end', () => {
    const result = normalizeSelectedLineRange(twoHunkPatch, {
      start: 2,
      end: 23,
      side: 'additions',
      endSide: 'additions',
    });
    expect(result).toEqual({
      side: 'additions',
      startLine: 21,
      endLine: 23,
    });
  });

  it('clamps upward cross-hunk drags to the contiguous run containing range.end', () => {
    const result = normalizeSelectedLineRange(twoHunkPatch, {
      start: 23,
      end: 2,
      side: 'additions',
      endSide: 'additions',
    });
    expect(result).toEqual({
      side: 'additions',
      startLine: 2,
      endLine: 5,
    });
  });
});

describe('DiffWorkspace', () => {
  let container: HTMLDivElement;
  let root: Root;

  let observerInstances: Array<{
    callback: IntersectionObserverCallback;
    options?: IntersectionObserverInit;
    observed: Element[];
    disconnect: ReturnType<typeof vi.fn>;
  }>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    observerInstances = [];

    class MockIntersectionObserver {
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      observed: Element[] = [];
      disconnect = vi.fn();

      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.callback = callback;
        this.options = options;
        observerInstances.push(this);
      }

      observe(el: Element) {
        this.observed.push(el);
      }

      unobserve() {}
      takeRecords() {
        return [];
      }
    }

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('attaches IntersectionObserver even when lazyMode is false (20-file branch)', async () => {
    const files = Array.from({ length: 20 }, (_, i) => makeFile(`src/file-${i + 1}.ts`));
    const onRequestPatch = vi.fn();
    const onRequestPatches = vi.fn();

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={files}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={onRequestPatch}
          onRequestPatches={onRequestPatches}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    const cardObservers = observerInstances.filter(
      (inst) => inst.options?.rootMargin === '300px 0px',
    );
    expect(cardObservers.length).toBe(1);
    const loaderObserver = cardObservers[0];
    expect(loaderObserver.observed.length).toBe(20);

    const file18 = files[17];
    const target18 = loaderObserver.observed.find(
      (el) => el.getAttribute('data-file-key') === getFileSelectionKey(file18),
    );
    expect(target18).toBeDefined();

    await act(async () => {
      loaderObserver.callback(
        [{ isIntersecting: true, target: target18! } as IntersectionObserverEntry],
        loaderObserver as unknown as IntersectionObserver,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(onRequestPatches).toHaveBeenCalledWith([file18]);
  });

  it('memoizes CachedFileDiff when isViewed or isActive changes', async () => {
    fileDiffRenderSpy.mockClear();
    const file = makeFile('src/memo-viewed.ts');
    const patchKey = getFilePatchKey('abc123', file);
    const patch = [
      'diff --git a/src/memo-viewed.ts b/src/memo-viewed.ts',
      '--- a/src/memo-viewed.ts',
      '+++ b/src/memo-viewed.ts',
      '@@ -1 +1 @@',
      '-const a = 0;',
      '+const a = 1;',
    ].join('\n');

    const baseProps = {
      baseSha: 'abc123',
      files: [file],
      patchesByKey: {
        [patchKey]: {
          path: file.path,
          worktreePath: null,
          patch,
          isBinary: false,
          truncated: false,
        },
      },
      loadingKeys: new Set<string>(),
      onRequestPatch: vi.fn(),
      viewStyle: 'split' as const,
      theme: 'light' as const,
      comments: [] as ReviewComment[],
      viewedMap: {},
      onToggleViewed: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
      activeFileKey: null as string | null,
      activeBrief: null,
      contributingCommits: [],
      onJumpToPlan: vi.fn(),
    };

    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} />);
    });
    expect(fileDiffRenderSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...baseProps}
          viewedMap={{
            [file.path]: {
              shaOrHash: file.contentHash,
              viewedAt: '2026-12-23T20:00:00Z',
            },
          }}
        />,
      );
    });
    expect(fileDiffRenderSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} activeFileKey={getFileSelectionKey(file)} />);
    });
    expect(fileDiffRenderSpy).toHaveBeenCalledTimes(1);
  });

  it('caches parsePatchFiles results across collapse/re-expand and misses when patch text changes', async () => {
    parsePatchFilesSpy.mockClear();
    const file = makeFile('src/cache-parse.ts');
    const patchKey = getFilePatchKey('abc123', file);
    const patchV1 = [
      'diff --git a/src/cache-parse.ts b/src/cache-parse.ts',
      '--- a/src/cache-parse.ts',
      '+++ b/src/cache-parse.ts',
      '@@ -1 +1 @@',
      '-const v = 1;',
      '+const v = 2;',
    ].join('\n');
    const patchV2 = [
      'diff --git a/src/cache-parse.ts b/src/cache-parse.ts',
      '--- a/src/cache-parse.ts',
      '+++ b/src/cache-parse.ts',
      '@@ -1 +1 @@',
      '-const v = 1;',
      '+const v = 3;',
    ].join('\n');

    const baseProps = {
      baseSha: 'abc123',
      files: [file],
      loadingKeys: new Set<string>(),
      onRequestPatch: vi.fn(),
      viewStyle: 'split' as const,
      theme: 'light' as const,
      comments: [] as ReviewComment[],
      viewedMap: {},
      onToggleViewed: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
      activeFileKey: null,
      activeBrief: null,
      contributingCommits: [],
      onJumpToPlan: vi.fn(),
    };

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...baseProps}
          patchesByKey={{
            [patchKey]: {
              path: file.path,
              worktreePath: null,
              patch: patchV1,
              isBinary: false,
              truncated: false,
            },
          }}
        />,
      );
    });
    expect(parsePatchFilesSpy).toHaveBeenCalledTimes(1);

    const collapseBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Collapse ${file.path}"]`,
    );
    expect(collapseBtn).not.toBeNull();
    await act(async () => {
      collapseBtn!.click();
    });

    const expandBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Expand ${file.path}"]`,
    );
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });
    expect(parsePatchFilesSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...baseProps}
          patchesByKey={{
            [patchKey]: {
              path: file.path,
              worktreePath: null,
              patch: patchV2,
              isBinary: false,
              truncated: false,
            },
          }}
        />,
      );
    });
    expect(parsePatchFilesSpy).toHaveBeenCalledTimes(2);
  });

  it('skips re-rendering untouched FileDiffCard on cloned DiffFileSummary with identical fields', async () => {
    const statusSpy = vi.spyOn(formatLib, 'statusBadgeKey');
    const fileA = makeFile('src/stable-a.ts');
    const fileB = makeFile('src/stable-b.ts');
    const baseProps = {
      baseSha: 'abc123',
      patchesByKey: {},
      loadingKeys: new Set<string>(),
      onRequestPatch: vi.fn(),
      viewStyle: 'split' as const,
      theme: 'light' as const,
      comments: [] as ReviewComment[],
      viewedMap: {},
      onToggleViewed: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
      activeFileKey: null,
      activeBrief: null,
      contributingCommits: [],
      onJumpToPlan: vi.fn(),
    };

    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} files={[fileA, fileB]} />);
    });
    expect(statusSpy).toHaveBeenCalledTimes(2);

    const clonedA: DiffFileSummary = { ...fileA };
    const clonedB: DiffFileSummary = { ...fileB };
    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} files={[clonedA, clonedB]} />);
    });
    expect(statusSpy).toHaveBeenCalledTimes(2);
  });

  it('re-requests patch after LRU eviction sets patchResponse back to undefined', async () => {
    const file = makeFile('src/evicted.ts');
    const patchKey = getFilePatchKey('abc123', file);
    const onRequestPatches = vi.fn();
    const baseProps = {
      baseSha: 'abc123',
      files: [file],
      loadingKeys: new Set<string>(),
      onRequestPatch: vi.fn(),
      onRequestPatches,
      viewStyle: 'split' as const,
      theme: 'light' as const,
      comments: [] as ReviewComment[],
      viewedMap: {},
      onToggleViewed: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
      activeFileKey: null,
      activeBrief: null,
      contributingCommits: [],
      onJumpToPlan: vi.fn(),
    };

    // Initially unloaded: intersects -> requests patch.
    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} patchesByKey={{}} />);
    });
    const loaderObserver = observerInstances.find(
      (inst) => inst.options?.rootMargin === '300px 0px',
    )!;
    const cardEl = loaderObserver.observed[0];
    await act(async () => {
      loaderObserver.callback(
        [{ isIntersecting: true, target: cardEl } as IntersectionObserverEntry],
        loaderObserver as unknown as IntersectionObserver,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(onRequestPatches).toHaveBeenCalledTimes(1);

    // Patch arrives.
    await act(async () => {
      root.render(
        <DiffWorkspace
          {...baseProps}
          patchesByKey={{
            [patchKey]: {
              path: file.path,
              worktreePath: null,
              patch:
                'diff --git a/src/evicted.ts b/src/evicted.ts\n--- a/src/evicted.ts\n+++ b/src/evicted.ts\n@@ -1 +1 @@\n-a\n+b',
              isBinary: false,
              truncated: false,
            },
          }}
        />,
      );
    });

    // Evicted back to undefined -> re-intersects and re-fetches.
    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} patchesByKey={{}} />);
    });
    await act(async () => {
      loaderObserver.callback(
        [{ isIntersecting: true, target: cardEl } as IntersectionObserverEntry],
        loaderObserver as unknown as IntersectionObserver,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(onRequestPatches).toHaveBeenCalledTimes(2);
  });

  it('auto-collapses large files and renders "Large diff" badge', async () => {
    const largeFile = makeFile('src/huge.ts', {
      additions: 500,
      deletions: 350,
    });

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[largeFile]}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    const expandBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Expand ${largeFile.path}"]`,
    );
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).toContain('Large diff');
  });

  it('renders reverted-file orphaned comments when missing from allBranchFiles and suppresses them when disabled', async () => {
    const visibleFile = makeFile('src/kept.ts');
    const worktreeFile = makeFile('src/wt.ts', {
      worktreePath: '/tmp/wt',
      workerName: 'worker-a',
    });
    const revertedComment = makeComment('c-reverted', 'src/reverted.ts');
    const wtComment = makeComment('c-wt', 'src/wt.ts');
    const keptComment = makeComment('c-kept', 'src/kept.ts');

    const onUpdateComment = vi.fn();
    const onDeleteComment = vi.fn();

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[visibleFile]}
          allBranchFiles={[visibleFile, worktreeFile]}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[revertedComment, wtComment, keptComment]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={onUpdateComment}
          onDeleteComment={onDeleteComment}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    const orphanSection = container.querySelector(
      '[aria-label="Orphaned Comments (Removed / Reverted Files)"]',
    );
    expect(orphanSection).not.toBeNull();
    expect(orphanSection?.textContent).toContain('src/reverted.ts');
    expect(orphanSection?.textContent).toContain('Comment c-reverted');
    expect(orphanSection?.textContent).not.toContain('Comment c-wt');
    expect(orphanSection?.textContent).not.toContain('Comment c-kept');

    const resolveBtn = Array.from(
      orphanSection!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Resolve');
    expect(resolveBtn).toBeDefined();
    await act(async () => {
      resolveBtn!.click();
    });
    expect(onUpdateComment).toHaveBeenCalledWith('c-reverted', { resolved: true });

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[visibleFile]}
          allBranchFiles={[visibleFile, worktreeFile]}
          showMissingFileOrphans={false}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[revertedComment, wtComment, keptComment]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={onUpdateComment}
          onDeleteComment={onDeleteComment}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    expect(
      container.querySelector('[aria-label="Orphaned Comments (Removed / Reverted Files)"]'),
    ).toBeNull();
  });

  it('passes FileDiffMetadata with cacheKey derived from patchKey to <FileDiff> and catches multi-file patches', async () => {
    fileDiffRenderSpy.mockClear();
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const goodFile = makeFile('src/good.ts');
    const badFile = makeFile('src/bad.ts');
    const goodPatchKey = getFilePatchKey('abc123', goodFile);
    const badPatchKey = getFilePatchKey('abc123', badFile);

    const goodPatch = [
      'diff --git a/src/good.ts b/src/good.ts',
      '--- a/src/good.ts',
      '+++ b/src/good.ts',
      '@@ -1 +1 @@',
      '-const a = 0;',
      '+const a = 1;',
    ].join('\n');

    const badMultiFilePatch = [
      'diff --git a/src/bad.ts b/src/bad.ts',
      'deleted file mode 120000',
      '--- a/src/bad.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-target',
      'diff --git a/src/bad.ts b/src/bad.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/bad.ts',
      '@@ -0,0 +1 @@',
      '+regular',
    ].join('\n');

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[goodFile, badFile]}
          patchesByKey={{
            [goodPatchKey]: {
              path: 'src/good.ts',
              worktreePath: null,
              patch: goodPatch,
              isBinary: false,
              truncated: false,
            },
            [badPatchKey]: {
              path: 'src/bad.ts',
              worktreePath: null,
              patch: badMultiFilePatch,
              isBinary: false,
              truncated: false,
            },
          }}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    expect(fileDiffRenderSpy).toHaveBeenCalled();
    const renderedProps = fileDiffRenderSpy.mock.calls[0][0] as {
      fileDiff: { cacheKey?: string; name?: string };
    };
    expect(renderedProps.fileDiff.name).toBe('src/good.ts');
    expect(renderedProps.fileDiff.cacheKey).toBeTruthy();
    expect(renderedProps.fileDiff.cacheKey).toContain(goodPatchKey);

    const renderedNames = fileDiffRenderSpy.mock.calls.map(
      (call) => (call[0] as { fileDiff: { name?: string } }).fileDiff.name,
    );
    expect(renderedNames).not.toContain('src/bad.ts');

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('exactly 1 file diff');
    expect(consoleSpy).toHaveBeenCalled();
  });

  it('passes .virtualizerRoot as IntersectionObserver root when mounted in DOM', async () => {
    const file = makeFile('src/root-check.ts');
    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[file]}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          onRequestPatches={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    const cardObservers = observerInstances.filter(
      (inst) => inst.options?.rootMargin === '300px 0px',
    );
    expect(cardObservers.length).toBe(1);
    expect(cardObservers[0].options?.root).toBeInstanceOf(Element);
    expect((cardObservers[0].options?.root as Element | undefined)?.className).toContain(
      'virtualizerRoot',
    );
  });

  it('does not infinite-loop failed patch in view, retries after scrolling out and back, and re-observes on contentHash change', async () => {
    vi.useFakeTimers();
    try {
      const file = makeFile('src/retry.ts', { contentHash: 'hash-v1' });
      const selectionKey = getFileSelectionKey(file);
      const onRequestPatches = vi.fn();
      const baseProps = {
        baseSha: 'abc123',
        patchesByKey: {},
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        onRequestPatches,
        viewStyle: 'split' as const,
        theme: 'light' as const,
        comments: [] as ReviewComment[],
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeFileKey: null,
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
      };

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} files={[file]} />);
      });

      const cardObservers = observerInstances.filter(
        (inst) => inst.options?.rootMargin === '300px 0px',
      );
      expect(cardObservers.length).toBe(1);
      const loaderObserver = cardObservers[0];
      const target = loaderObserver.observed.find(
        (el) => el.getAttribute('data-file-key') === selectionKey,
      );
      expect(target).toBeDefined();

      // Enter viewport -> requests patch once
      await act(async () => {
        loaderObserver.callback(
          [{ isIntersecting: true, target: target! } as IntersectionObserverEntry],
          loaderObserver as unknown as IntersectionObserver,
        );
        vi.runAllTimers();
      });
      expect(onRequestPatches).toHaveBeenCalledTimes(1);

      // Stay in viewport with patch still missing (failed/aborted) -> must NOT retry
      await act(async () => {
        loaderObserver.callback(
          [{ isIntersecting: true, target: target! } as IntersectionObserverEntry],
          loaderObserver as unknown as IntersectionObserver,
        );
        vi.runAllTimers();
      });
      expect(onRequestPatches).toHaveBeenCalledTimes(1);

      // Scroll out of view and back in -> retries cleanly
      await act(async () => {
        loaderObserver.callback(
          [{ isIntersecting: false, target: target! } as IntersectionObserverEntry],
          loaderObserver as unknown as IntersectionObserver,
        );
        loaderObserver.callback(
          [{ isIntersecting: true, target: target! } as IntersectionObserverEntry],
          loaderObserver as unknown as IntersectionObserver,
        );
        vi.runAllTimers();
      });
      expect(onRequestPatches).toHaveBeenCalledTimes(2);

      // Update contentHash (changes patchKey) on already-expanded unloaded card -> re-requests
      const updatedFile = makeFile('src/retry.ts', { contentHash: 'hash-v2' });
      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} files={[updatedFile]} />);
      });
      const updatedTarget = loaderObserver.observed.find(
        (el) => el.getAttribute('data-file-key') === selectionKey,
      );
      expect(updatedTarget).toBeDefined();
      await act(async () => {
        loaderObserver.callback(
          [{ isIntersecting: true, target: updatedTarget! } as IntersectionObserverEntry],
          loaderObserver as unknown as IntersectionObserver,
        );
        vi.runAllTimers();
      });
      expect(onRequestPatches).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DiffWorkspace image preview & SVG toggle', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalIO: typeof globalThis.IntersectionObserver;
  let observerInstances: Array<{
    callback: IntersectionObserverCallback;
    options?: IntersectionObserverInit;
    observed: Element[];
    observe: ReturnType<typeof vi.fn>;
    unobserve: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fileDiffRenderSpy.mockClear();
    parsePatchFilesSpy.mockClear();
    observerInstances = [];
    originalIO = globalThis.IntersectionObserver;

    class MockIntersectionObserver {
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      observed: Element[] = [];
      observe = vi.fn((el: Element) => {
        if (!this.observed.includes(el)) this.observed.push(el);
      });
      unobserve = vi.fn((el: Element) => {
        this.observed = this.observed.filter((x) => x !== el);
      });
      disconnect = vi.fn(() => {
        this.observed = [];
      });
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.callback = callback;
        this.options = options;
        observerInstances.push(this);
      }
    }

    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    globalThis.IntersectionObserver = originalIO;
    vi.restoreAllMocks();
  });

  function makeLoadedImageDiff(
    oldUrl = 'blob:mock-old',
    newUrl = 'blob:mock-new',
  ): FileImageDiffState {
    return {
      old: {
        status: 'ok',
        objectUrl: oldUrl,
        byteLength: 1024,
        mimeType: 'image/png',
      },
      new: {
        status: 'ok',
        objectUrl: newUrl,
        byteLength: 1536,
        mimeType: 'image/png',
      },
    };
  }

  function makeBaseProps(overrides: Partial<Parameters<typeof DiffWorkspace>[0]> = {}) {
    return {
      baseSha: 'base123',
      files: [],
      patchesByKey: {},
      loadingKeys: new Set<string>(),
      onRequestPatch: vi.fn(),
      onRequestPatches: vi.fn(),
      imagesByKey: {},
      imageLoadingKeys: new Set<string>(),
      onRequestImage: vi.fn(),
      onRequestImages: vi.fn(),
      viewStyle: 'split' as const,
      theme: 'light' as const,
      comments: [],
      viewedMap: {},
      onToggleViewed: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
      activeFileKey: null,
      activeBrief: null,
      contributingCommits: [],
      onJumpToPlan: vi.fn(),
      ...overrides,
    };
  }

  it('auto-expands modified raster image, shows image pill, observes as image, and renders ImageDiffViewer in split/unified modes', async () => {
    vi.useFakeTimers();
    try {
      const pngFile = makeFile('assets/logo.png', { isBinary: true, additions: 0, deletions: 0 });
      const binFile = makeFile('assets/archive.zip', {
        isBinary: true,
        additions: 0,
        deletions: 0,
      });
      const pngKey = getFilePatchKey('base123', pngFile);
      const onRequestPatches = vi.fn();
      const onRequestImages = vi.fn();

      const props = makeBaseProps({
        files: [pngFile, binFile],
        onRequestPatches,
        onRequestImages,
      });

      await act(async () => {
        root.render(<DiffWorkspace {...props} />);
      });

      const pngCard = container.querySelector('section[aria-label="assets/logo.png"]');
      const binCard = container.querySelector('section[aria-label="assets/archive.zip"]');
      expect(pngCard).not.toBeNull();
      expect(binCard).not.toBeNull();

      // Modified raster image is auto-expanded with "image" pill
      expect(pngCard!.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(pngCard!.textContent).toContain('image');
      expect(pngCard!.textContent).not.toContain('binary');

      // Non-image binary stays auto-collapsed as Binary
      expect(binCard!.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(binCard!.textContent).toContain('Binary');

      // IntersectionObserver observes only logo.png, never archive.zip
      const cardObservers = observerInstances.filter(
        (inst) => inst.options?.rootMargin === '300px 0px',
      );
      expect(cardObservers.length).toBe(1);
      const loaderObserver = cardObservers[0];
      const pngSelectionKey = getFileSelectionKey(pngFile);
      const binSelectionKey = getFileSelectionKey(binFile);
      const pngTarget = loaderObserver.observed.find(
        (el) => el.getAttribute('data-file-key') === pngSelectionKey,
      );
      const binTarget = loaderObserver.observed.find(
        (el) => el.getAttribute('data-file-key') === binSelectionKey,
      );
      expect(pngTarget).toBeDefined();
      expect(binTarget).toBeUndefined();

      // Intersecting logo.png triggers onRequestImages, NOT onRequestPatches
      await act(async () => {
        loaderObserver.callback(
          [{ isIntersecting: true, target: pngTarget! } as IntersectionObserverEntry],
          loaderObserver as unknown as IntersectionObserver,
        );
        vi.runAllTimers();
      });
      expect(onRequestImages).toHaveBeenCalledTimes(1);
      expect(onRequestImages).toHaveBeenCalledWith([pngFile]);
      expect(onRequestPatches).not.toHaveBeenCalled();

      // Expanding archive.zip shows binary-unavailable notice and never registers observer
      const binExpandBtn = binCard!.querySelector('button[aria-expanded]') as HTMLButtonElement;
      await act(async () => {
        binExpandBtn.click();
      });
      expect(binCard!.textContent).toContain('Binary file');
      expect(
        loaderObserver.observed.find((el) => el.getAttribute('data-file-key') === binSelectionKey),
      ).toBeUndefined();

      // Loaded image renders ImageDiffViewer in Split side-by-side mode
      const imageDiff = makeLoadedImageDiff();
      await act(async () => {
        root.render(
          <DiffWorkspace {...props} imagesByKey={{ [pngKey]: imageDiff }} viewStyle="split" />,
        );
      });
      expect(pngCard!.querySelectorAll('img').length).toBe(2);
      expect(pngCard!.querySelector('input[type="range"]')).toBeNull();

      // Unified viewStyle renders reveal slider
      await act(async () => {
        root.render(
          <DiffWorkspace {...props} imagesByKey={{ [pngKey]: imageDiff }} viewStyle="unified" />,
        );
      });
      expect(pngCard!.querySelector('input[type="range"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-collapses deleted raster image and calls onRequestImage on expand', async () => {
    const deletedPng = makeFile('assets/old.png', {
      status: 'D',
      isBinary: true,
      additions: 0,
      deletions: 0,
    });
    const onRequestImage = vi.fn();
    const onRequestPatch = vi.fn();

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [deletedPng],
            onRequestImage,
            onRequestPatch,
          })}
        />,
      );
    });

    const card = container.querySelector('section[aria-label="assets/old.png"]');
    expect(card).not.toBeNull();
    const expandBtn = card!.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
    expect(card!.textContent).toContain('Deleted');

    await act(async () => {
      expandBtn.click();
    });

    expect(onRequestImage).toHaveBeenCalledTimes(1);
    expect(onRequestImage).toHaveBeenCalledWith(deletedPng);
    expect(onRequestPatch).not.toHaveBeenCalled();
  });

  it('defaults non-binary .svg to Preview mode with segmented toggle and switches to Code and back', async () => {
    const svgFile = makeFile('assets/icon.svg', {
      isBinary: false,
      additions: 3,
      deletions: 1,
    });
    const svgKey = getFilePatchKey('base123', svgFile);
    const onRequestPatch = vi.fn();
    const onRequestImage = vi.fn();
    const imageDiff: FileImageDiffState = {
      old: { status: 'ok', objectUrl: 'blob:svg-old', byteLength: 200, mimeType: 'image/svg+xml' },
      new: { status: 'ok', objectUrl: 'blob:svg-new', byteLength: 250, mimeType: 'image/svg+xml' },
    };
    const svgPatch = [
      'diff --git a/assets/icon.svg b/assets/icon.svg',
      '--- a/assets/icon.svg',
      '+++ b/assets/icon.svg',
      '@@ -1 +1 @@',
      '-<svg viewBox="0 0 10 10"></svg>',
      '+<svg viewBox="0 0 20 20"></svg>',
    ].join('\n');

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [svgFile],
            imagesByKey: { [svgKey]: imageDiff },
            onRequestPatch,
            onRequestImage,
          })}
        />,
      );
    });

    const card = container.querySelector('section[aria-label="assets/icon.svg"]')!;
    expect(card.querySelectorAll('img').length).toBe(2);
    expect(card.querySelector('[data-testid="mock-file-diff"]')).toBeNull();

    const buttons = Array.from(card.querySelectorAll('button'));
    const previewBtn = buttons.find((b) => b.textContent?.trim() === 'Preview');
    const codeBtn = buttons.find((b) => b.textContent?.trim() === 'Code');
    expect(previewBtn).toBeDefined();
    expect(codeBtn).toBeDefined();
    expect(previewBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(codeBtn!.getAttribute('aria-pressed')).toBe('false');

    // Click Code -> calls onRequestPatch
    await act(async () => {
      codeBtn!.click();
    });
    expect(onRequestPatch).toHaveBeenCalledTimes(1);
    expect(onRequestPatch).toHaveBeenCalledWith(svgFile);

    // Render with patch loaded -> shows CachedFileDiff
    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [svgFile],
            imagesByKey: { [svgKey]: imageDiff },
            patchesByKey: {
              [svgKey]: {
                path: 'assets/icon.svg',
                worktreePath: null,
                patch: svgPatch,
                isBinary: false,
                truncated: false,
              },
            },
            onRequestPatch,
            onRequestImage,
          })}
        />,
      );
    });
    expect(card.querySelector('[data-testid="mock-file-diff"]')).not.toBeNull();
    expect(card.querySelectorAll('img').length).toBe(0);

    // Click Preview -> switches back to ImageDiffViewer
    await act(async () => {
      previewBtn!.click();
    });
    expect(card.querySelectorAll('img').length).toBe(2);
    expect(card.querySelector('[data-testid="mock-file-diff"]')).toBeNull();
  });

  it('shows single unified line-comment banner on .svg in Preview mode with View Code button', async () => {
    const svgFile = makeFile('assets/badge.svg', { isBinary: false });
    const svgKey = getFilePatchKey('base123', svgFile);
    const onRequestPatch = vi.fn();
    const comments = [
      makeComment('sc-1', 'assets/badge.svg', { lineNumber: 1 }),
      makeComment('sc-2', 'assets/badge.svg', { lineNumber: 2 }),
    ];

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [svgFile],
            imagesByKey: { [svgKey]: makeLoadedImageDiff('blob:b-old', 'blob:b-new') },
            comments,
            onRequestPatch,
          })}
        />,
      );
    });

    const card = container.querySelector('section[aria-label="assets/badge.svg"]')!;
    expect(card.textContent).toContain('2 line comments — switch to Code to view inline');
    expect(card.textContent).not.toContain('load diff to anchor inline');

    const viewCodeBtn = Array.from(card.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'View Code',
    );
    expect(viewCodeBtn).toBeDefined();

    await act(async () => {
      viewCodeBtn!.click();
    });
    expect(onRequestPatch).toHaveBeenCalledTimes(1);
    expect(onRequestPatch).toHaveBeenCalledWith(svgFile);
  });

  it('keeps unrelated FileDiffCard memoized when another file imageDiff arrives', async () => {
    const textFile = makeFile('src/code.ts');
    const pngFile = makeFile('assets/pic.png', { isBinary: true, additions: 0, deletions: 0 });
    const textKey = getFilePatchKey('base123', textFile);
    const pngKey = getFilePatchKey('base123', pngFile);
    const patch = [
      'diff --git a/src/code.ts b/src/code.ts',
      '--- a/src/code.ts',
      '+++ b/src/code.ts',
      '@@ -1 +1 @@',
      '-const a = 1;',
      '+const a = 2;',
    ].join('\n');

    const props = makeBaseProps({
      files: [textFile, pngFile],
      patchesByKey: {
        [textKey]: {
          path: 'src/code.ts',
          worktreePath: null,
          patch,
          isBinary: false,
          truncated: false,
        },
      },
    });

    await act(async () => {
      root.render(<DiffWorkspace {...props} />);
    });
    const initialRenders = fileDiffRenderSpy.mock.calls.length;
    expect(initialRenders).toBe(1);

    await act(async () => {
      root.render(<DiffWorkspace {...props} imagesByKey={{ [pngKey]: makeLoadedImageDiff() }} />);
    });
    expect(fileDiffRenderSpy.mock.calls.length).toBe(initialRenders);
  });

  it('expands collapsed toggleable .svg when clicking View Code, header Code, or header Preview', async () => {
    const deletedSvg = makeFile('assets/removed.svg', {
      status: 'D',
      isBinary: false,
      additions: 0,
      deletions: 4,
    });
    const onRequestPatch = vi.fn();
    const onRequestImage = vi.fn();
    const comments = [makeComment('dsvg-1', 'assets/removed.svg', { lineNumber: 1 })];

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [deletedSvg],
            comments,
            onRequestPatch,
            onRequestImage,
          })}
        />,
      );
    });

    const card = container.querySelector('section[aria-label="assets/removed.svg"]')!;
    const expandBtn = () => card.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(expandBtn().getAttribute('aria-expanded')).toBe('false');

    // Clicking View Code expands card, switches to Code mode, and requests patch
    const viewCodeBtn = Array.from(card.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'View Code',
    )!;
    await act(async () => {
      viewCodeBtn.click();
    });
    expect(expandBtn().getAttribute('aria-expanded')).toBe('true');
    expect(onRequestPatch).toHaveBeenCalledTimes(1);
    expect(onRequestPatch).toHaveBeenCalledWith(deletedSvg);

    const codeBtn = Array.from(card.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Code',
    )!;
    const previewBtn = Array.from(card.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Preview',
    )!;
    expect(codeBtn.getAttribute('aria-pressed')).toBe('true');

    // Collapse again, then click header Preview -> expands card
    await act(async () => {
      expandBtn().click();
    });
    expect(expandBtn().getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      previewBtn.click();
    });
    expect(expandBtn().getAttribute('aria-expanded')).toBe('true');
    expect(previewBtn.getAttribute('aria-pressed')).toBe('true');
    expect(onRequestImage).toHaveBeenCalledWith(deletedSvg);

    // Collapse again, then click header Code -> expands card
    await act(async () => {
      expandBtn().click();
    });
    expect(expandBtn().getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      codeBtn.click();
    });
    expect(expandBtn().getAttribute('aria-expanded')).toBe('true');
    expect(codeBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('counts only anchored comments in SVG Preview banner once patch is loaded', async () => {
    const svgFile = makeFile('assets/count.svg', { isBinary: false });
    const svgKey = getFilePatchKey('base123', svgFile);
    const svgPatch = [
      'diff --git a/assets/count.svg b/assets/count.svg',
      '--- a/assets/count.svg',
      '+++ b/assets/count.svg',
      '@@ -1 +1 @@',
      '-<svg></svg>',
      '+<svg viewBox="0 0 10 10"></svg>',
    ].join('\n');

    const orphanedOnly = [
      makeComment('orphan-1', 'assets/count.svg', {
        side: 'additions',
        lineNumber: 99,
        quote: 'missing line',
      }),
    ];

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [svgFile],
            imagesByKey: { [svgKey]: makeLoadedImageDiff('blob:c-old', 'blob:c-new') },
            patchesByKey: {
              [svgKey]: {
                path: 'assets/count.svg',
                worktreePath: null,
                patch: svgPatch,
                isBinary: false,
                truncated: false,
              },
            },
            comments: orphanedOnly,
          })}
        />,
      );
    });

    const card = container.querySelector('section[aria-label="assets/count.svg"]')!;
    expect(card.textContent).toContain('1 orphaned / modified comment');
    expect(card.textContent).not.toContain('switch to Code to view inline');

    // Now with 1 anchored + 1 orphaned comment
    const mixed = [
      makeComment('anchor-1', 'assets/count.svg', {
        side: 'additions',
        lineNumber: 1,
        quote: '<svg viewBox="0 0 10 10"></svg>',
      }),
      makeComment('orphan-2', 'assets/count.svg', {
        side: 'additions',
        lineNumber: 99,
        quote: 'missing line',
      }),
    ];

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [svgFile],
            imagesByKey: { [svgKey]: makeLoadedImageDiff('blob:c-old', 'blob:c-new') },
            patchesByKey: {
              [svgKey]: {
                path: 'assets/count.svg',
                worktreePath: null,
                patch: svgPatch,
                isBinary: false,
                truncated: false,
              },
            },
            comments: mixed,
          })}
        />,
      );
    });

    expect(card.textContent).toContain('1 orphaned / modified comment');
    expect(card.textContent).toContain('1 line comment — switch to Code to view inline');
  });

  it('surfaces line comments on binary-flagged .svg and LFS raster .png in orphanedBanner', async () => {
    const binSvg = makeFile('assets/bin.svg', { isBinary: true, additions: 0, deletions: 0 });
    const lfsPng = makeFile('assets/lfs.png', { isBinary: true, additions: 0, deletions: 0 });
    const lfsKey = getFilePatchKey('base123', lfsPng);
    const comments = [
      makeComment('bsvg-1', 'assets/bin.svg', { lineNumber: 2 }),
      makeComment('lpng-1', 'assets/lfs.png', { lineNumber: 4 }),
    ];

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [binSvg, lfsPng],
            imagesByKey: {
              [lfsKey]: {
                old: { status: 'lfs_pointer', message: 'Git LFS pointer' },
                new: { status: 'lfs_pointer', message: 'Git LFS pointer' },
              },
            },
            comments,
          })}
        />,
      );
    });

    const binSvgCard = container.querySelector('section[aria-label="assets/bin.svg"]')!;
    const lfsPngCard = container.querySelector('section[aria-label="assets/lfs.png"]')!;

    expect(binSvgCard.textContent).toContain('1 orphaned / modified comment');
    expect(binSvgCard.textContent).not.toContain('load diff to anchor inline');

    expect(lfsPngCard.textContent).toContain('1 orphaned / modified comment');
    expect(lfsPngCard.textContent).not.toContain('load diff to anchor inline');
  });

  it('shows binary unavailable notice instead of CachedFileDiff when toggleable .svg patchResponse is binary', async () => {
    fileDiffRenderSpy.mockClear();
    const svgFile = makeFile('assets/binary-response.svg', { isBinary: false });
    const svgKey = getFilePatchKey('base123', svgFile);

    await act(async () => {
      root.render(
        <DiffWorkspace
          {...makeBaseProps({
            files: [svgFile],
            patchesByKey: {
              [svgKey]: {
                path: 'assets/binary-response.svg',
                worktreePath: null,
                patch: 'Binary files a/icon.svg and b/icon.svg differ\n',
                isBinary: true,
                truncated: false,
              },
            },
          })}
        />,
      );
    });

    const card = container.querySelector('section[aria-label="assets/binary-response.svg"]')!;
    const codeBtn = Array.from(card.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Code',
    )!;
    await act(async () => {
      codeBtn.click();
    });

    expect(card.textContent).toContain('Binary file — inline diff preview is unavailable.');
    expect(card.querySelector('[data-testid="mock-file-diff"]')).toBeNull();
    expect(fileDiffRenderSpy).not.toHaveBeenCalled();
  });

  it('clears unflushed pending patch and image keys from autoRequested refs when observer cleans up', async () => {
    vi.useFakeTimers();
    try {
      const codeFile = makeFile('src/pending.ts');
      const pngFile = makeFile('assets/pending.png', {
        isBinary: true,
        additions: 0,
        deletions: 0,
      });
      const onRequestPatches = vi.fn();
      const onRequestImages = vi.fn();

      const props = makeBaseProps({
        files: [codeFile, pngFile],
        onRequestPatches,
        onRequestImages,
      });

      await act(async () => {
        root.render(<DiffWorkspace {...props} />);
      });

      const observer1 = observerInstances.find((inst) => inst.options?.rootMargin === '300px 0px')!;
      const codeTarget = observer1.observed.find(
        (el) => el.getAttribute('data-file-key') === getFileSelectionKey(codeFile),
      )!;
      const pngTarget = observer1.observed.find(
        (el) => el.getAttribute('data-file-key') === getFileSelectionKey(pngFile),
      )!;

      // Queue both into pending batches without flushing timers
      await act(async () => {
        observer1.callback(
          [
            { isIntersecting: true, target: codeTarget } as IntersectionObserverEntry,
            { isIntersecting: true, target: pngTarget } as IntersectionObserverEntry,
          ],
          observer1 as unknown as IntersectionObserver,
        );
      });
      expect(onRequestPatches).not.toHaveBeenCalled();
      expect(onRequestImages).not.toHaveBeenCalled();

      // Unmount triggers observer cleanup: disconnects, cancels pending timer, and clears pending maps
      await act(async () => {
        root.unmount();
      });
      expect(observer1.disconnect).toHaveBeenCalled();

      await act(async () => {
        vi.runAllTimers();
      });
      expect(onRequestPatches).not.toHaveBeenCalled();
      expect(onRequestImages).not.toHaveBeenCalled();

      // Re-create root so afterEach cleanup succeeds cleanly
      root = createRoot(container);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DiffWorkspace turn mode, read-only gating, and scoped keys', () => {
  let container: HTMLDivElement;
  let root: Root;
  let observerInstances: Array<{
    callback: IntersectionObserverCallback;
    options?: IntersectionObserverInit;
    observed: Element[];
    disconnect: ReturnType<typeof vi.fn>;
  }>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fileDiffRenderSpy.mockClear();
    observerInstances = [];

    class MockIntersectionObserver {
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      observed: Element[] = [];
      disconnect = vi.fn();

      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.callback = callback;
        this.options = options;
        observerInstances.push(this);
      }

      observe(el: Element) {
        this.observed.push(el);
      }

      unobserve() {}
      takeRecords() {
        return [];
      }
    }

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeTurn(overrides: Partial<TurnSummary> = {}): TurnSummary {
    return {
      turnId: 'turn-3',
      index: 3,
      conversationId: 'conv-1',
      prompt: 'Fix the header spacing\nand keep it subtle',
      startedAt: '2026-12-23T19:00:00Z',
      endedAt: '2026-12-23T19:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: 'round-1',
      changedFileCount: 1,
      hasImages: false,
      ...overrides,
    };
  }

  function makeRound(overrides: Partial<ReviewRound> = {}): ReviewRound {
    return {
      roundId: 'round-1',
      index: 1,
      createdAt: '2026-12-23T18:55:00Z',
      mode: 'quick-fix',
      preReviewSha: 'abc123',
      postReviewSha: 'def456',
      reportedShas: [],
      status: 'completed',
      exportMdPath: '',
      exportJsonPath: '',
      ...overrides,
    };
  }

  it('renders Turn Prompt Header with verbatim prompt, Review #1 pill, expiredHead banner, and fires onChangeMode', async () => {
    const onChangeMode = vi.fn();
    const onSwitchToAll = vi.fn();
    const activeTurn: ActiveTurnInfo = {
      turn: makeTurn(),
      mode: 'turn',
      onChangeMode,
      onSwitchToAll,
      linkedRound: makeRound(),
      expiredHead: true,
    };

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[makeFile('src/header.css')]}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
          activeTurn={activeTurn}
          canComment={false}
        />,
      );
    });

    const section = container.querySelector('section[aria-label="Turn details"]');
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('#3');
    expect(section?.textContent).toContain('Review #1');
    expect(section?.textContent).toContain('Fix the header spacing\nand keep it subtle');
    expect(section?.textContent).toContain('pruned by git gc');

    const buttons = Array.from(section!.querySelectorAll<HTMLButtonElement>('button'));
    const thisTurnBtn = buttons.find((b) => b.textContent?.trim() === 'This turn');
    const sinceBtn = buttons.find((b) => b.textContent?.includes('Since #3'));
    expect(thisTurnBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(sinceBtn?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      sinceBtn?.click();
    });
    expect(onChangeMode).toHaveBeenCalledWith('since');
  });

  it('hides commenting controls, keeps scrollRoot observer active, and shows Switch to All when canComment is false', async () => {
    const file = makeFile('src/app.ts');
    const patchKeyScope: PatchKeyScope = { turnId: 'turn-3', turnMode: 'turn' };
    const patchKey = getFilePatchKey('abc123', file, patchKeyScope);
    const patch = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-const x = 1;',
      '+const x = 2;',
    ].join('\n');
    const liveComments = [
      makeComment('g-1', '', { lineNumber: 0, body: 'General note' }),
      makeComment('l-1', 'src/app.ts', { lineNumber: 1, quote: 'const x = 2;', body: 'Live note' }),
      makeComment('o-1', 'src/app.ts', {
        lineNumber: 99,
        quote: 'missing line',
        body: 'Orphaned note',
      }),
    ];
    const onSwitchToAll = vi.fn();

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[file]}
          patchesByKey={{
            [patchKey]: {
              path: file.path,
              worktreePath: null,
              patch,
              isBinary: false,
              truncated: false,
            },
          }}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={liveComments}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
          activeTurn={{
            turn: makeTurn({ roundId: null }),
            mode: 'turn',
            onChangeMode: vi.fn(),
            onSwitchToAll,
          }}
          canComment={false}
          patchKeyScope={patchKeyScope}
        />,
      );
    });

    // General Review Comments panel hidden
    expect(container.querySelector('section[aria-label="General review comments"]')).toBeNull();
    // Comment on File & Viewed hidden
    expect(container.textContent).not.toContain('Comment on File');
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    // Live comments and orphan banners not leaked into historical turn
    expect(container.textContent).not.toContain('Live note');
    expect(container.textContent).not.toContain('Orphaned note');
    expect(container.textContent).not.toContain('orphaned / modified');

    // Line selection disabled
    const lastRender = fileDiffRenderSpy.mock.calls[
      fileDiffRenderSpy.mock.calls.length - 1
    ]?.[0] as {
      options?: { enableLineSelection?: boolean };
    };
    expect(lastRender?.options?.enableLineSelection).toBe(false);

    // Switch to All button works
    const switchBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Switch to All to comment'),
    );
    expect(switchBtn).toBeDefined();
    await act(async () => {
      switchBtn!.click();
    });
    expect(onSwitchToAll).toHaveBeenCalledTimes(1);

    // Scroll root observer is still attached even with General Review Comments hidden
    const cardObservers = observerInstances.filter(
      (inst) => inst.options?.rootMargin === '300px 0px',
    );
    expect(cardObservers.length).toBe(1);
    expect(cardObservers[0].options?.root).toBeInstanceOf(Element);
  });

  it('re-renders memoized FileDiffCard and restores commenting controls when canComment toggles false -> true', async () => {
    const file = makeFile('src/toggle.ts');
    const patchKeyScope: PatchKeyScope = { turnId: 'turn-3', turnMode: 'turn' };
    const patchKey = getFilePatchKey('abc123', file, patchKeyScope);
    const patch = [
      'diff --git a/src/toggle.ts b/src/toggle.ts',
      '--- a/src/toggle.ts',
      '+++ b/src/toggle.ts',
      '@@ -1 +1 @@',
      '-const a = 0;',
      '+const a = 1;',
    ].join('\n');

    const baseProps = {
      baseSha: 'abc123',
      files: [file],
      patchesByKey: {
        [patchKey]: {
          path: file.path,
          worktreePath: null,
          patch,
          isBinary: false,
          truncated: false,
        },
      },
      loadingKeys: new Set<string>(),
      onRequestPatch: vi.fn(),
      viewStyle: 'split' as const,
      theme: 'light' as const,
      comments: [] as ReviewComment[],
      viewedMap: {},
      onToggleViewed: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
      activeFileKey: null,
      activeBrief: null,
      contributingCommits: [],
      onJumpToPlan: vi.fn(),
      patchKeyScope,
    };

    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} canComment={false} />);
    });
    expect(container.textContent).not.toContain('Comment on File');
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    const firstRender = fileDiffRenderSpy.mock.calls[
      fileDiffRenderSpy.mock.calls.length - 1
    ]?.[0] as {
      options?: { enableLineSelection?: boolean };
    };
    expect(firstRender?.options?.enableLineSelection).toBe(false);

    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} canComment={true} />);
    });
    expect(container.querySelector('section[aria-label="General review comments"]')).not.toBeNull();
    expect(container.textContent).toContain('Comment on File');
    expect(container.querySelector('input[type="checkbox"]')).not.toBeNull();
    const secondRender = fileDiffRenderSpy.mock.calls[
      fileDiffRenderSpy.mock.calls.length - 1
    ]?.[0] as {
      options?: { enableLineSelection?: boolean };
    };
    expect(secondRender?.options?.enableLineSelection).toBe(true);
  });

  it('uses scoped patchKeyScope keys and renders oversized/expired notices before empty patch check', async () => {
    const file = makeFile('src/scoped.ts');
    const allKey = getFilePatchKey('abc123', file);
    const turnScope: PatchKeyScope = { turnId: 'turn-3', turnMode: 'turn' };
    const turnKey = getFilePatchKey('abc123', file, turnScope);
    const turnPatch = [
      'diff --git a/src/scoped.ts b/src/scoped.ts',
      '--- a/src/scoped.ts',
      '+++ b/src/scoped.ts',
      '@@ -1 +1 @@',
      '-const scope = "old";',
      '+const scope = "turn";',
    ].join('\n');

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[file]}
          patchesByKey={{
            [allKey]: {
              path: file.path,
              worktreePath: null,
              patch: '',
              isBinary: false,
              truncated: false,
            },
            [turnKey]: {
              path: file.path,
              worktreePath: null,
              patch: turnPatch,
              isBinary: false,
              truncated: false,
            },
          }}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
          patchKeyScope={turnScope}
        />,
      );
    });

    const rendered = fileDiffRenderSpy.mock.calls[0]?.[0] as {
      fileDiff: { cacheKey?: string };
    };
    expect(rendered.fileDiff.cacheKey).toContain(turnKey);

    // Oversized notice with empty patch
    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[file]}
          patchesByKey={{
            [turnKey]: {
              path: file.path,
              worktreePath: null,
              patch: '',
              isBinary: false,
              truncated: true,
              notice: 'oversized',
            },
          }}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
          patchKeyScope={turnScope}
        />,
      );
    });
    expect(container.textContent).not.toContain('No textual changes to display.');
    expect(container.textContent?.toLowerCase()).toContain('size limit');

    // Expired notice with empty patch
    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={[file]}
          patchesByKey={{
            [turnKey]: {
              path: file.path,
              worktreePath: null,
              patch: '',
              isBinary: false,
              truncated: true,
              notice: 'expired',
            },
          }}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
          patchKeyScope={turnScope}
        />,
      );
    });
    expect(container.textContent).not.toContain('No textual changes to display.');
    expect(container.textContent?.toLowerCase()).toContain('expired');
  });

  it('shows Comment on File while hiding Viewed checkbox when canComment is true and canToggleViewed is false', async () => {
    const file = makeFile('src/since.ts');
    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="base123"
          files={[file]}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          canComment={true}
          canToggleViewed={false}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    const card = container.querySelector('section[aria-label="src/since.ts"]')!;
    expect(card.textContent).toContain('Comment on File');
    expect(card.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it('renders file count and +additions -deletions in turn header when provided on activeTurn', async () => {
    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="base123"
          files={[]}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          activeTurn={{
            turn: {
              turnId: 'turn-1',
              index: 1,
              conversationId: 'c1',
              prompt: 'Update styles',
              startedAt: '2026-12-29T10:00:00Z',
              endedAt: '2026-12-29T10:01:00Z',
              terminationReason: 'NO_TOOL_CALL',
              roundId: null,
              changedFileCount: 2,
              hasImages: false,
            },
            mode: 'turn',
            onChangeMode: vi.fn(),
            onSwitchToAll: vi.fn(),
            fileCount: 2,
            totalAdditions: 12,
            totalDeletions: 4,
          }}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    const turnHeader = container.querySelector('section[aria-label="Turn details"]')!;
    expect(turnHeader.textContent).toContain('2 files');
    expect(turnHeader.textContent).toContain('+12');
    expect(turnHeader.textContent).toContain('-4');
  });

  it('renders fallback label inside pre for empty, whitespace-only, or null activeTurn prompts', async () => {
    const prompts = ['', '  \n\t ', null as unknown as string];
    for (const prompt of prompts) {
      await act(async () => {
        root.render(
          <DiffWorkspace
            baseSha="base123"
            files={[]}
            patchesByKey={{}}
            loadingKeys={new Set()}
            onRequestPatch={vi.fn()}
            viewStyle="split"
            theme="light"
            comments={[]}
            viewedMap={{}}
            onToggleViewed={vi.fn()}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            activeFileKey={null}
            activeBrief={null}
            activeTurn={{
              turn: {
                turnId: 'turn-1',
                index: 1,
                conversationId: 'c1',
                prompt,
                startedAt: '2026-12-29T10:00:00Z',
                endedAt: '2026-12-29T10:01:00Z',
                terminationReason: 'NO_TOOL_CALL',
                roundId: null,
                changedFileCount: 0,
                hasImages: false,
              },
              mode: 'turn',
              onChangeMode: vi.fn(),
              onSwitchToAll: vi.fn(),
            }}
            contributingCommits={[]}
            onJumpToPlan={vi.fn()}
          />,
        );
      });

      const pre = container.querySelector('pre');
      expect(pre?.textContent).toBe('(Automated / subagent turn)');
    }
  });

  it('preserves exact leading indentation inside pre for activeTurn prompts', async () => {
    const indentedPrompt = '  indented first line\n    second line';
    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="base123"
          files={[]}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={vi.fn()}
          viewStyle="split"
          theme="light"
          comments={[]}
          viewedMap={{}}
          onToggleViewed={vi.fn()}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
          activeFileKey={null}
          activeBrief={null}
          activeTurn={{
            turn: {
              turnId: 'turn-1',
              index: 1,
              conversationId: 'c1',
              prompt: indentedPrompt,
              startedAt: '2026-12-29T10:00:00Z',
              endedAt: '2026-12-29T10:01:00Z',
              terminationReason: 'NO_TOOL_CALL',
              roundId: null,
              changedFileCount: 0,
              hasImages: false,
            },
            mode: 'turn',
            onChangeMode: vi.fn(),
            onSwitchToAll: vi.fn(),
          }}
          contributingCommits={[]}
          onJumpToPlan={vi.fn()}
        />,
      );
    });

    const pre = container.querySelector('pre');
    expect(pre?.textContent).toBe(indentedPrompt);
  });

  it('cancels pending IntersectionObserver rAF batch on scopeKey change so stale-scope files are not requested', async () => {
    vi.useFakeTimers();
    const originalIO = globalThis.IntersectionObserver;
    const observers: Array<{
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      observed: Element[];
    }> = [];
    class MockIO {
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      observed: Element[] = [];
      observe = vi.fn((el: Element) => {
        if (!this.observed.includes(el)) this.observed.push(el);
      });
      unobserve = vi.fn();
      disconnect = vi.fn();
      constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        this.callback = cb;
        this.options = opts;
        observers.push(this);
      }
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
    try {
      const file = makeFile('src/stale.ts');
      const onRequestPatches = vi.fn();
      const baseProps = {
        files: [file],
        patchesByKey: {},
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        onRequestPatches,
        viewStyle: 'split' as const,
        theme: 'light' as const,
        comments: [],
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeFileKey: null,
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
      };

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} baseSha="base-1" />);
      });

      const loaderObserver = observers.find((o) => o.options?.rootMargin === '300px 0px')!;
      const target = loaderObserver.observed.find(
        (el) => el.getAttribute('data-file-key') === getFileSelectionKey(file),
      )!;
      expect(target).toBeDefined();

      // Queue file in rAF batch, then switch scopeKey before flush runs
      await act(async () => {
        loaderObserver.callback(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          loaderObserver as unknown as IntersectionObserver,
        );
      });
      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} baseSha="base-2" />);
      });
      await act(async () => {
        vi.runAllTimers();
      });

      expect(onRequestPatches).not.toHaveBeenCalled();
    } finally {
      globalThis.IntersectionObserver = originalIO;
      vi.useRealTimers();
    }
  });

  it('re-triggers expand and scrollIntoView when activeFileKey resets to null and back to the same key', async () => {
    const file = makeFile('src/scroll.ts');
    const selectionKey = getFileSelectionKey(file);
    const scrollIntoViewMock = vi.fn();

    const baseProps = {
      baseSha: 'base123',
      files: [file],
      patchesByKey: {},
      loadingKeys: new Set<string>(),
      onRequestPatch: vi.fn(),
      viewStyle: 'split' as const,
      theme: 'light' as const,
      comments: [],
      viewedMap: {},
      onToggleViewed: vi.fn(),
      onAddComment: vi.fn(),
      onUpdateComment: vi.fn(),
      onDeleteComment: vi.fn(),
      activeBrief: null,
      contributingCommits: [],
      onJumpToPlan: vi.fn(),
    };

    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} activeFileKey={selectionKey} />);
    });

    const card = container.querySelector('section[aria-label="src/scroll.ts"]')!;
    card.scrollIntoView = scrollIntoViewMock;

    // Reset to null, then re-select the exact same key
    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} activeFileKey={null} />);
    });
    scrollIntoViewMock.mockClear();

    await act(async () => {
      root.render(<DiffWorkspace {...baseProps} activeFileKey={selectionKey} />);
    });

    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
  });

  describe('AI Findings Triage Bar, Agent Replies & Outside-Diff Context Files', () => {
    it('shows triage bar with pending count, filters AI findings by source + severity while keeping human comments visible, and passes both filters to onBulkTriageComments', async () => {
      const file = makeFile('src/app.ts');
      const onBulkTriageComments = vi.fn().mockResolvedValue(undefined);
      const onTriageComment = vi.fn().mockResolvedValue(undefined);

      const comments: ReviewComment[] = [
        makeComment('c-human', 'src/app.ts', {
          lineNumber: 0,
          body: 'Human file comment',
          author: 'human',
        }),
        makeComment('c-sw-crit', 'src/app.ts', {
          lineNumber: 0,
          body: 'SW critical finding',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'software-review',
          severity: 'critical',
        }),
        makeComment('c-sw-warn', 'src/app.ts', {
          lineNumber: 0,
          body: 'SW warning finding',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'software-review',
          severity: 'warning',
        }),
        makeComment('c-br-crit', 'src/app.ts', {
          lineNumber: 0,
          body: 'BR critical finding',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'blast-radius',
          severity: 'critical',
        }),
      ];

      await act(async () => {
        root.render(
          <DiffWorkspace
            baseSha="abc123"
            files={[file]}
            patchesByKey={{}}
            loadingKeys={new Set()}
            onRequestPatch={vi.fn()}
            viewStyle="split"
            theme="light"
            comments={comments}
            viewedMap={{}}
            onToggleViewed={vi.fn()}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            onTriageComment={onTriageComment}
            onBulkTriageComments={onBulkTriageComments}
            activeFileKey={null}
            activeBrief={null}
            contributingCommits={[]}
            onJumpToPlan={vi.fn()}
          />,
        );
      });

      const triageBar = container.querySelector('[aria-label="AI findings triage"]');
      expect(triageBar).not.toBeNull();
      expect(triageBar?.textContent).toContain('3 proposed');

      // Filter by source = software-review
      const sourceSelect = triageBar!.querySelector<HTMLSelectElement>(
        'select[aria-label="Filter by source"]',
      );
      expect(sourceSelect).not.toBeNull();
      await act(async () => {
        sourceSelect!.value = 'software-review';
        sourceSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });

      // Human comment stays visible; BR finding hidden; both SW findings visible
      expect(container.textContent).toContain('Human file comment');
      expect(container.textContent).toContain('SW critical finding');
      expect(container.textContent).toContain('SW warning finding');
      expect(container.textContent).not.toContain('BR critical finding');

      // Also filter by severity = critical
      const severitySelect = triageBar!.querySelector<HTMLSelectElement>(
        'select[aria-label="Filter by severity"]',
      );
      expect(severitySelect).not.toBeNull();
      await act(async () => {
        severitySelect!.value = 'critical';
        severitySelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });

      expect(container.textContent).toContain('Human file comment');
      expect(container.textContent).toContain('SW critical finding');
      expect(container.textContent).not.toContain('SW warning finding');
      expect(container.textContent).not.toContain('BR critical finding');

      // Bulk Approve All passes BOTH active source and severity
      const approveAllBtn = Array.from(
        triageBar!.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Approve All'));
      expect(approveAllBtn).toBeDefined();
      await act(async () => {
        approveAllBtn!.click();
      });
      expect(onBulkTriageComments).toHaveBeenCalledWith('approve', 'software-review', 'critical');

      // Bulk Dismiss All passes BOTH active source and severity
      const dismissAllBtn = Array.from(
        triageBar!.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Dismiss All'));
      expect(dismissAllBtn).toBeDefined();
      await act(async () => {
        dismissAllBtn!.click();
      });
      expect(onBulkTriageComments).toHaveBeenCalledWith('dismiss', 'software-review', 'critical');
    });

    it('keeps Agent resolved comments visible by default, filters ALL top-level comments on Agent resolved only toggle, and controls dismissed visibility', async () => {
      const file = makeFile('src/app.ts');
      const onToggleShowDismissed = vi.fn();
      const comments: ReviewComment[] = [
        makeComment('c-human-open', 'src/app.ts', {
          lineNumber: 0,
          body: 'Human open note',
          author: 'human',
        }),
        makeComment('c-human-agent-resolved', 'src/app.ts', {
          lineNumber: 0,
          body: 'Human fixed by agent',
          author: 'human',
          resolved: true,
          resolvedBy: 'agent',
        }),
        makeComment('c-ai-agent-resolved', 'src/app.ts', {
          lineNumber: 0,
          body: 'AI fixed by agent',
          author: 'agent',
          triageStatus: 'approved',
          source: 'code-review',
          resolved: true,
          resolvedBy: 'agent',
        }),
        makeComment('c-dismissed', 'src/app.ts', {
          lineNumber: 0,
          body: 'Dismissed AI nit',
          author: 'agent',
          triageStatus: 'dismissed',
          source: 'code-review',
        }),
      ];

      await act(async () => {
        root.render(
          <DiffWorkspace
            baseSha="abc123"
            files={[file]}
            patchesByKey={{}}
            loadingKeys={new Set()}
            onRequestPatch={vi.fn()}
            viewStyle="split"
            theme="light"
            comments={comments}
            viewedMap={{}}
            onToggleViewed={vi.fn()}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            showDismissed={false}
            onToggleShowDismissed={onToggleShowDismissed}
            activeFileKey={null}
            activeBrief={null}
            contributingCommits={[]}
            onJumpToPlan={vi.fn()}
          />,
        );
      });

      // Agent resolved visible by default; dismissed hidden by default
      expect(container.textContent).toContain('Human open note');
      expect(container.textContent).toContain('Human fixed by agent');
      expect(container.textContent).toContain('AI fixed by agent');
      expect(container.textContent).not.toContain('Dismissed AI nit');

      // Does not duplicate "Resolved" alongside "Agent resolved"
      const agentResolvedCard = container.querySelector(
        '[data-comment-id="c-human-agent-resolved"]',
      );
      expect(agentResolvedCard?.textContent).toContain('Agent resolved');
      expect(agentResolvedCard?.textContent?.match(/\bResolved\b/g) ?? []).toHaveLength(0);

      // Click Agent resolved only chip
      const agentResolvedBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Agent resolved only'));
      expect(agentResolvedBtn).toBeDefined();
      await act(async () => {
        agentResolvedBtn!.click();
      });

      expect(container.textContent).not.toContain('Human open note');
      expect(container.textContent).toContain('Human fixed by agent');
      expect(container.textContent).toContain('AI fixed by agent');

      // Toggle off and click Show dismissed
      await act(async () => {
        agentResolvedBtn!.click();
      });
      const showDismissedBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Show dismissed'));
      expect(showDismissedBtn).toBeDefined();
      await act(async () => {
        showDismissedBtn!.click();
      });
      expect(onToggleShowDismissed).toHaveBeenCalledTimes(1);

      // Re-render with showDismissed={true}
      await act(async () => {
        root.render(
          <DiffWorkspace
            baseSha="abc123"
            files={[file]}
            patchesByKey={{}}
            loadingKeys={new Set()}
            onRequestPatch={vi.fn()}
            viewStyle="split"
            theme="light"
            comments={comments}
            viewedMap={{}}
            onToggleViewed={vi.fn()}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            showDismissed={true}
            onToggleShowDismissed={onToggleShowDismissed}
            activeFileKey={null}
            activeBrief={null}
            contributingCommits={[]}
            onJumpToPlan={vi.fn()}
          />,
        );
      });
      expect(container.textContent).toContain('Dismissed AI nit');
      expect(container.textContent).toContain('Restore');
    });

    it('re-renders FileDiffCard immediately when triageStatus/resolvedBy changes or an agent reply arrives, and keeps proposed-only header out of open/resolved counts', async () => {
      const file = makeFile('src/live-card.ts');
      const patchKey = getFilePatchKey('abc123', file);
      const patch = [
        'diff --git a/src/live-card.ts b/src/live-card.ts',
        '--- a/src/live-card.ts',
        '+++ b/src/live-card.ts',
        '@@ -1,3 +1,3 @@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 3;',
        ' const c = 4;',
      ].join('\n');

      const proposedComment = makeComment('c-p1', 'src/live-card.ts', {
        lineNumber: 2,
        quote: 'const b = 3;',
        body: 'Proposed inline finding',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'software-review',
        severity: 'warning',
      });

      const baseProps = {
        baseSha: 'abc123',
        files: [file],
        patchesByKey: {
          [patchKey]: {
            path: file.path,
            worktreePath: null,
            patch,
            isBinary: false,
            truncated: false,
          },
        },
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        viewStyle: 'split' as const,
        theme: 'light' as const,
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        onTriageComment: vi.fn(),
        activeFileKey: null,
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
      };

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[proposedComment]} />);
      });

      const card = container.querySelector(`section[aria-label="${file.path}"]`)!;
      expect(card.textContent).toContain('1 proposed');
      expect(card.textContent).not.toContain('1 open');
      expect(card.textContent).not.toContain('1 resolved');
      expect(card.textContent).toContain('Approve');

      // Transition triageStatus to approved
      const approvedComment: ReviewComment = { ...proposedComment, triageStatus: 'approved' };
      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[approvedComment]} />);
      });
      expect(card.textContent).toContain('1 open');
      expect(card.textContent).not.toContain('1 proposed');

      // Add agent reply + mark Agent resolved
      const resolvedComment: ReviewComment = {
        ...approvedComment,
        resolved: true,
        resolvedBy: 'agent',
      };
      const agentReply = makeComment('c-r1', 'src/live-card.ts', {
        lineNumber: 2,
        quote: 'const b = 3;',
        body: 'Fixed by tightening guard',
        author: 'agent',
        parentId: 'c-p1',
      });
      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[resolvedComment, agentReply]} />);
      });
      expect(card.textContent).toContain('Agent resolved');
      expect(card.textContent).toContain('Fixed by tightening guard');
      expect(card.textContent).toContain('Agent');
    });

    it('renders nested parentId agent replies in general review comments and file-level strips', async () => {
      const file = makeFile('src/file-level.ts');
      const comments: ReviewComment[] = [
        makeComment('c-gen', '', {
          lineNumber: 0,
          body: 'General top-level comment',
        }),
        makeComment('c-gen-reply', '', {
          lineNumber: 0,
          body: 'Agent general reply',
          author: 'agent',
          parentId: 'c-gen',
        }),
        makeComment('c-fl', 'src/file-level.ts', {
          lineNumber: 0,
          body: 'File-level comment',
        }),
        makeComment('c-fl-reply', 'src/file-level.ts', {
          lineNumber: 0,
          body: 'Agent file-level reply',
          author: 'agent',
          parentId: 'c-fl',
        }),
      ];

      await act(async () => {
        root.render(
          <DiffWorkspace
            baseSha="abc123"
            files={[file]}
            patchesByKey={{}}
            loadingKeys={new Set()}
            onRequestPatch={vi.fn()}
            viewStyle="split"
            theme="light"
            comments={comments}
            viewedMap={{}}
            onToggleViewed={vi.fn()}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            activeFileKey={null}
            activeBrief={null}
            contributingCommits={[]}
            onJumpToPlan={vi.fn()}
          />,
        );
      });

      // Expand General Review Comments
      const generalSection = container.querySelector(
        'section[aria-label="General review comments"]',
      )!;
      expect(generalSection.textContent).toContain('1 (1 open)');
      const expandBtn = generalSection.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
      await act(async () => {
        expandBtn.click();
      });
      expect(generalSection.textContent).toContain('General top-level comment');
      expect(generalSection.textContent).toContain('Agent general reply');

      const fileCard = container.querySelector('section[aria-label="src/file-level.ts"]')!;
      expect(fileCard.textContent).toContain('File-level comment');
      expect(fileCard.textContent).toContain('Agent file-level reply');
    });

    it('renders existing contextFiles under Outside Diff (NOT Orphaned), respects showDismissed and showContextFiles, and scrolls on activeFileKey="context:<path>"', async () => {
      const diffFile = makeFile('src/in-diff.ts');
      const onRequestContextFile = vi.fn();
      const contextFiles = [
        { path: 'src/caller.ts', exists: true, isBinary: false, sizeBytes: 120 },
        { path: 'src/resolved-only.ts', exists: true, isBinary: false, sizeBytes: 90 },
        { path: 'src/dismissed-only.ts', exists: true, isBinary: false, sizeBytes: 80 },
      ];
      const comments: ReviewComment[] = [
        makeComment('c-ctx', 'src/caller.ts', {
          lineNumber: 1,
          quote: 'call();',
          body: 'Caller impact finding',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'blast-radius',
          severity: 'warning',
        }),
        makeComment('c-ctx-res', 'src/resolved-only.ts', {
          lineNumber: 1,
          quote: 'ok();',
          body: 'Already fixed caller',
          resolved: true,
          resolvedBy: 'agent',
        }),
        makeComment('c-ctx-dis', 'src/dismissed-only.ts', {
          lineNumber: 1,
          quote: 'nit();',
          body: 'Dismissed caller nit',
          author: 'agent',
          triageStatus: 'dismissed',
          source: 'blast-radius',
        }),
      ];

      const baseProps = {
        baseSha: 'abc123',
        files: [diffFile],
        patchesByKey: {},
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        viewStyle: 'split' as const,
        theme: 'light' as const,
        comments,
        contextFiles,
        contextFilesByPath: {
          'src/caller.ts': {
            status: 'loaded' as const,
            data: {
              path: 'src/caller.ts',
              contents: 'call();\n',
              sizeBytes: 8,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          },
          'src/resolved-only.ts': {
            status: 'loaded' as const,
            data: {
              path: 'src/resolved-only.ts',
              contents: 'ok();\n',
              sizeBytes: 6,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          },
          'src/dismissed-only.ts': {
            status: 'loaded' as const,
            data: {
              path: 'src/dismissed-only.ts',
              contents: 'nit();\n',
              sizeBytes: 7,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          },
        },
        onRequestContextFile,
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
      };

      await act(async () => {
        root.render(
          <DiffWorkspace
            {...baseProps}
            showContextFiles={true}
            showDismissed={false}
            activeFileKey={null}
          />,
        );
      });

      // None of the existing contextFiles should appear in Orphaned Comments
      expect(
        container.querySelector('[aria-label="Orphaned Comments (Removed / Reverted Files)"]'),
      ).toBeNull();

      // Caller + Agent resolved context files render; dismissed-only hidden
      expect(container.querySelector('[data-context-file="src/caller.ts"]')).not.toBeNull();
      expect(container.querySelector('[data-context-file="src/resolved-only.ts"]')).not.toBeNull();
      expect(container.querySelector('[data-context-file="src/dismissed-only.ts"]')).toBeNull();

      // Scroll on activeFileKey="context:src/caller.ts"
      const callerCard = container.querySelector('[data-context-file="src/caller.ts"]')!;
      const scrollSpy = vi.fn();
      callerCard.scrollIntoView = scrollSpy;
      await act(async () => {
        root.render(
          <DiffWorkspace
            {...baseProps}
            showContextFiles={true}
            showDismissed={false}
            activeFileKey="context:src/caller.ts"
          />,
        );
      });
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // Showing dismissed reveals src/dismissed-only.ts
      await act(async () => {
        root.render(
          <DiffWorkspace
            {...baseProps}
            showContextFiles={true}
            showDismissed={true}
            activeFileKey={null}
          />,
        );
      });
      expect(container.querySelector('[data-context-file="src/dismissed-only.ts"]')).not.toBeNull();

      // Hidden when showContextFiles={false} (turns / worker pivot)
      await act(async () => {
        root.render(
          <DiffWorkspace
            {...baseProps}
            showContextFiles={false}
            showDismissed={true}
            activeFileKey={null}
          />,
        );
      });
      expect(container.querySelector('[data-context-file="src/caller.ts"]')).toBeNull();
    });

    it('re-renders inline CommentThread immediately when a new reply arrives for an unchanged parent comment', async () => {
      const file = makeFile('src/app.ts');
      const patchKey = getFilePatchKey('abc123', file);
      const patch = [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,4 +1,4 @@',
        ' line 1',
        ' line 2',
        '-const x = 0;',
        '+const x = 1;',
        ' line 4',
      ].join('\n');

      const parentComment = makeComment('c-parent', 'src/app.ts', {
        lineNumber: 3,
        quote: 'const x = 1;',
        body: 'Parent inline comment',
      });

      const baseProps = {
        baseSha: 'abc123',
        files: [file],
        patchesByKey: {
          [patchKey]: {
            path: 'src/app.ts',
            worktreePath: null,
            patch,
            isBinary: false,
            truncated: false,
          },
        },
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        viewStyle: 'split' as const,
        theme: 'light' as const,
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
        activeFileKey: null,
      };

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[parentComment]} />);
      });
      expect(container.textContent).toContain('Parent inline comment');
      expect(container.textContent).not.toContain('Fresh agent reply');

      const replyComment = makeComment('c-reply', 'src/app.ts', {
        parentId: 'c-parent',
        author: 'agent',
        lineNumber: 3,
        quote: 'const x = 1;',
        body: 'Fresh agent reply',
      });

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[parentComment, replyComment]} />);
      });
      expect(container.textContent).toContain('Parent inline comment');
      expect(container.textContent).toContain('Fresh agent reply');
    });

    it('clears active triage filters when the triage bar unmounts and resets removed activeSource', async () => {
      const file = makeFile('src/app.ts');
      const humanComment = makeComment('c-human', 'src/app.ts', {
        filePath: '',
        lineNumber: 0,
        body: 'Human general comment',
      });
      const agentResolvedComment = makeComment('c-agent-res', 'src/app.ts', {
        filePath: '',
        lineNumber: 0,
        body: 'Agent resolved finding',
        author: 'agent',
        resolved: true,
        resolvedBy: 'agent',
        source: 'code-review',
        severity: 'warning',
      });

      const baseProps = {
        baseSha: 'abc123',
        files: [file],
        patchesByKey: {},
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        viewStyle: 'split' as const,
        theme: 'light' as const,
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
        activeFileKey: null,
      };

      // Step 1: Toggle "Agent resolved only" -> human comment hidden
      await act(async () => {
        root.render(
          <DiffWorkspace {...baseProps} comments={[humanComment, agentResolvedComment]} />,
        );
      });
      const agentResolvedBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Agent resolved only'),
      )!;
      expect(agentResolvedBtn).toBeDefined();
      await act(async () => {
        agentResolvedBtn.click();
      });
      // Expand general comments panel to verify visibility
      const generalBtn = container.querySelector<HTMLButtonElement>(
        '[aria-label="General review comments"] button[aria-expanded]',
      )!;
      await act(async () => {
        generalBtn.click();
      });
      expect(container.textContent).not.toContain('Human general comment');
      expect(container.textContent).toContain('Agent resolved finding');

      // Reopen the sole agent-resolved comment -> Triage Bar unmounts, filter resets, human comment visible
      const reopened = { ...agentResolvedComment, resolved: false, resolvedBy: null };
      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[humanComment, reopened]} />);
      });
      expect(container.querySelector('[aria-label="AI findings triage"]')).toBeNull();
      expect(container.textContent).toContain('Human general comment');
      expect(container.textContent).toContain('Agent resolved finding');

      // Step 2: Select a source filter, then remove that source from comments -> activeSource resets to ''
      const proposedA = makeComment('c-prop-a', 'src/app.ts', {
        filePath: '',
        lineNumber: 0,
        body: 'Finding A',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'alpha-review',
        severity: 'warning',
      });
      const proposedB = makeComment('c-prop-b', 'src/app.ts', {
        filePath: '',
        lineNumber: 0,
        body: 'Finding B',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'beta-review',
        severity: 'suggestion',
      });

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[proposedA, proposedB]} />);
      });
      const sourceSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Filter by source"]',
      )!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(sourceSelect, 'alpha-review');
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(sourceSelect.value).toBe('alpha-review');
      expect(container.textContent).toContain('Finding A');
      expect(container.textContent).not.toContain('Finding B');

      // Remove alpha-review finding -> source filter resets to '' and Finding B becomes visible
      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[proposedB]} />);
      });
      const updatedSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Filter by source"]',
      )!;
      expect(updatedSelect.value).toBe('');
      expect(container.textContent).toContain('Finding B');
    });

    it('scrolls to activeFileKey once it becomes visible after clearing a triage filter', async () => {
      const diffFile = makeFile('src/diff.ts');
      const contextFiles = [
        { path: 'src/hidden-ctx.ts', exists: true, isBinary: false, sizeBytes: 10 },
      ];
      const dismissedCtxComment = makeComment('c-dis-ctx', 'src/hidden-ctx.ts', {
        lineNumber: 1,
        quote: 'x();',
        body: 'Dismissed ctx finding',
        author: 'agent',
        triageStatus: 'dismissed',
        source: 'blast-radius',
      });

      const baseProps = {
        baseSha: 'abc123',
        files: [diffFile],
        patchesByKey: {},
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        viewStyle: 'split' as const,
        theme: 'light' as const,
        comments: [dismissedCtxComment],
        contextFiles,
        contextFilesByPath: {
          'src/hidden-ctx.ts': {
            status: 'loaded' as const,
            data: {
              path: 'src/hidden-ctx.ts',
              contents: 'x();\n',
              sizeBytes: 5,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          },
        },
        onRequestContextFile: vi.fn(),
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
        showContextFiles: true,
      };

      const scrollSpy = vi.fn();
      const origGetById = document.getElementById.bind(document);
      vi.spyOn(document, 'getElementById').mockImplementation((id) => {
        const el = origGetById(id);
        if (el && id.includes('hidden-ctx')) {
          el.scrollIntoView = scrollSpy;
        }
        return el;
      });

      // Set activeFileKey while the context file is hidden (showDismissed=false)
      await act(async () => {
        root.render(
          <DiffWorkspace
            {...baseProps}
            showDismissed={false}
            activeFileKey="context:src/hidden-ctx.ts"
          />,
        );
      });
      expect(container.querySelector('[data-context-file="src/hidden-ctx.ts"]')).toBeNull();
      expect(scrollSpy).not.toHaveBeenCalled();

      // Now clear the filter (showDismissed=true) -> card appears and scrolls into view
      await act(async () => {
        root.render(
          <DiffWorkspace
            {...baseProps}
            showDismissed={true}
            activeFileKey="context:src/hidden-ctx.ts"
          />,
        );
      });
      expect(container.querySelector('[data-context-file="src/hidden-ctx.ts"]')).not.toBeNull();
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });

    it('renders a context file present in allBranchFiles but absent from current files', async () => {
      const diffFile = makeFile('src/diff.ts');
      const liveOnlyFile = makeFile('src/live-only.ts');
      const contextFiles = [
        { path: 'src/live-only.ts', exists: true, isBinary: false, sizeBytes: 12 },
      ];
      const liveComment = makeComment('c-live', 'src/live-only.ts', {
        lineNumber: 1,
        quote: 'live();',
        body: 'Comment on live-only branch file',
      });

      await act(async () => {
        root.render(
          <DiffWorkspace
            baseSha="abc123"
            files={[diffFile]}
            allBranchFiles={[diffFile, liveOnlyFile]}
            patchesByKey={{}}
            loadingKeys={new Set<string>()}
            onRequestPatch={vi.fn()}
            viewStyle="split"
            theme="light"
            comments={[liveComment]}
            contextFiles={contextFiles}
            contextFilesByPath={{
              'src/live-only.ts': {
                status: 'loaded',
                data: {
                  path: 'src/live-only.ts',
                  contents: 'live();\n',
                  sizeBytes: 8,
                  isBinary: false,
                  truncated: false,
                  missing: false,
                },
              },
            }}
            onRequestContextFile={vi.fn()}
            viewedMap={{}}
            onToggleViewed={vi.fn()}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            activeBrief={null}
            contributingCommits={[]}
            onJumpToPlan={vi.fn()}
            activeFileKey={null}
            showContextFiles={true}
          />,
        );
      });

      expect(container.querySelector('[data-context-file="src/live-only.ts"]')).not.toBeNull();
    });

    it('defers off-screen context files via shared IntersectionObserver, requests only visible cards, and re-fetches after LRU eviction', async () => {
      const originalIO = globalThis.IntersectionObserver;
      const observers: Array<{
        callback: IntersectionObserverCallback;
        options?: IntersectionObserverInit;
        observed: Set<Element>;
      }> = [];
      class MockIO {
        callback: IntersectionObserverCallback;
        options?: IntersectionObserverInit;
        observed = new Set<Element>();
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.callback = callback;
          this.options = options;
          observers.push(this);
        }
        observe(el: Element) {
          this.observed.add(el);
        }
        unobserve(el: Element) {
          this.observed.delete(el);
        }
        disconnect() {
          this.observed.clear();
        }
        takeRecords(): IntersectionObserverEntry[] {
          return [];
        }
      }
      globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

      const rafQueue: FrameRequestCallback[] = [];
      const rafSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation((cb: FrameRequestCallback) => {
          rafQueue.push(cb);
          return rafQueue.length;
        });
      const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      try {
        const diffFile = makeFile('src/in-diff.ts');
        const contextFiles = Array.from({ length: 20 }, (_, i) => ({
          path: `src/ctx-${i}.ts`,
          exists: true,
          isBinary: false,
          sizeBytes: 64,
        }));
        const comments = contextFiles.map((cf, i) =>
          makeComment(`c-ctx-${i}`, cf.path, {
            lineNumber: 1,
            quote: `fn${i}();`,
            body: `Finding ${i}`,
          }),
        );
        const onRequestContextFile = vi.fn();
        const onRequestContextFiles = vi.fn();

        const baseProps = {
          baseSha: 'abc123',
          files: [diffFile],
          patchesByKey: {},
          loadingKeys: new Set<string>(),
          onRequestPatch: vi.fn(),
          viewStyle: 'split' as const,
          theme: 'light' as const,
          comments,
          contextFiles,
          onRequestContextFile,
          onRequestContextFiles,
          viewedMap: {},
          onToggleViewed: vi.fn(),
          onAddComment: vi.fn(),
          onUpdateComment: vi.fn(),
          onDeleteComment: vi.fn(),
          activeBrief: null,
          contributingCommits: [],
          onJumpToPlan: vi.fn(),
          activeFileKey: null as string | null,
          showContextFiles: true,
        };

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} contextFilesByPath={{}} />);
        });

        // Zero requests for 20 off-screen context cards
        expect(onRequestContextFile).not.toHaveBeenCalled();
        expect(onRequestContextFiles).not.toHaveBeenCalled();

        const loaderObserver = observers.find((o) => o.options?.rootMargin === '300px 0px');
        expect(loaderObserver).toBeDefined();

        // Simulate 2 cards entering viewport
        const card0 = container.querySelector('[data-context-file="src/ctx-0.ts"]')!;
        const card1 = container.querySelector('[data-context-file="src/ctx-1.ts"]')!;
        expect(loaderObserver!.observed.has(card0)).toBe(true);
        expect(loaderObserver!.observed.has(card1)).toBe(true);

        await act(async () => {
          loaderObserver!.callback(
            [
              { isIntersecting: true, target: card0 } as IntersectionObserverEntry,
              { isIntersecting: true, target: card1 } as IntersectionObserverEntry,
            ],
            loaderObserver as unknown as IntersectionObserver,
          );
          while (rafQueue.length > 0) {
            rafQueue.shift()!(0);
          }
        });

        expect(onRequestContextFiles).toHaveBeenCalledTimes(1);
        expect(onRequestContextFiles).toHaveBeenCalledWith(['src/ctx-0.ts', 'src/ctx-1.ts']);

        // Selecting off-screen card 15 expands and requests immediately
        await act(async () => {
          root.render(
            <DiffWorkspace
              {...baseProps}
              contextFilesByPath={{}}
              activeFileKey="context:src/ctx-15.ts"
            />,
          );
        });
        expect(onRequestContextFile).toHaveBeenCalledWith('src/ctx-15.ts');

        // Mark ctx-0 as loaded, then evict it (back to idle) -> re-entering viewport re-requests it
        await act(async () => {
          root.render(
            <DiffWorkspace
              {...baseProps}
              contextFilesByPath={{
                'src/ctx-0.ts': {
                  status: 'loaded',
                  data: {
                    path: 'src/ctx-0.ts',
                    contents: 'fn0();\n',
                    sizeBytes: 7,
                    isBinary: false,
                    truncated: false,
                    missing: false,
                  },
                },
              }}
            />,
          );
        });
        expect(loaderObserver!.observed.has(card0)).toBe(false);

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} contextFilesByPath={{}} />);
        });
        expect(loaderObserver!.observed.has(card0)).toBe(true);

        onRequestContextFiles.mockClear();
        await act(async () => {
          loaderObserver!.callback(
            [{ isIntersecting: true, target: card0 } as IntersectionObserverEntry],
            loaderObserver as unknown as IntersectionObserver,
          );
          while (rafQueue.length > 0) {
            rafQueue.shift()!(0);
          }
        });
        expect(onRequestContextFiles).toHaveBeenCalledWith(['src/ctx-0.ts']);
      } finally {
        rafSpy.mockRestore();
        cancelRafSpy.mockRestore();
        globalThis.IntersectionObserver = originalIO;
      }
    });

    it('does not re-render unaffected memoized ContextFileCards when a reply is added to another file', async () => {
      contextFileRenderSpy.mockClear();
      const diffFile = makeFile('src/in-diff.ts');
      const contextFiles = [
        { path: 'src/ctx-a.ts', exists: true, isBinary: false, sizeBytes: 10 },
        { path: 'src/ctx-b.ts', exists: true, isBinary: false, sizeBytes: 10 },
      ];
      const commentA = makeComment('c-a', 'src/ctx-a.ts', {
        lineNumber: 1,
        quote: 'a();',
        body: 'Comment on A',
      });
      const commentB = makeComment('c-b', 'src/ctx-b.ts', {
        lineNumber: 1,
        quote: 'b();',
        body: 'Comment on B',
      });
      const contextFilesByPath = {
        'src/ctx-a.ts': {
          status: 'loaded' as const,
          data: {
            path: 'src/ctx-a.ts',
            contents: 'a();\n',
            sizeBytes: 5,
            isBinary: false,
            truncated: false,
            missing: false,
          },
        },
        'src/ctx-b.ts': {
          status: 'loaded' as const,
          data: {
            path: 'src/ctx-b.ts',
            contents: 'b();\n',
            sizeBytes: 5,
            isBinary: false,
            truncated: false,
            missing: false,
          },
        },
      };
      const baseProps = {
        baseSha: 'abc123',
        files: [diffFile],
        patchesByKey: {},
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        viewStyle: 'split' as const,
        theme: 'light' as const,
        contextFiles,
        contextFilesByPath,
        onRequestContextFile: vi.fn(),
        onRequestContextFiles: vi.fn(),
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
        activeFileKey: null,
        showContextFiles: true,
      };

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[commentA, commentB]} />);
      });
      expect(contextFileRenderSpy).toHaveBeenCalledWith('src/ctx-a.ts');
      expect(contextFileRenderSpy).toHaveBeenCalledWith('src/ctx-b.ts');

      // Add a reply to src/ctx-a.ts -> only src/ctx-a.ts re-renders, NOT src/ctx-b.ts
      contextFileRenderSpy.mockClear();
      const replyA = makeComment('r-a', 'src/ctx-a.ts', {
        parentId: 'c-a',
        lineNumber: 1,
        body: 'Reply on A',
      });
      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} comments={[commentA, commentB, replyA]} />);
      });
      expect(contextFileRenderSpy).toHaveBeenCalledWith('src/ctx-a.ts');
      expect(contextFileRenderSpy).not.toHaveBeenCalledWith('src/ctx-b.ts');
      expect(container.textContent).toContain('Reply on A');
    });
  });

  describe('Comment navigation & jump controller', () => {
    const SIMPLE_PATCH = [
      'diff --git a/src/nav.ts b/src/nav.ts',
      'index 1111111..2222222 100644',
      '--- a/src/nav.ts',
      '+++ b/src/nav.ts',
      '@@ -1,2 +1,3 @@',
      ' const a = 1;',
      '+const b = 2;',
      ' const c = 3;',
    ].join('\n');

    it('renders CommentStepper when canComment and allNavItems non-empty, hides when read-only', async () => {
      const file = makeFile('src/nav.ts');
      const comment = makeComment('nav-1', 'src/nav.ts', { lineNumber: 2, body: 'Step target' });
      const navItem = {
        comment,
        bucket: 'file-inline' as const,
        fileKey: getFileSelectionKey(file),
        filePath: file.path,
        resolvedLine: 2,
        side: 'additions' as const,
      };
      const baseProps = {
        baseSha: 'abc123',
        files: [file],
        patchesByKey: {},
        loadingKeys: new Set<string>(),
        onRequestPatch: vi.fn(),
        viewStyle: 'split' as const,
        theme: 'light' as const,
        comments: [comment],
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeFileKey: null,
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
        allNavItems: [navItem],
        scopedNavItems: [navItem],
        navScope: 'attention' as const,
        onChangeNavScope: vi.fn(),
        activeCommentId: 'nav-1',
        onPrevComment: vi.fn(),
        onNextComment: vi.fn(),
      };

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} canComment={true} />);
      });
      expect(container.querySelector('[aria-label="Comment navigation"]')).not.toBeNull();
      expect(container.textContent).toContain('1 / 1');

      await act(async () => {
        root.render(<DiffWorkspace {...baseProps} canComment={false} />);
      });
      expect(container.querySelector('[aria-label="Comment navigation"]')).toBeNull();
    });

    it('expands General panel and highlights comment on commentJumpRequest', async () => {
      const file = makeFile('src/nav.ts');
      const general = makeComment('gen-1', '', { lineNumber: 0, body: 'General feedback' });
      const navItem = {
        comment: general,
        bucket: 'general' as const,
        fileKey: null,
        filePath: '',
        resolvedLine: null,
        side: 'additions' as const,
      };

      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame;

      try {
        await act(async () => {
          root.render(
            <DiffWorkspace
              baseSha="abc123"
              files={[file]}
              patchesByKey={{}}
              loadingKeys={new Set<string>()}
              onRequestPatch={vi.fn()}
              viewStyle="split"
              theme="light"
              comments={[general]}
              viewedMap={{}}
              onToggleViewed={vi.fn()}
              onAddComment={vi.fn()}
              onUpdateComment={vi.fn()}
              onDeleteComment={vi.fn()}
              activeFileKey={null}
              activeBrief={null}
              contributingCommits={[]}
              onJumpToPlan={vi.fn()}
              allNavItems={[navItem]}
              scopedNavItems={[navItem]}
              highlightedCommentId="gen-1"
              commentJumpRequest={{ commentId: 'gen-1', seq: 1 }}
            />,
          );
        });

        const el = container.querySelector('[data-comment-id="gen-1"]');
        expect(el).not.toBeNull();
        expect(el?.getAttribute('data-highlighted')).toBe('true');
      } finally {
        globalThis.requestAnimationFrame = origRaf;
      }
    });

    it('expands collapsed FileDiffCard, requests unloaded patch, and highlights after patch loads without card-start scroll conflict', async () => {
      const file = makeFile('src/nav.ts', { additions: 600, deletions: 0 });
      const patchKey = getFilePatchKey('abc123', file);
      const comment = makeComment('inl-1', 'src/nav.ts', {
        side: 'additions',
        lineNumber: 2,
        quote: 'const b = 2;',
        body: 'Inline jump target',
      });
      const navItem = {
        comment,
        bucket: 'file-inline' as const,
        fileKey: getFileSelectionKey(file),
        filePath: file.path,
        resolvedLine: 2,
        side: 'additions' as const,
      };
      const onRequestPatch = vi.fn();

      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame;

      const baseProps = {
        baseSha: 'abc123',
        files: [file],
        loadingKeys: new Set<string>(),
        onRequestPatch,
        viewStyle: 'split' as const,
        theme: 'light' as const,
        comments: [comment],
        viewedMap: {},
        onToggleViewed: vi.fn(),
        onAddComment: vi.fn(),
        onUpdateComment: vi.fn(),
        onDeleteComment: vi.fn(),
        activeFileKey: null,
        activeBrief: null,
        contributingCommits: [],
        onJumpToPlan: vi.fn(),
        allNavItems: [navItem],
        scopedNavItems: [navItem],
        highlightedCommentId: 'inl-1',
        commentJumpRequest: { commentId: 'inl-1', seq: 1 },
      };

      try {
        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} patchesByKey={{}} />);
        });
        expect(onRequestPatch).toHaveBeenCalledWith(file);

        // Now patch arrives -> annotation renders and is highlighted
        await act(async () => {
          root.render(
            <DiffWorkspace
              {...baseProps}
              patchesByKey={{
                [patchKey]: {
                  path: file.path,
                  patch: SIMPLE_PATCH,
                  truncated: false,
                  isBinary: false,
                  worktreePath: null,
                },
              }}
            />,
          );
        });

        const el = container.querySelector<HTMLElement>('[data-comment-id="inl-1"]');
        expect(el).not.toBeNull();
        expect(el?.getAttribute('data-highlighted')).toBe('true');
        expect(el?.tabIndex).toBe(-1);
        expect(document.activeElement).toBe(el);
      } finally {
        globalThis.requestAnimationFrame = origRaf;
      }
    });

    it('focuses jumped comments with preventScroll=true, respects active textarea focus, and announces location in CommentStepper', async () => {
      const file = makeFile('src/focus.ts', { additions: 5, deletions: 0 });
      const comment = makeComment('gen-focus', '', {
        lineNumber: 0,
        body: 'General review note',
        triageStatus: 'proposed',
      });
      const navItem = {
        comment,
        bucket: 'general' as const,
        fileKey: null,
        filePath: '',
        resolvedLine: null,
        side: 'additions' as const,
      };

      const origRaf = globalThis.requestAnimationFrame;
      const pendingRafs: FrameRequestCallback[] = [];
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        pendingRafs.push(cb);
        return pendingRafs.length;
      }) as typeof requestAnimationFrame;
      const flushRafs = async () => {
        await act(async () => {
          while (pendingRafs.length > 0) {
            const cb = pendingRafs.shift()!;
            cb(0);
          }
        });
      };

      try {
        await act(async () => {
          root.render(
            <DiffWorkspace
              baseSha="abc123"
              files={[file]}
              patchesByKey={{}}
              loadingKeys={new Set<string>()}
              onRequestPatch={vi.fn()}
              viewStyle="split"
              theme="light"
              comments={[comment]}
              viewedMap={{}}
              onToggleViewed={vi.fn()}
              onAddComment={vi.fn()}
              onUpdateComment={vi.fn()}
              onDeleteComment={vi.fn()}
              activeFileKey={null}
              activeBrief={null}
              contributingCommits={[]}
              onJumpToPlan={vi.fn()}
              allNavItems={[navItem]}
              scopedNavItems={[navItem]}
              activeCommentId="gen-focus"
              highlightedCommentId="gen-focus"
              commentJumpRequest={{ commentId: 'gen-focus', seq: 1 }}
            />,
          );
        });
        await flushRafs();

        const commentEl = container.querySelector<HTMLElement>('[data-comment-id="gen-focus"]');
        expect(commentEl).not.toBeNull();
        expect(commentEl?.tabIndex).toBe(-1);
        expect(document.activeElement).toBe(commentEl);

        const liveRegion = container.querySelector<HTMLElement>('[aria-live="polite"]');
        expect(liveRegion?.textContent).toBe('Comment 1 of 1: General, proposed');

        // Focus an active textarea and trigger another jump: focus must not be stolen.
        const composerTextarea = document.createElement('textarea');
        container.appendChild(composerTextarea);
        composerTextarea.focus();
        expect(document.activeElement).toBe(composerTextarea);

        await act(async () => {
          root.render(
            <DiffWorkspace
              baseSha="abc123"
              files={[file]}
              patchesByKey={{}}
              loadingKeys={new Set<string>()}
              onRequestPatch={vi.fn()}
              viewStyle="split"
              theme="light"
              comments={[comment]}
              viewedMap={{}}
              onToggleViewed={vi.fn()}
              onAddComment={vi.fn()}
              onUpdateComment={vi.fn()}
              onDeleteComment={vi.fn()}
              activeFileKey={null}
              activeBrief={null}
              contributingCommits={[]}
              onJumpToPlan={vi.fn()}
              allNavItems={[navItem]}
              scopedNavItems={[navItem]}
              activeCommentId="gen-focus"
              highlightedCommentId="gen-focus"
              commentJumpRequest={{ commentId: 'gen-focus', seq: 2 }}
            />,
          );
        });
        await flushRafs();
        expect(document.activeElement).toBe(composerTextarea);
      } finally {
        globalThis.requestAnimationFrame = origRaf;
      }
    });

    it('switches toggleable SVG to code mode when jumping to an inline comment', async () => {
      const svgFile = makeFile('public/logo.svg', { additions: 1, deletions: 0 });
      const patchKey = getFilePatchKey('abc123', svgFile);
      const comment = makeComment('svg-1', 'public/logo.svg', {
        side: 'additions',
        lineNumber: 1,
        quote: '<svg></svg>',
        body: 'SVG inline comment',
      });
      const navItem = {
        comment,
        bucket: 'file-inline' as const,
        fileKey: getFileSelectionKey(svgFile),
        filePath: svgFile.path,
        resolvedLine: 1,
        side: 'additions' as const,
      };
      const svgPatch = [
        'diff --git a/public/logo.svg b/public/logo.svg',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/public/logo.svg',
        '@@ -0,0 +1 @@',
        '+<svg></svg>',
      ].join('\n');

      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame;

      try {
        await act(async () => {
          root.render(
            <DiffWorkspace
              baseSha="abc123"
              files={[svgFile]}
              patchesByKey={{
                [patchKey]: {
                  path: svgFile.path,
                  patch: svgPatch,
                  truncated: false,
                  isBinary: false,
                  worktreePath: null,
                },
              }}
              loadingKeys={new Set<string>()}
              onRequestPatch={vi.fn()}
              viewStyle="split"
              theme="light"
              comments={[comment]}
              viewedMap={{}}
              onToggleViewed={vi.fn()}
              onAddComment={vi.fn()}
              onUpdateComment={vi.fn()}
              onDeleteComment={vi.fn()}
              activeFileKey={null}
              activeBrief={null}
              contributingCommits={[]}
              onJumpToPlan={vi.fn()}
              allNavItems={[navItem]}
              scopedNavItems={[navItem]}
              highlightedCommentId="svg-1"
              commentJumpRequest={{ commentId: 'svg-1', seq: 1 }}
            />,
          );
        });

        const codeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
          (btn) => btn.textContent?.trim() === 'Code',
        );
        expect(codeBtn?.getAttribute('aria-pressed')).toBe('true');
        expect(container.querySelector('[data-comment-id="svg-1"]')).not.toBeNull();
      } finally {
        globalThis.requestAnimationFrame = origRaf;
      }
    });

    it('calls syncVirtualizedTop as void before reading observer.top/scale and returns finite span', async () => {
      const file = makeFile('src/virt.ts', { additions: 600, deletions: 0 });
      const patchKey = getFilePatchKey('abc123', file);
      const comment = makeComment('virt-1', 'src/virt.ts', {
        side: 'additions',
        lineNumber: 2,
        quote: 'const b = 2;',
        body: 'Virtualized target',
      });
      const fileKey = getFileSelectionKey(file);
      const navItem = {
        comment,
        bucket: 'file-inline' as const,
        fileKey,
        filePath: file.path,
        resolvedLine: 2,
        side: 'additions' as const,
      };
      const virtPatch = [
        'diff --git a/src/virt.ts b/src/virt.ts',
        'index 1111111..2222222 100644',
        '--- a/src/virt.ts',
        '+++ a/src/virt.ts',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '+const b = 2;',
        ' const c = 3;',
      ].join('\n');

      const mockDiffsContainer = document.createElement('div');
      const syncSpy = vi.fn(function (this: { top?: number; scale?: number }) {
        this.top = 1200;
        this.scale = 1;
        return undefined;
      });
      const observerObj = {
        top: 0,
        scale: 1,
        syncVirtualizedTop: syncSpy,
        getLinePosition: vi.fn(() => ({ top: 45, height: 22 })),
      };
      const observers = new Map<Element, typeof observerObj>();
      let capturedResolveSpan: (() => { top: number; height: number } | undefined) | null = null;
      const scrollSpanIntoView = vi.fn(
        (opts: {
          resolveSpan: () => { top: number; height: number } | undefined;
          onDone?: (result: 'settled' | 'cancelled') => void;
        }) => {
          capturedResolveSpan = opts.resolveSpan;
        },
      );
      mockVirtualizerOverride = {
        observers,
        scrollSpanIntoView,
        cancelScroll: vi.fn(),
      };

      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame;
      const origClosest = Element.prototype.closest;
      Element.prototype.closest = function (this: Element, selector: string) {
        if (selector === '[slot]' && this.getAttribute('data-comment-id') === 'virt-1') {
          return this;
        }
        return origClosest.call(this, selector);
      };
      const origQuerySelector = Element.prototype.querySelector;
      Element.prototype.querySelector = function (this: Element, selector: string) {
        if (
          selector === 'diffs-container' &&
          this.id === `diff-file-${encodeURIComponent(fileKey)}`
        ) {
          return mockDiffsContainer;
        }
        return origQuerySelector.call(this, selector);
      };

      try {
        await act(async () => {
          root.render(
            <DiffWorkspace
              baseSha="abc123"
              files={[file]}
              patchesByKey={{
                [patchKey]: {
                  path: file.path,
                  patch: virtPatch,
                  truncated: false,
                  isBinary: false,
                  worktreePath: null,
                },
              }}
              loadingKeys={new Set<string>()}
              onRequestPatch={vi.fn()}
              viewStyle="split"
              theme="light"
              comments={[comment]}
              viewedMap={{}}
              onToggleViewed={vi.fn()}
              onAddComment={vi.fn()}
              onUpdateComment={vi.fn()}
              onDeleteComment={vi.fn()}
              activeFileKey={null}
              activeBrief={null}
              contributingCommits={[]}
              onJumpToPlan={vi.fn()}
              allNavItems={[navItem]}
              scopedNavItems={[navItem]}
              highlightedCommentId="virt-1"
              commentJumpRequest={{ commentId: 'virt-1', seq: 1 }}
            />,
          );
        });

        const cardEl = document.getElementById(`diff-file-${encodeURIComponent(fileKey)}`);
        expect(cardEl).not.toBeNull();
        cardEl!.appendChild(mockDiffsContainer);
        observers.set(mockDiffsContainer, observerObj);

        // Trigger a new seq so tryScroll runs with diffsContainerEl mounted and observed
        await act(async () => {
          root.render(
            <DiffWorkspace
              baseSha="abc123"
              files={[file]}
              patchesByKey={{
                [patchKey]: {
                  path: file.path,
                  patch: virtPatch,
                  truncated: false,
                  isBinary: false,
                  worktreePath: null,
                },
              }}
              loadingKeys={new Set<string>()}
              onRequestPatch={vi.fn()}
              viewStyle="split"
              theme="light"
              comments={[comment]}
              viewedMap={{}}
              onToggleViewed={vi.fn()}
              onAddComment={vi.fn()}
              onUpdateComment={vi.fn()}
              onDeleteComment={vi.fn()}
              activeFileKey={null}
              activeBrief={null}
              contributingCommits={[]}
              onJumpToPlan={vi.fn()}
              allNavItems={[navItem]}
              scopedNavItems={[navItem]}
              highlightedCommentId="virt-1"
              commentJumpRequest={{ commentId: 'virt-1', seq: 2 }}
            />,
          );
        });

        expect(scrollSpanIntoView).toHaveBeenCalledTimes(1);
        expect(capturedResolveSpan).not.toBeNull();
        const span = capturedResolveSpan!();
        expect(syncSpy).toHaveBeenCalledTimes(1);
        expect(span).toEqual({ top: 1245, height: 22 });
        expect(Number.isFinite(span!.top)).toBe(true);
      } finally {
        Element.prototype.querySelector = origQuerySelector;
        Element.prototype.closest = origClosest;
        globalThis.requestAnimationFrame = origRaf;
        mockVirtualizerOverride = null;
      }
    });

    it('skips fallback centering on onDone("cancelled"), centers on "settled", and cancels pending finishCenter rAF on unmount', async () => {
      const file = makeFile('src/cancel.ts', { additions: 10, deletions: 0 });
      const patchKey = getFilePatchKey('abc123', file);
      const comment = makeComment('cancel-1', 'src/cancel.ts', {
        side: 'additions',
        lineNumber: 2,
        quote: 'const b = 2;',
        body: 'Cancel test',
      });
      const fileKey = getFileSelectionKey(file);
      const navItem = {
        comment,
        bucket: 'file-inline' as const,
        fileKey,
        filePath: file.path,
        resolvedLine: 2,
        side: 'additions' as const,
      };
      const patch = [
        'diff --git a/src/cancel.ts b/src/cancel.ts',
        'index 1111111..2222222 100644',
        '--- a/src/cancel.ts',
        '+++ a/src/cancel.ts',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '+const b = 2;',
        ' const c = 3;',
      ].join('\n');

      const mockDiffsContainer = document.createElement('div');
      const observerObj = {
        top: 100,
        scale: 1,
        syncVirtualizedTop: vi.fn(),
        getLinePosition: vi.fn(() => ({ top: 20, height: 18 })),
      };
      const observers = new Map<Element, typeof observerObj>();
      let capturedOnDone: ((result: 'settled' | 'cancelled') => void) | null = null;
      const cancelScroll = vi.fn();
      mockVirtualizerOverride = {
        observers,
        cancelScroll,
        scrollSpanIntoView: vi.fn(
          (opts: { onDone?: (result: 'settled' | 'cancelled') => void }) => {
            capturedOnDone = opts.onDone ?? null;
          },
        ),
      };

      const queuedRafs: Array<{ id: number; cb: FrameRequestCallback }> = [];
      let nextRafId = 1;
      const origRaf = globalThis.requestAnimationFrame;
      const origCaf = globalThis.cancelAnimationFrame;
      const cancelRafSpy = vi.fn((id: number) => {
        const idx = queuedRafs.findIndex((r) => r.id === id);
        if (idx >= 0) queuedRafs.splice(idx, 1);
      });
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        queuedRafs.push({ id, cb });
        return id;
      }) as typeof requestAnimationFrame;
      globalThis.cancelAnimationFrame = cancelRafSpy as typeof cancelAnimationFrame;
      const origClosest = Element.prototype.closest;
      Element.prototype.closest = function (this: Element, selector: string) {
        if (selector === '[slot]' && this.getAttribute('data-comment-id') === 'cancel-1') {
          return this;
        }
        return origClosest.call(this, selector);
      };
      const origQuerySelector = Element.prototype.querySelector;
      Element.prototype.querySelector = function (this: Element, selector: string) {
        if (
          selector === 'diffs-container' &&
          this.id === `diff-file-${encodeURIComponent(fileKey)}`
        ) {
          return mockDiffsContainer;
        }
        return origQuerySelector.call(this, selector);
      };
      const scrollIntoViewSpy = vi.fn();
      const origScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scrollIntoViewSpy;

      try {
        const baseProps = {
          baseSha: 'abc123',
          files: [file],
          patchesByKey: {
            [patchKey]: {
              path: file.path,
              patch,
              truncated: false,
              isBinary: false,
              worktreePath: null,
            },
          },
          loadingKeys: new Set<string>(),
          onRequestPatch: vi.fn(),
          viewStyle: 'split' as const,
          theme: 'light' as const,
          comments: [comment],
          viewedMap: {},
          onToggleViewed: vi.fn(),
          onAddComment: vi.fn(),
          onUpdateComment: vi.fn(),
          onDeleteComment: vi.fn(),
          activeFileKey: null,
          activeBrief: null,
          contributingCommits: [],
          onJumpToPlan: vi.fn(),
          allNavItems: [navItem],
          scopedNavItems: [navItem],
          highlightedCommentId: 'cancel-1',
        };

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} commentJumpRequest={null} />);
        });
        const cardEl = document.getElementById(`diff-file-${encodeURIComponent(fileKey)}`)!;
        cardEl.appendChild(mockDiffsContainer);
        observers.set(mockDiffsContainer, observerObj);

        await act(async () => {
          root.render(
            <DiffWorkspace {...baseProps} commentJumpRequest={{ commentId: 'cancel-1', seq: 1 }} />,
          );
        });
        // Flush tryScroll rAF
        await act(async () => {
          const pending = queuedRafs.splice(0);
          for (const r of pending) r.cb(0);
        });

        expect(capturedOnDone).not.toBeNull();
        scrollIntoViewSpy.mockClear();
        const rafCountBeforeDone = queuedRafs.length;

        // Cancelled must NOT schedule finishCenter or call scrollIntoView
        capturedOnDone!('cancelled');
        expect(queuedRafs.length).toBe(rafCountBeforeDone);
        expect(scrollIntoViewSpy).not.toHaveBeenCalled();

        // Settled schedules finishCenter and calls scrollIntoView when flushed
        capturedOnDone!('settled');
        expect(queuedRafs.length).toBe(rafCountBeforeDone + 1);
        await act(async () => {
          const pending = queuedRafs.splice(0);
          for (const r of pending) r.cb(0);
        });
        expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

        // Unmount while finishCenter rAF is pending cancels the rAF and calls cancelScroll
        scrollIntoViewSpy.mockClear();
        capturedOnDone!('settled');
        expect(queuedRafs.length).toBe(1);
        const pendingRafId = queuedRafs[0].id;
        await act(async () => {
          root.unmount();
        });
        expect(cancelRafSpy).toHaveBeenCalledWith(pendingRafId);
        expect(cancelScroll).toHaveBeenCalled();
        expect(scrollIntoViewSpy).not.toHaveBeenCalled();
        root = createRoot(container);
      } finally {
        Element.prototype.scrollIntoView = origScrollIntoView;
        Element.prototype.querySelector = origQuerySelector;
        Element.prototype.closest = origClosest;
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCaf;
        mockVirtualizerOverride = null;
      }
    });

    it('does not suppress subsequent activeFileKey scroll after a commentJumpRequest to the same file', async () => {
      const otherFile = makeFile('src/other.ts');
      const file = makeFile('src/samefile.ts');
      const otherFileKey = getFileSelectionKey(otherFile);
      const fileKey = getFileSelectionKey(file);
      const comment = makeComment('sf-1', 'src/samefile.ts', {
        lineNumber: 0,
        body: 'File comment',
      });
      const navItem = {
        comment,
        bucket: 'file-level' as const,
        fileKey,
        filePath: file.path,
        resolvedLine: null,
        side: 'additions' as const,
      };
      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame;
      const scrollSpy = vi.fn();
      const origScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scrollSpy;

      try {
        const baseProps = {
          baseSha: 'abc123',
          files: [otherFile, file],
          patchesByKey: {},
          loadingKeys: new Set<string>(),
          onRequestPatch: vi.fn(),
          viewStyle: 'split' as const,
          theme: 'light' as const,
          comments: [comment],
          viewedMap: {},
          onToggleViewed: vi.fn(),
          onAddComment: vi.fn(),
          onUpdateComment: vi.fn(),
          onDeleteComment: vi.fn(),
          activeBrief: null,
          contributingCommits: [],
          onJumpToPlan: vi.fn(),
          allNavItems: [navItem],
          scopedNavItems: [navItem],
        };

        await act(async () => {
          root.render(
            <DiffWorkspace
              {...baseProps}
              activeFileKey={otherFileKey}
              commentJumpRequest={{ commentId: 'sf-1', seq: 1 }}
            />,
          );
        });

        scrollSpy.mockClear();
        await act(async () => {
          root.render(
            <DiffWorkspace
              {...baseProps}
              activeFileKey={fileKey}
              commentJumpRequest={{ commentId: 'sf-1', seq: 1 }}
            />,
          );
        });

        const cardEl = document.getElementById(`diff-file-${encodeURIComponent(fileKey)}`);
        expect(cardEl).not.toBeNull();
        expect(scrollSpy).toHaveBeenCalledTimes(1);
        expect(scrollSpy.mock.instances[0]).toBe(cardEl);
      } finally {
        Element.prototype.scrollIntoView = origScrollIntoView;
        globalThis.requestAnimationFrame = origRaf;
      }
    });

    it('renders stickyUtilityBar outside and before virtualizerRoot inside workspaceShell', async () => {
      const file = makeFile('src/layout.ts');
      const comment = makeComment('lay-1', 'src/layout.ts', {
        lineNumber: 2,
        body: 'Layout test comment',
      });
      const navItem = {
        comment,
        bucket: 'file-inline' as const,
        fileKey: getFileSelectionKey(file),
        filePath: file.path,
        resolvedLine: 2,
        side: 'additions' as const,
      };

      await act(async () => {
        root.render(
          <DiffWorkspace
            baseSha="abc123"
            files={[file]}
            patchesByKey={{}}
            loadingKeys={new Set<string>()}
            onRequestPatch={vi.fn()}
            viewStyle="split"
            theme="light"
            comments={[comment]}
            viewedMap={{}}
            onToggleViewed={vi.fn()}
            onAddComment={vi.fn()}
            onUpdateComment={vi.fn()}
            onDeleteComment={vi.fn()}
            activeFileKey={null}
            activeBrief={null}
            contributingCommits={[]}
            onJumpToPlan={vi.fn()}
            allNavItems={[navItem]}
            scopedNavItems={[navItem]}
            canComment={true}
          />,
        );
      });

      const shell = container.querySelector('[class*="workspaceShell"]');
      const utilityBar = container.querySelector('[class*="stickyUtilityBar"]');
      const virtualizerRoot = container.querySelector('[class*="virtualizerRoot"]');
      expect(shell).not.toBeNull();
      expect(utilityBar).not.toBeNull();
      expect(virtualizerRoot).not.toBeNull();
      expect(shell!.contains(utilityBar!)).toBe(true);
      expect(shell!.contains(virtualizerRoot!)).toBe(true);
      expect(virtualizerRoot!.contains(utilityBar!)).toBe(false);
      expect(
        Boolean(
          utilityBar!.compareDocumentPosition(virtualizerRoot!) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
    });

    describe('highlightedCommentId per-card scoping', () => {
      function makeUnifiedPatch(path: string): string {
        return [
          `diff --git a/${path} b/${path}`,
          `--- a/${path}`,
          `+++ b/${path}`,
          '@@ -1,2 +1,3 @@',
          ' const a = 1;',
          '+const b = 2;',
          ' const c = 3;',
          '',
        ].join('\n');
      }

      function buildMultiCardFixture(extraComments: ReviewComment[] = []) {
        const diffFiles = [
          makeFile('src/file-a.ts', { additions: 1, deletions: 0 }),
          makeFile('src/file-b.ts', { additions: 1, deletions: 0 }),
          makeFile('src/file-c.ts', { additions: 1, deletions: 0 }),
        ];
        const patchesByKey = Object.fromEntries(
          diffFiles.map((f) => [
            getFilePatchKey('abc123', f),
            {
              path: f.path,
              patch: makeUnifiedPatch(f.path),
              truncated: false,
              isBinary: false,
              worktreePath: null,
            },
          ]),
        );
        const contextFiles = [
          { path: 'src/ctx-a.ts', exists: true, isBinary: false, sizeBytes: 20 },
          { path: 'src/ctx-b.ts', exists: true, isBinary: false, sizeBytes: 20 },
        ];
        const contextFilesByPath = {
          'src/ctx-a.ts': {
            status: 'loaded' as const,
            data: {
              path: 'src/ctx-a.ts',
              contents: 'export const ctxA = 1;\n',
              sizeBytes: 23,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          },
          'src/ctx-b.ts': {
            status: 'loaded' as const,
            data: {
              path: 'src/ctx-b.ts',
              contents: 'export const ctxB = 2;\n',
              sizeBytes: 23,
              isBinary: false,
              truncated: false,
              missing: false,
            },
          },
        };
        const comments: ReviewComment[] = [
          makeComment('diff-a-1', 'src/file-a.ts', {
            side: 'additions',
            lineNumber: 2,
            quote: 'const b = 2;',
            body: 'Comment on file A',
          }),
          makeComment('diff-b-1', 'src/file-b.ts', {
            side: 'additions',
            lineNumber: 2,
            quote: 'const b = 2;',
            body: 'Comment on file B',
          }),
          makeComment('ctx-a-1', 'src/ctx-a.ts', {
            side: 'additions',
            lineNumber: 1,
            quote: 'export const ctxA = 1;',
            body: 'Comment on ctx A',
          }),
          makeComment('ctx-b-1', 'src/ctx-b.ts', {
            side: 'additions',
            lineNumber: 1,
            quote: 'export const ctxB = 2;',
            body: 'Comment on ctx B',
          }),
          ...extraComments,
        ];

        const baseProps = {
          baseSha: 'abc123',
          files: diffFiles,
          patchesByKey,
          loadingKeys: new Set<string>(),
          onRequestPatch: vi.fn(),
          viewStyle: 'split' as const,
          theme: 'light' as const,
          comments,
          contextFiles,
          contextFilesByPath,
          onRequestContextFile: vi.fn(),
          onRequestContextFiles: vi.fn(),
          showContextFiles: true,
          showMissingFileOrphans: true,
          viewedMap: {},
          onToggleViewed: vi.fn(),
          onAddComment: vi.fn(),
          onUpdateComment: vi.fn(),
          onDeleteComment: vi.fn(),
          activeFileKey: null,
          activeBrief: null,
          contributingCommits: [],
          onJumpToPlan: vi.fn(),
          canComment: true,
        };

        return { baseProps };
      }

      function renderedFileDiffNames(): string[] {
        return fileDiffRenderSpy.mock.calls.map(
          (call) => (call[0] as { fileDiff?: { name?: string } })?.fileDiff?.name ?? '',
        );
      }

      it('re-renders only the targeted FileDiffCard on highlight set and clear', async () => {
        const { baseProps } = buildMultiCardFixture();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });

        fileDiffRenderSpy.mockClear();
        contextFileRenderSpy.mockClear();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="diff-a-1" />);
        });
        expect(renderedFileDiffNames()).toEqual(['src/file-a.ts']);
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
        expect(
          container.querySelector('[data-comment-id="diff-a-1"]')?.getAttribute('data-highlighted'),
        ).toBe('true');

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });
        expect(renderedFileDiffNames()).toEqual(['src/file-a.ts', 'src/file-a.ts']);
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
        expect(
          container.querySelector('[data-comment-id="diff-a-1"]')?.getAttribute('data-highlighted'),
        ).toBeNull();
      });

      it('re-renders only the targeted ContextFileCard on highlight set and clear', async () => {
        const { baseProps } = buildMultiCardFixture();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });

        fileDiffRenderSpy.mockClear();
        contextFileRenderSpy.mockClear();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="ctx-a-1" />);
        });
        expect(fileDiffRenderSpy).not.toHaveBeenCalled();
        expect(contextFileRenderSpy.mock.calls.map((c) => c[0])).toEqual(['src/ctx-a.ts']);
        expect(
          container.querySelector('[data-comment-id="ctx-a-1"]')?.getAttribute('data-highlighted'),
        ).toBe('true');

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });
        expect(fileDiffRenderSpy).not.toHaveBeenCalled();
        expect(contextFileRenderSpy.mock.calls.map((c) => c[0])).toEqual([
          'src/ctx-a.ts',
          'src/ctx-a.ts',
        ]);
        expect(
          container.querySelector('[data-comment-id="ctx-a-1"]')?.getAttribute('data-highlighted'),
        ).toBeNull();
      });

      it('re-renders only the previous and next target cards on rapid jumps between two files', async () => {
        const { baseProps } = buildMultiCardFixture();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });

        fileDiffRenderSpy.mockClear();
        contextFileRenderSpy.mockClear();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="diff-a-1" />);
        });
        expect(renderedFileDiffNames()).toEqual(['src/file-a.ts']);

        fileDiffRenderSpy.mockClear();
        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="diff-b-1" />);
        });
        expect(renderedFileDiffNames()).toEqual(['src/file-a.ts', 'src/file-b.ts']);
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
        expect(
          container.querySelector('[data-comment-id="diff-a-1"]')?.getAttribute('data-highlighted'),
        ).toBeNull();
        expect(
          container.querySelector('[data-comment-id="diff-b-1"]')?.getAttribute('data-highlighted'),
        ).toBe('true');

        fileDiffRenderSpy.mockClear();
        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });
        expect(renderedFileDiffNames()).toEqual(['src/file-b.ts']);
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
      });

      it('causes zero card re-renders for general, missing-file orphan, and unknown comment IDs', async () => {
        const generalComment = makeComment('gen-1', '', {
          lineNumber: 0,
          quote: '',
          body: 'General review comment',
        });
        const missingFileOrphan = makeComment('orphan-missing-1', 'src/deleted-file.ts', {
          lineNumber: 10,
          body: 'Comment on deleted file',
        });
        const { baseProps } = buildMultiCardFixture([generalComment, missingFileOrphan]);

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });

        // Expand general comments and missing-file orphans panels if collapsed so highlight state is observable.
        const toggleButtons = Array.from(container.querySelectorAll('button')).filter(
          (btn) =>
            btn.getAttribute('aria-expanded') === 'false' &&
            (btn.textContent?.includes('General Review Comments') ||
              btn.textContent?.includes('Orphaned Comments')),
        );
        for (const btn of toggleButtons) {
          await act(async () => {
            btn.click();
          });
        }

        fileDiffRenderSpy.mockClear();
        contextFileRenderSpy.mockClear();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="gen-1" />);
        });
        expect(fileDiffRenderSpy).not.toHaveBeenCalled();
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
        expect(
          container.querySelector('[data-comment-id="gen-1"]')?.getAttribute('data-highlighted'),
        ).toBe('true');

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="orphan-missing-1" />);
        });
        expect(fileDiffRenderSpy).not.toHaveBeenCalled();
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
        expect(
          container
            .querySelector('[data-comment-id="orphan-missing-1"]')
            ?.getAttribute('data-highlighted'),
        ).toBe('true');

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="nonexistent-id" />);
        });
        expect(fileDiffRenderSpy).not.toHaveBeenCalled();
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
      });

      it('causes zero card re-renders when targeting a comment hidden by triage filters', async () => {
        const hiddenOnPopulatedFile = makeComment('dismissed-a', 'src/file-a.ts', {
          side: 'additions',
          lineNumber: 2,
          body: 'Dismissed comment on file A',
          triageStatus: 'dismissed',
          source: 'agent',
          severity: 'suggestion',
        });
        const hiddenOnOtherwiseEmptyFile = makeComment('dismissed-c', 'src/file-c.ts', {
          side: 'additions',
          lineNumber: 2,
          body: 'Dismissed comment on file C',
          triageStatus: 'dismissed',
          source: 'agent',
          severity: 'suggestion',
        });
        const { baseProps } = buildMultiCardFixture([
          hiddenOnPopulatedFile,
          hiddenOnOtherwiseEmptyFile,
        ]);

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });

        fileDiffRenderSpy.mockClear();
        contextFileRenderSpy.mockClear();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="dismissed-a" />);
        });
        expect(fileDiffRenderSpy).not.toHaveBeenCalled();
        expect(contextFileRenderSpy).not.toHaveBeenCalled();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="dismissed-c" />);
        });
        expect(fileDiffRenderSpy).not.toHaveBeenCalled();
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
      });

      it('scopes highlight to the owning file card when targeting a reply comment ID', async () => {
        const replyOnA = makeComment('reply-a-1', 'src/file-a.ts', {
          parentId: 'diff-a-1',
          side: 'additions',
          lineNumber: 2,
          body: 'Reply on file A',
        });
        const { baseProps } = buildMultiCardFixture([replyOnA]);

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId={null} />);
        });

        fileDiffRenderSpy.mockClear();
        contextFileRenderSpy.mockClear();

        await act(async () => {
          root.render(<DiffWorkspace {...baseProps} highlightedCommentId="reply-a-1" />);
        });
        expect(renderedFileDiffNames()).toEqual(['src/file-a.ts']);
        expect(contextFileRenderSpy).not.toHaveBeenCalled();
      });
    });
  });
});
