import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type DiffFileSummary,
  type ReviewComment,
} from '../api/types';
import * as formatLib from '../lib/format';
import { DiffErrorBoundary } from './DiffErrorBoundary';
import { DiffWorkspace, normalizeSelectedLineRange } from './DiffWorkspace';

const fileDiffRenderSpy = vi.fn();
const parsePatchFilesSpy = vi.fn();

vi.mock('@pierre/diffs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/diffs')>();
  return {
    ...actual,
    parsePatchFiles: (
      ...args: Parameters<typeof actual.parsePatchFiles>
    ) => {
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
      return (
        <div
          data-testid="mock-file-diff"
          data-cache-key={props.fileDiff?.cacheKey ?? ''}
        />
      );
    },
  };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeFile(
  path: string,
  overrides: Partial<DiffFileSummary> = {},
): DiffFileSummary {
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

      constructor(
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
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
    const files = Array.from({ length: 20 }, (_, i) =>
      makeFile(`src/file-${i + 1}.ts`),
    );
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
      root.render(
        <DiffWorkspace
          {...baseProps}
          activeFileKey={getFileSelectionKey(file)}
        />,
      );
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
              patch: 'diff --git a/src/evicted.ts b/src/evicted.ts\n--- a/src/evicted.ts\n+++ b/src/evicted.ts\n@@ -1 +1 @@\n-a\n+b',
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
      container.querySelector(
        '[aria-label="Orphaned Comments (Removed / Reverted Files)"]',
      ),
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
    expect((cardObservers[0].options?.root as Element).className).toContain(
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
