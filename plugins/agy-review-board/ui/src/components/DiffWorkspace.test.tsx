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
const parsePatchFilesSpy = vi.fn();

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
    FileDiff: (props: { fileDiff: { cacheKey?: string; name?: string } }) => {
      fileDiffRenderSpy(props);
      return <div data-testid="mock-file-diff" data-cache-key={props.fileDiff?.cacheKey ?? ''} />;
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
});
