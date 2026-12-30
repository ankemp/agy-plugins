import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type DiffFileSummary,
  type LiveWorktreeInfo,
  type ReviewSnapshotDataResponse,
} from '../api/types';
import {
  getSelectedPatchKey,
  isPatchKeyActiveInSnapshot,
  pruneCacheByKey,
  usePrioritizedFetchQueue,
  type FetchBatchParams,
  type PrioritizedFetchQueueResult,
  type UsePrioritizedFetchQueueOptions,
} from './usePrioritizedFetchQueue';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFile(overrides: Partial<DiffFileSummary> = {}): DiffFileSummary {
  return {
    path: overrides.path ?? 'src/a.ts',
    oldPath: overrides.oldPath,
    status: overrides.status ?? 'M',
    additions: overrides.additions ?? 1,
    deletions: overrides.deletions ?? 0,
    isBinary: overrides.isBinary ?? false,
    hasUncommitted: overrides.hasUncommitted ?? false,
    contentHash: overrides.contentHash ?? `hash-${overrides.path ?? 'src/a.ts'}`,
    worktreePath: overrides.worktreePath,
    workerName: overrides.workerName,
  };
}

function makeSnapshot(
  files: DiffFileSummary[],
  baseSha: string | null = 'base-sha-1',
  worktrees: LiveWorktreeInfo[] = [],
): ReviewSnapshotDataResponse {
  return {
    unchanged: false,
    conversationId: 'conv-1',
    etag: 'etag-1',
    repos: [
      {
        name: 'repo',
        repoRoot: '/repo',
        branch: 'main',
        headSha: 'head-sha-1',
      },
    ],
    activeRepo: {
      name: 'repo',
      repoRoot: '/repo',
      branch: 'main',
      headSha: 'head-sha-1',
    },
    baseRefInfo: {
      baseRef: 'main',
      baseSha,
      source: 'merge-base',
      availableRefs: ['main'],
    },
    files,
    totalAdditions: files.length,
    totalDeletions: 0,
    commits: [],
    worktrees,
    swarm: null,
    turns: [],
    comments: [],
    viewed: {},
    rounds: [],
    openRound: null,
    artifacts: {
      implementationPlan: false,
      designSpec: false,
      walkthrough: false,
    },
  };
}

interface HarnessConfig<T> {
  initialSnapshot: ReviewSnapshotDataResponse | null;
  initialSelectedFileKey?: string | null;
  options: Omit<
    UsePrioritizedFetchQueueOptions<T>,
    'diffEpochRef' | 'mountedRef' | 'snapshotRef' | 'selectedFileKeyRef'
  >;
}

interface HarnessHandle<T> {
  getResult: () => PrioritizedFetchQueueResult<T>;
  diffEpochRef: { current: number };
  mountedRef: { current: boolean };
  snapshotRef: { current: ReviewSnapshotDataResponse | null };
  selectedFileKeyRef: { current: string | null };
  loadingRefsHistory: Array<Set<string>>;
  unmount: () => void;
}

interface QueueHarnessProps<T> {
  options: UsePrioritizedFetchQueueOptions<T>;
  onRender: (result: PrioritizedFetchQueueResult<T>) => void;
}

function QueueHarness<T>({ options, onRender }: QueueHarnessProps<T>) {
  const result = usePrioritizedFetchQueue<T>(options);
  onRender(result);
  return null;
}

function mountQueueHarness<T>(container: HTMLElement, config: HarnessConfig<T>): HarnessHandle<T> {
  let latestResult!: PrioritizedFetchQueueResult<T>;
  const loadingRefsHistory: Array<Set<string>> = [];
  const diffEpochRef = { current: 0 };
  const mountedRef = { current: true };
  const snapshotRef = { current: config.initialSnapshot };
  const selectedFileKeyRef = { current: config.initialSelectedFileKey ?? null };

  const root: Root = createRoot(container);
  act(() => {
    root.render(
      createElement(QueueHarness<T>, {
        options: {
          ...config.options,
          diffEpochRef,
          mountedRef,
          snapshotRef,
          selectedFileKeyRef,
        },
        onRender: (result) => {
          latestResult = result;
          loadingRefsHistory.push(result.loadingKeys);
        },
      }),
    );
  });

  return {
    getResult: () => latestResult,
    diffEpochRef,
    mountedRef,
    snapshotRef,
    selectedFileKeyRef,
    loadingRefsHistory,
    unmount: () => {
      act(() => {
        mountedRef.current = false;
        root.unmount();
      });
    },
  };
}

describe('usePrioritizedFetchQueue', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it('enforces maxConcurrent and drains queued batches as active requests complete', async () => {
    const files = [
      makeFile({ path: 'f1.ts' }),
      makeFile({ path: 'f2.ts' }),
      makeFile({ path: 'f3.ts' }),
      makeFile({ path: 'f4.ts' }),
    ];
    const snapshot = makeSnapshot(files);
    const deferreds: Array<Deferred<Record<string, string>>> = [];
    const calls: FetchBatchParams[] = [];

    const harness = mountQueueHarness<string>(container, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 2,
        maxCacheEntries: 10,
        batchSize: 1,
        isEligible: () => true,
        fetchBatch: (params) => {
          calls.push(params);
          const d = createDeferred<Record<string, string>>();
          deferreds.push(d);
          return d.promise;
        },
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    act(() => {
      harness.getResult().request(files);
    });

    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.items[0].file.path)).toEqual(['f1.ts', 'f2.ts']);
    expect(harness.getResult().loadingKeys.size).toBe(4);

    await act(async () => {
      deferreds[0].resolve({ [calls[0].items[0].patchKey]: 'val-1' });
      await Promise.resolve();
    });

    expect(calls).toHaveLength(3);
    expect(calls[2].items[0].file.path).toBe('f3.ts');
    expect(harness.getResult().cacheByKey[calls[0].items[0].patchKey]).toBe('val-1');

    await act(async () => {
      deferreds[1].resolve({ [calls[1].items[0].patchKey]: 'val-2' });
      await Promise.resolve();
    });

    expect(calls).toHaveLength(4);
    expect(calls[3].items[0].file.path).toBe('f4.ts');

    await act(async () => {
      deferreds[2].resolve({ [calls[2].items[0].patchKey]: 'val-3' });
      deferreds[3].resolve({ [calls[3].items[0].patchKey]: 'val-4' });
      await Promise.resolve();
    });

    expect(harness.getResult().loadingKeys.size).toBe(0);
    expect(Object.keys(harness.getResult().cacheByKey)).toHaveLength(4);
    harness.unmount();
  });

  it('prioritizes the selected file on enqueue and when selecting the next queued batch to drain', async () => {
    const files = [
      makeFile({ path: 'a.ts' }),
      makeFile({ path: 'b.ts' }),
      makeFile({ path: 'c.ts' }),
      makeFile({ path: 'd.ts' }),
    ];
    const snapshot = makeSnapshot(files);
    const deferreds: Array<Deferred<Record<string, string>>> = [];
    const startedPaths: string[] = [];

    const harness = mountQueueHarness<string>(container, {
      initialSnapshot: snapshot,
      initialSelectedFileKey: getFileSelectionKey(files[2]),
      options: {
        maxConcurrent: 1,
        maxCacheEntries: 10,
        batchSize: 1,
        isEligible: () => true,
        fetchBatch: (params) => {
          startedPaths.push(params.items[0].file.path);
          const d = createDeferred<Record<string, string>>();
          deferreds.push(d);
          return d.promise;
        },
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    act(() => {
      harness.getResult().request(files, { prioritizeSelected: true });
    });

    // Selected file c.ts starts first.
    expect(startedPaths).toEqual(['c.ts']);

    // Switch selection to d.ts before c.ts finishes.
    harness.selectedFileKeyRef.current = getFileSelectionKey(files[3]);

    await act(async () => {
      deferreds[0].resolve({ [getFilePatchKey('base-sha-1', files[2])]: 'c' });
      await Promise.resolve();
    });

    // Next drained batch should be d.ts, jumping ahead of a.ts and b.ts.
    expect(startedPaths).toEqual(['c.ts', 'd.ts']);

    harness.unmount();
  });

  it('supports two-stage chunking with initialFastBatch followed by batchSize chunks', () => {
    const files = Array.from({ length: 18 }, (_, i) => makeFile({ path: `src/file-${i}.ts` }));
    const snapshot = makeSnapshot(files);
    const batchSizes: number[] = [];

    const harness = mountQueueHarness<string>(container, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 5,
        maxCacheEntries: 50,
        batchSize: 10,
        initialFastBatch: 5,
        isEligible: () => true,
        fetchBatch: (params) => {
          batchSizes.push(params.items.length);
          return new Promise(() => {});
        },
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    act(() => {
      harness.getResult().request(files, { twoStage: true });
    });

    expect(batchSizes).toEqual([5, 10, 3]);
    harness.unmount();
  });

  it('ignores stale responses after epoch bump and invokes onEvict on stale payloads', async () => {
    const file = makeFile({ path: 'img.png' });
    const snapshot = makeSnapshot([file]);
    const deferred = createDeferred<Record<string, { url: string }>>();
    const onEvict = vi.fn();

    const harness = mountQueueHarness<{ url: string }>(container, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 2,
        maxCacheEntries: 10,
        batchSize: 1,
        isEligible: () => true,
        fetchBatch: () => deferred.promise,
        onEvict,
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    act(() => {
      harness.getResult().requestOne(file);
    });

    // Bump epoch before the response arrives.
    harness.diffEpochRef.current += 1;
    const staleVal = { url: 'blob:stale' };

    await act(async () => {
      deferred.resolve({ [getFilePatchKey('base-sha-1', file)]: staleVal });
      await Promise.resolve();
    });

    expect(onEvict).toHaveBeenCalledTimes(1);
    expect(onEvict).toHaveBeenCalledWith(staleVal);
    expect(Object.keys(harness.getResult().cacheByKey)).toHaveLength(0);
    harness.unmount();
  });

  it('aborts in-flight requests on cancel, clears cache and invokes onEvict when clearCache is true', async () => {
    const f1 = makeFile({ path: 'a.png' });
    const f2 = makeFile({ path: 'b.png' });
    const snapshot = makeSnapshot([f1, f2]);
    const signals: Array<AbortSignal | undefined> = [];
    const deferreds: Array<Deferred<Record<string, { url: string }>>> = [];
    const onEvict = vi.fn();

    const harness = mountQueueHarness<{ url: string }>(container, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 2,
        maxCacheEntries: 10,
        batchSize: 1,
        isEligible: () => true,
        fetchBatch: (params) => {
          signals.push(params.signal);
          const d = createDeferred<Record<string, { url: string }>>();
          deferreds.push(d);
          return d.promise;
        },
        onEvict,
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    act(() => {
      harness.getResult().request([f1, f2]);
    });

    const cachedVal = { url: 'blob:a' };
    await act(async () => {
      deferreds[0].resolve({ [getFilePatchKey('base-sha-1', f1)]: cachedVal });
      await Promise.resolve();
    });

    expect(signals[1]?.aborted).toBe(false);
    const epochBefore = harness.diffEpochRef.current;

    // Cancel without clearing cache: aborts f2, keeps f1 cached.
    act(() => {
      harness.getResult().cancel(false);
    });

    expect(harness.diffEpochRef.current).toBe(epochBefore + 1);
    expect(signals[1]?.aborted).toBe(true);
    expect(harness.getResult().loadingKeys.size).toBe(0);
    expect(harness.getResult().cacheByKey[getFilePatchKey('base-sha-1', f1)]).toBe(cachedVal);
    expect(onEvict).not.toHaveBeenCalled();

    // Cancel with clearCache=true: revokes f1 and clears cache.
    act(() => {
      harness.getResult().cancel(true);
    });

    expect(onEvict).toHaveBeenCalledTimes(1);
    expect(onEvict).toHaveBeenCalledWith(cachedVal);
    expect(Object.keys(harness.getResult().cacheByKey)).toHaveLength(0);

    harness.unmount();
  });

  it('invokes onUnauthorized on HTTP 401 and onError with formatted message on other errors', async () => {
    const f1 = makeFile({ path: 'auth.ts' });
    const f2 = makeFile({ path: 'boom.ts' });
    const snapshot = makeSnapshot([f1, f2]);
    const onUnauthorized = vi.fn();
    const onError = vi.fn();
    let callIdx = 0;

    const harness = mountQueueHarness<string>(container, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 1,
        maxCacheEntries: 10,
        batchSize: 1,
        isEligible: () => true,
        fetchBatch: () => {
          callIdx += 1;
          if (callIdx === 1) {
            return Promise.reject(new ApiError(401, 'Unauthorized'));
          }
          return Promise.reject(new Error('network down'));
        },
        formatError: (items, err) =>
          `Failed for ${items[0].file.path}: ${err instanceof Error ? err.message : 'unknown'}`,
        onError,
        onUnauthorized,
      },
    });

    await act(async () => {
      harness.getResult().requestOne(f1);
      await Promise.resolve();
    });

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(harness.getResult().loadingKeys.size).toBe(0);

    await act(async () => {
      harness.getResult().requestOne(f2);
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith('Failed for boom.ts: network down');
    expect(harness.getResult().loadingKeys.size).toBe(0);
    harness.unmount();
  });

  it('evicts oldest non-protected entries via LRU, protects selected file, and invokes onEvict on LRU, force-replace, inactive snapshot, and unmount', async () => {
    const f1 = makeFile({ path: '1.png' });
    const f2 = makeFile({ path: '2.png' });
    const f3 = makeFile({ path: '3.png' });
    const f4 = makeFile({ path: '4.png' });
    const snapshot = makeSnapshot([f1, f2, f3, f4]);
    const onEvict = vi.fn();
    let version = 0;

    const harness = mountQueueHarness<{ id: string }>(container, {
      initialSnapshot: snapshot,
      initialSelectedFileKey: getFileSelectionKey(f1),
      options: {
        maxConcurrent: 1,
        maxCacheEntries: 2,
        batchSize: 1,
        isEligible: () => true,
        fetchBatch: async ({ items }) => {
          version += 1;
          return { [items[0].patchKey]: { id: `${items[0].file.path}#${version}` } };
        },
        onEvict,
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    // Load f1 (selected) and f2 -> cache size = 2.
    await act(async () => {
      harness.getResult().requestOne(f1);
      await Promise.resolve();
    });
    await act(async () => {
      harness.getResult().requestOne(f2);
      await Promise.resolve();
    });
    expect(onEvict).not.toHaveBeenCalled();

    // Load f3 -> cache exceeds maxCacheEntries (2). f1 is protected (selected), so f2 is evicted.
    await act(async () => {
      harness.getResult().requestOne(f3);
      await Promise.resolve();
    });

    expect(onEvict).toHaveBeenCalledTimes(1);
    expect(onEvict).toHaveBeenLastCalledWith({ id: '2.png#2' });
    expect(harness.getResult().cacheByKey[getFilePatchKey('base-sha-1', f1)]).toEqual({
      id: '1.png#1',
    });
    expect(harness.getResult().cacheByKey[getFilePatchKey('base-sha-1', f2)]).toBeUndefined();
    expect(harness.getResult().cacheByKey[getFilePatchKey('base-sha-1', f3)]).toEqual({
      id: '3.png#3',
    });

    // Force-reload f3 -> previous f3 entry is evicted and replaced.
    await act(async () => {
      harness.getResult().requestOne(f3, { force: true });
      await Promise.resolve();
    });
    expect(onEvict).toHaveBeenCalledTimes(2);
    expect(onEvict).toHaveBeenLastCalledWith({ id: '3.png#3' });
    expect(harness.getResult().cacheByKey[getFilePatchKey('base-sha-1', f3)]).toEqual({
      id: '3.png#4',
    });

    // Prune against a snapshot that dropped f3 -> f3 is evicted.
    const shrunkSnapshot = makeSnapshot([f1]);
    harness.snapshotRef.current = shrunkSnapshot;
    act(() => {
      harness.getResult().prune(shrunkSnapshot);
    });
    expect(onEvict).toHaveBeenCalledTimes(3);
    expect(onEvict).toHaveBeenLastCalledWith({ id: '3.png#4' });
    expect(Object.keys(harness.getResult().cacheByKey)).toEqual([
      getFilePatchKey('base-sha-1', f1),
    ]);

    // Unmount -> remaining cached entry (f1) is evicted.
    harness.unmount();
    expect(onEvict).toHaveBeenCalledTimes(4);
    expect(onEvict).toHaveBeenLastCalledWith({ id: '1.png#1' });
  });

  it('keys requests with patchKeyScopeRef and keeps turn entries during SSE prune when activeFilesRef contains them', async () => {
    const branchFile = makeFile({ path: 'src/branch.ts', contentHash: 'h-branch' });
    const turnFile = makeFile({ path: 'src/turn.ts', contentHash: 'h-turn' });
    const turnScope = { turnId: 'turn-1', turnMode: 'turn' as const };
    const expectedTurnKey = getFilePatchKey('base-sha-1', turnFile, turnScope);
    const patchKeyScopeRef = {
      current: turnScope as { turnId: string; turnMode: 'turn' | 'since' } | undefined,
    };
    const activeFilesRef = { current: [turnFile] as DiffFileSummary[] | null };
    const snapshot = makeSnapshot([branchFile], 'base-sha-1');
    const seenKeys: string[] = [];

    const harness = mountQueueHarness<string>(container, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 2,
        maxCacheEntries: 10,
        batchSize: 5,
        isEligible: () => true,
        patchKeyScopeRef,
        activeFilesRef,
        fetchBatch: async ({ items }) => {
          const out: Record<string, string> = {};
          for (const item of items) {
            seenKeys.push(item.patchKey);
            out[item.patchKey] = `turn-diff:${item.file.path}`;
          }
          return out;
        },
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    await act(async () => {
      harness.getResult().request([turnFile]);
      await Promise.resolve();
    });

    expect(seenKeys).toEqual([expectedTurnKey]);
    expect(expectedTurnKey.startsWith('turn:turn-1:turn:')).toBe(true);
    expect(harness.getResult().cacheByKey[expectedTurnKey]).toBe('turn-diff:src/turn.ts');

    // Simulate SSE snapshot push updating branch files (turnFile is NOT in snapshot.files)
    const nextSnapshot = makeSnapshot([makeFile({ path: 'src/other.ts' })], 'base-sha-2');
    harness.snapshotRef.current = nextSnapshot;
    act(() => {
      harness.getResult().prune(nextSnapshot);
    });

    // Turn-scoped entry must still be cached because activeFilesRef still lists turnFile
    expect(harness.getResult().cacheByKey[expectedTurnKey]).toBe('turn-diff:src/turn.ts');
    harness.unmount();
  });

  it('does not fall back to snapshot.files when activeFilesRef.current is empty array', async () => {
    const branchFile = makeFile({ path: 'src/branch.ts', contentHash: 'h-branch' });
    const branchKey = getFilePatchKey('base-sha-1', branchFile);
    const snapshot = makeSnapshot([branchFile], 'base-sha-1');
    const activeFilesRef = { current: [branchFile] as DiffFileSummary[] | null };
    const patchKeyScopeRef = { current: undefined };

    const harness = mountQueueHarness<string>(container, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 2,
        maxCacheEntries: 10,
        batchSize: 5,
        isEligible: () => true,
        patchKeyScopeRef,
        activeFilesRef,
        fetchBatch: async ({ items }) => ({ [items[0].patchKey]: 'branch-diff' }),
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    await act(async () => {
      harness.getResult().request([branchFile]);
      await Promise.resolve();
    });
    expect(harness.getResult().cacheByKey[branchKey]).toBe('branch-diff');

    // Switch to an in-flight turn where activeFilesRef is []
    activeFilesRef.current = [];
    act(() => {
      harness.getResult().prune(snapshot);
    });

    // Zero keys are active when activeFilesRef.current is [] — must NOT fall back to snapshot.files
    expect(Object.keys(harness.getResult().cacheByKey)).toHaveLength(0);
    harness.unmount();
  });

  it('maintains loadingKeys referential stability when no keys change and works without global AbortController', async () => {
    const f1 = makeFile({ path: 'ok.ts' });
    const fBin = makeFile({ path: 'bin.dat', isBinary: true });
    const snapshot = makeSnapshot([f1, fBin]);

    const originalAbortController = globalThis.AbortController;
    // @ts-expect-error testing non-browser/stubbed environment without AbortController
    globalThis.AbortController = undefined;

    try {
      const harness = mountQueueHarness<string>(container, {
        initialSnapshot: snapshot,
        options: {
          maxConcurrent: 2,
          maxCacheEntries: 10,
          batchSize: 5,
          isEligible: (file) => !file.isBinary,
          fetchBatch: async ({ items, signal }) => {
            expect(signal).toBeUndefined();
            return { [items[0].patchKey]: 'diff-ok' };
          },
          formatError: () => 'err',
          onError: vi.fn(),
          onUnauthorized: vi.fn(),
        },
      });

      const initialLoadingRef = harness.getResult().loadingKeys;

      // Requesting ineligible file or canceling while empty should not change loadingKeys reference.
      act(() => {
        harness.getResult().request([fBin]);
        harness.getResult().cancel(false);
      });
      expect(harness.getResult().loadingKeys).toBe(initialLoadingRef);

      await act(async () => {
        harness.getResult().request([f1, f1, fBin]);
        await Promise.resolve();
      });

      expect(harness.getResult().cacheByKey[getFilePatchKey('base-sha-1', f1)]).toBe('diff-ok');
      expect(harness.getResult().loadingKeys.size).toBe(0);
      harness.unmount();
    } finally {
      globalThis.AbortController = originalAbortController;
    }
  });
});

function makeWorktree(
  worktreePath: string,
  files: DiffFileSummary[],
  workerName = 'worker-1',
): LiveWorktreeInfo {
  return {
    workerName,
    wave: null,
    worktreePath,
    headSha: 'wt-head-1',
    commits: [],
    files,
  };
}

describe('snapshot key index helpers', () => {
  it('handles null snapshots and null selectedFileKey', () => {
    const file = makeFile({ path: 'src/a.ts' });
    const snapshot = makeSnapshot([file]);

    expect(isPatchKeyActiveInSnapshot(null, getFilePatchKey('base-sha-1', file))).toBe(false);
    expect(getSelectedPatchKey(null, getFileSelectionKey(file))).toBeNull();
    expect(getSelectedPatchKey(snapshot, null)).toBeNull();
    expect(getSelectedPatchKey(snapshot, '')).toBeNull();
  });

  it('indexes main repo and worktree files with inherited and explicit worktreePath', () => {
    const mainFile = makeFile({ path: 'src/main.ts', contentHash: 'h-main' });
    const inheritedWtFile = makeFile({ path: 'src/wt.ts', contentHash: 'h-wt-1' });
    const explicitWtFile = makeFile({
      path: 'src/override.ts',
      contentHash: 'h-wt-2',
      worktreePath: '/wt/custom',
    });

    const snapshot = makeSnapshot([mainFile], 'base-sha-1', [
      makeWorktree('/wt/worker-a', [inheritedWtFile, explicitWtFile]),
    ]);

    const mainPatchKey = getFilePatchKey('base-sha-1', mainFile);
    const inheritedWtPatchKey = getFilePatchKey('base-sha-1', {
      ...inheritedWtFile,
      worktreePath: '/wt/worker-a',
    });
    const explicitWtPatchKey = getFilePatchKey('base-sha-1', explicitWtFile);

    expect(isPatchKeyActiveInSnapshot(snapshot, mainPatchKey)).toBe(true);
    expect(isPatchKeyActiveInSnapshot(snapshot, inheritedWtPatchKey)).toBe(true);
    expect(isPatchKeyActiveInSnapshot(snapshot, explicitWtPatchKey)).toBe(true);
    // Inherited file should not match as a main-repo file or under a different baseSha.
    expect(
      isPatchKeyActiveInSnapshot(snapshot, getFilePatchKey('base-sha-1', inheritedWtFile)),
    ).toBe(false);
    expect(isPatchKeyActiveInSnapshot(snapshot, getFilePatchKey('other-sha', mainFile))).toBe(
      false,
    );

    expect(getSelectedPatchKey(snapshot, getFileSelectionKey(mainFile))).toBe(mainPatchKey);
    expect(
      getSelectedPatchKey(
        snapshot,
        getFileSelectionKey({ path: inheritedWtFile.path, worktreePath: '/wt/worker-a' }),
      ),
    ).toBe(inheritedWtPatchKey);
    expect(getSelectedPatchKey(snapshot, getFileSelectionKey(explicitWtFile))).toBe(
      explicitWtPatchKey,
    );
    expect(getSelectedPatchKey(snapshot, 'repo:src/missing.ts')).toBeNull();
  });

  it('preserves first-match behavior in getSelectedPatchKey when duplicate selection keys exist', () => {
    const first = makeFile({ path: 'src/dup.ts', contentHash: 'first-hash' });
    const second = makeFile({ path: 'src/dup.ts', contentHash: 'second-hash' });
    const snapshot = makeSnapshot([first, second], 'base-sha-1');

    expect(getSelectedPatchKey(snapshot, getFileSelectionKey(first))).toBe(
      getFilePatchKey('base-sha-1', first),
    );
    expect(isPatchKeyActiveInSnapshot(snapshot, getFilePatchKey('base-sha-1', first))).toBe(true);
    expect(isPatchKeyActiveInSnapshot(snapshot, getFilePatchKey('base-sha-1', second))).toBe(true);
  });

  it('recomputes lookups independently for replaced snapshot objects', () => {
    const f1 = makeFile({ path: 'src/a.ts', contentHash: 'v1' });
    const f1Updated = makeFile({ path: 'src/a.ts', contentHash: 'v2' });
    const wtFile = makeFile({ path: 'src/b.ts', contentHash: 'wt-v1' });

    const snap1 = makeSnapshot([f1], 'base-1', [makeWorktree('/wt/1', [wtFile])]);
    const snap2 = makeSnapshot([f1Updated], 'base-2');

    const k1 = getFilePatchKey('base-1', f1);
    const kWt = getFilePatchKey('base-1', { ...wtFile, worktreePath: '/wt/1' });
    const k2 = getFilePatchKey('base-2', f1Updated);

    expect(isPatchKeyActiveInSnapshot(snap1, k1)).toBe(true);
    expect(isPatchKeyActiveInSnapshot(snap1, kWt)).toBe(true);
    expect(getSelectedPatchKey(snap1, getFileSelectionKey(f1))).toBe(k1);

    expect(isPatchKeyActiveInSnapshot(snap2, k1)).toBe(false);
    expect(isPatchKeyActiveInSnapshot(snap2, kWt)).toBe(false);
    expect(isPatchKeyActiveInSnapshot(snap2, k2)).toBe(true);
    expect(getSelectedPatchKey(snap2, getFileSelectionKey(f1Updated))).toBe(k2);
  });

  it('prunes inactive keys, preserves referential stability when unchanged, and protects selected worktree files', () => {
    const mainA = makeFile({ path: 'src/a.ts', contentHash: 'ha' });
    const mainB = makeFile({ path: 'src/b.ts', contentHash: 'hb' });
    const wtC = makeFile({ path: 'src/c.ts', contentHash: 'hc' });

    const snap1 = makeSnapshot([mainA, mainB], null, [makeWorktree('/wt/1', [wtC])]);
    const kA = getFilePatchKey(null, mainA);
    const kB = getFilePatchKey(null, mainB);
    const kC = getFilePatchKey(null, { ...wtC, worktreePath: '/wt/1' });

    // Empty cache returns same reference.
    const empty: Record<string, string | undefined> = {};
    expect(pruneCacheByKey(empty, snap1, null, 10)).toBe(empty);

    // Unchanged cache within maxEntries returns same reference.
    const activeCache: Record<string, string | undefined> = { [kC]: 'c', [kA]: 'a', [kB]: 'b' };
    expect(pruneCacheByKey(activeCache, snap1, null, 10)).toBe(activeCache);

    // When trimming to maxEntries=2, selected worktree file (oldest entry kC) is protected,
    // so kA is evicted while kC and newest entry kB are kept.
    const onEvict = vi.fn();
    const trimmed = pruneCacheByKey(
      activeCache,
      snap1,
      getFileSelectionKey({ path: wtC.path, worktreePath: '/wt/1' }),
      2,
      onEvict,
    );
    expect(trimmed).toEqual({ [kC]: 'c', [kB]: 'b' });
    expect(onEvict).toHaveBeenCalledTimes(1);
    expect(onEvict).toHaveBeenCalledWith('a');

    // Replacing snapshot drops kC and keeps only kB.
    const snap2 = makeSnapshot([mainB], null);
    const onEvict2 = vi.fn();
    const prunedAfterReplace = pruneCacheByKey(trimmed, snap2, null, 10, onEvict2);
    expect(prunedAfterReplace).toEqual({ [kB]: 'b' });
    expect(onEvict2).toHaveBeenCalledTimes(1);
    expect(onEvict2).toHaveBeenCalledWith('c');
  });

  it('isolates branch-scoped turn keys against the same snapshot reference without polluting unscoped cache', async () => {
    const file = makeFile({ path: 'src/shared.ts', contentHash: 'h-shared' });
    const snapshot = makeSnapshot([file], 'base-sha-1');
    const scopeA = { turnId: 'turn-1', turnMode: 'turn' as const, branch: 'feat-a' };
    const scopeB = { turnId: 'turn-1', turnMode: 'turn' as const, branch: 'feat-b' };
    const keyA = getFilePatchKey('base-sha-1', file, scopeA);
    const keyB = getFilePatchKey('base-sha-1', file, scopeB);
    const unscopedKey = getFilePatchKey('base-sha-1', file);

    expect(keyA).not.toBe(keyB);
    expect(isPatchKeyActiveInSnapshot(snapshot, unscopedKey)).toBe(true);

    const patchKeyScopeRef: { current: typeof scopeA | typeof scopeB | undefined } = {
      current: scopeA,
    };

    const harnessContainer = document.createElement('div');
    document.body.appendChild(harnessContainer);

    const harness = mountQueueHarness<string>(harnessContainer, {
      initialSnapshot: snapshot,
      options: {
        maxConcurrent: 2,
        maxCacheEntries: 10,
        batchSize: 5,
        isEligible: () => true,
        patchKeyScopeRef,
        fetchBatch: async ({ items }) => {
          const out: Record<string, string> = {};
          for (const item of items) {
            out[item.patchKey] = `patch:${item.patchKey}`;
          }
          return out;
        },
        formatError: () => 'err',
        onError: vi.fn(),
        onUnauthorized: vi.fn(),
      },
    });

    try {
      // Request under feat-a and keep on prune against the same snapshot object.
      await act(async () => {
        harness.getResult().request([file]);
        await Promise.resolve();
      });
      expect(harness.getResult().cacheByKey[keyA]).toBe(`patch:${keyA}`);

      act(() => {
        harness.getResult().prune(snapshot);
      });
      expect(harness.getResult().cacheByKey[keyA]).toBe(`patch:${keyA}`);

      // Switch scope to feat-b on the SAME snapshot object reference: feat-a key must be pruned.
      patchKeyScopeRef.current = scopeB;
      act(() => {
        harness.getResult().prune(snapshot);
      });
      expect(harness.getResult().cacheByKey[keyA]).toBeUndefined();

      // Request under feat-b stores under feat-b key.
      await act(async () => {
        harness.getResult().request([file]);
        await Promise.resolve();
      });
      expect(harness.getResult().cacheByKey[keyB]).toBe(`patch:${keyB}`);

      // Switch to unscoped (undefined) on the SAME snapshot reference: feat-b key is pruned, unscoped matches.
      patchKeyScopeRef.current = undefined;
      act(() => {
        harness.getResult().prune(snapshot);
      });
      expect(harness.getResult().cacheByKey[keyB]).toBeUndefined();
      expect(isPatchKeyActiveInSnapshot(snapshot, unscopedKey)).toBe(true);
    } finally {
      harness.unmount();
      harnessContainer.remove();
    }
  });
});
