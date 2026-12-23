import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type DiffFileSummary,
  type ReviewComment,
} from '../api/types';
import { DiffErrorBoundary } from './DiffErrorBoundary';
import { DiffWorkspace, normalizeSelectedLineRange } from './DiffWorkspace';

const fileDiffRenderSpy = vi.fn();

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
      observed: Element[] = [];
      disconnect = vi.fn();

      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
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

    await act(async () => {
      root.render(
        <DiffWorkspace
          baseSha="abc123"
          files={files}
          patchesByKey={{}}
          loadingKeys={new Set()}
          onRequestPatch={onRequestPatch}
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

    expect(observerInstances.length).toBe(20);
    const file18 = files[17];
    const observer18 = observerInstances.find((inst) =>
      inst.observed.some(
        (el) => el.getAttribute('data-file-key') === getFileSelectionKey(file18),
      ),
    );
    expect(observer18).toBeDefined();

    await act(async () => {
      observer18!.callback(
        [{ isIntersecting: true, target: observer18!.observed[0] } as IntersectionObserverEntry],
        observer18 as unknown as IntersectionObserver,
      );
    });

    expect(onRequestPatch).toHaveBeenCalledWith(file18);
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
});
