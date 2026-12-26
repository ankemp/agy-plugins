import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type DiffFileSummary,
  type ReviewSnapshotDataResponse,
} from '../api/types';
import {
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
  baseSha = 'base-sha-1',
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
    worktrees: [],
    swarm: null,
    latestSeq: 1,
    deltaEntries: [],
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
