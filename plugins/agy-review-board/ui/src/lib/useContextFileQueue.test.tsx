import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type {
  ContextFileRequest,
  ContextFileResponse,
  ContextFileSummary,
  ReviewSnapshotDataResponse,
} from '../api/types';
import { useContextFileQueue, type ContextFileQueueResult } from './useContextFileQueue';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(contextFiles: ContextFileSummary[]): ReviewSnapshotDataResponse {
  return {
    unchanged: false,
    etag: 'etag-1',
    conversationId: 'conv-1',
    repos: [{ repoRoot: '/repo/a', name: 'a', branch: 'main', headSha: 'bbbb2222' }],
    activeRepo: { repoRoot: '/repo/a', name: 'a', branch: 'main', headSha: 'bbbb2222' },
    baseRefInfo: {
      baseRef: 'main',
      baseSha: 'aaaa1111',
      source: 'merge-base',
      availableRefs: ['main'],
    },
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    commits: [],
    worktrees: [],
    turns: [],
    comments: [],
    viewed: {},
    openRound: null,
    rounds: [],
    artifacts: { implementationPlan: false, designSpec: false, walkthrough: false },
    swarm: null,
    contextFiles,
  };
}

function makeContextResponse(path: string, contents = `// ${path}\n`): ContextFileResponse {
  return {
    path,
    contents,
    sizeBytes: contents.length,
    isBinary: false,
    truncated: false,
    missing: false,
  };
}

interface QueueHarnessProps {
  maxConcurrent?: number;
  maxCacheEntries?: number;
  mountedRef: { current: boolean };
  snapshotRef: { current: ReviewSnapshotDataResponse | null };
  selectedFileKeyRef: { current: string | null };
  onUnauthorized: () => void;
  fetcher: (
    req: ContextFileRequest,
    reqOpts?: { signal?: AbortSignal },
  ) => Promise<ContextFileResponse>;
  onUpdate: (result: ContextFileQueueResult) => void;
}

function QueueHarness({
  maxConcurrent,
  maxCacheEntries,
  mountedRef,
  snapshotRef,
  selectedFileKeyRef,
  onUnauthorized,
  fetcher,
  onUpdate,
}: QueueHarnessProps) {
  const q = useContextFileQueue({
    maxConcurrent,
    maxCacheEntries,
    mountedRef,
    snapshotRef,
    selectedFileKeyRef,
    onUnauthorized,
    fetcher,
  });
  onUpdate(q);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [mountedRef]);
  return null;
}

describe('useContextFileQueue', () => {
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

  function mountQueue(opts: {
    contextFiles: ContextFileSummary[];
    maxConcurrent?: number;
    maxCacheEntries?: number;
    selectedFileKey?: string | null;
    onUnauthorized?: () => void;
    fetcher: (
      req: ContextFileRequest,
      reqOpts?: { signal?: AbortSignal },
    ) => Promise<ContextFileResponse>;
  }) {
    const mountedRef = { current: true };
    const snapshotRef = {
      current: makeSnapshot(opts.contextFiles) as ReviewSnapshotDataResponse | null,
    };
    const selectedFileKeyRef = { current: opts.selectedFileKey ?? null };
    const onUnauthorized = opts.onUnauthorized ?? vi.fn();
    let latest!: ContextFileQueueResult;

    return {
      render: async () => {
        await act(async () => {
          root.render(
            <QueueHarness
              maxConcurrent={opts.maxConcurrent}
              maxCacheEntries={opts.maxCacheEntries}
              mountedRef={mountedRef}
              snapshotRef={snapshotRef}
              selectedFileKeyRef={selectedFileKeyRef}
              onUnauthorized={onUnauthorized}
              fetcher={opts.fetcher}
              onUpdate={(q) => {
                latest = q;
              }}
            />,
          );
        });
      },
      get current() {
        return latest;
      },
      snapshotRef,
      selectedFileKeyRef,
      onUnauthorized,
    };
  }

  it('caps concurrent requests at maxConcurrent and prioritizes active or prioritized files ahead of background queue', async () => {
    const contextFiles: ContextFileSummary[] = Array.from({ length: 6 }, (_, i) => ({
      path: `src/ctx-${i}.ts`,
      exists: true,
      isBinary: false,
      sizeBytes: 32,
    }));

    const pending = new Map<string, Deferred<ContextFileResponse>>();
    const startedOrder: string[] = [];
    let inFlight = 0;
    let peakInFlight = 0;

    const fetcher = vi.fn((req: ContextFileRequest) => {
      startedOrder.push(req.filePath);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const d = createDeferred<ContextFileResponse>();
      pending.set(req.filePath, d);
      return d.promise.finally(() => {
        inFlight -= 1;
      });
    });

    const harness = mountQueue({ contextFiles, maxConcurrent: 2, fetcher });
    await harness.render();

    // Queue 5 background files -> only 2 should be in-flight
    await act(async () => {
      harness.current.request([
        'src/ctx-0.ts',
        'src/ctx-1.ts',
        'src/ctx-2.ts',
        'src/ctx-3.ts',
        'src/ctx-4.ts',
      ]);
    });

    expect(startedOrder).toEqual(['src/ctx-0.ts', 'src/ctx-1.ts']);
    expect(peakInFlight).toBe(2);

    // Prioritize off-screen src/ctx-5.ts while ctx-2..4 are queued
    await act(async () => {
      harness.current.requestOne('src/ctx-5.ts', { prioritize: true });
    });

    // Complete ctx-0 -> ctx-5 must start BEFORE ctx-2
    await act(async () => {
      pending.get('src/ctx-0.ts')!.resolve(makeContextResponse('src/ctx-0.ts'));
      await Promise.resolve();
    });

    expect(startedOrder).toEqual(['src/ctx-0.ts', 'src/ctx-1.ts', 'src/ctx-5.ts']);
    expect(peakInFlight).toBe(2);

    // Drain remaining
    for (const path of [
      'src/ctx-1.ts',
      'src/ctx-5.ts',
      'src/ctx-2.ts',
      'src/ctx-3.ts',
      'src/ctx-4.ts',
    ]) {
      await act(async () => {
        pending.get(path)!.resolve(makeContextResponse(path));
        await Promise.resolve();
      });
    }

    expect(startedOrder).toEqual([
      'src/ctx-0.ts',
      'src/ctx-1.ts',
      'src/ctx-5.ts',
      'src/ctx-2.ts',
      'src/ctx-3.ts',
      'src/ctx-4.ts',
    ]);
    expect(peakInFlight).toBe(2);
    expect(Object.keys(harness.current.contextFilesByPath)).toHaveLength(6);
  });

  it('aborts in-flight requests via AbortController on cancel() and unmount, and clears stale queue', async () => {
    const contextFiles: ContextFileSummary[] = [
      { path: 'src/a.ts', exists: true, isBinary: false, sizeBytes: 10 },
      { path: 'src/b.ts', exists: true, isBinary: false, sizeBytes: 10 },
      { path: 'src/c.ts', exists: true, isBinary: false, sizeBytes: 10 },
    ];
    const signals = new Map<string, AbortSignal | undefined>();
    const pending = new Map<string, Deferred<ContextFileResponse>>();

    const fetcher = vi.fn((req: ContextFileRequest, reqOpts?: { signal?: AbortSignal }) => {
      signals.set(req.filePath, reqOpts?.signal);
      const d = createDeferred<ContextFileResponse>();
      pending.set(req.filePath, d);
      return d.promise;
    });

    const harness = mountQueue({ contextFiles, maxConcurrent: 2, fetcher });
    await harness.render();

    await act(async () => {
      harness.current.request(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    });

    expect(signals.get('src/a.ts')?.aborted).toBe(false);
    expect(signals.get('src/b.ts')?.aborted).toBe(false);
    expect(signals.has('src/c.ts')).toBe(false);

    // Cancel clears cache, aborts in-flight, and drops queued src/c.ts
    await act(async () => {
      harness.current.cancel(true);
    });

    expect(signals.get('src/a.ts')?.aborted).toBe(true);
    expect(signals.get('src/b.ts')?.aborted).toBe(true);
    expect(harness.current.contextFilesByPath).toEqual({});

    // Late resolution from aborted request must not repopulate cache or drain src/c.ts
    await act(async () => {
      pending.get('src/a.ts')!.resolve(makeContextResponse('src/a.ts'));
      await Promise.resolve();
    });
    expect(harness.current.contextFilesByPath).toEqual({});
    expect(signals.has('src/c.ts')).toBe(false);

    // Start another request and verify unmount aborts it
    await act(async () => {
      harness.current.requestOne('src/c.ts');
    });
    expect(signals.get('src/c.ts')?.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    expect(signals.get('src/c.ts')?.aborted).toBe(true);
  });

  it('enforces LRU cache eviction cap while protecting the active context file and allowing re-fetch after eviction', async () => {
    const contextFiles: ContextFileSummary[] = Array.from({ length: 6 }, (_, i) => ({
      path: `src/ctx-${i}.ts`,
      exists: true,
      isBinary: false,
      sizeBytes: 32,
    }));

    const fetcher = vi.fn(async (req: ContextFileRequest) => makeContextResponse(req.filePath));

    const harness = mountQueue({
      contextFiles,
      maxConcurrent: 3,
      maxCacheEntries: 3,
      selectedFileKey: 'context:src/ctx-0.ts',
      fetcher,
    });
    await harness.render();

    // Load 5 files sequentially with cap = 3 while ctx-0 is active
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        harness.current.request([`src/ctx-${i}.ts`]);
        await Promise.resolve();
      });
    }

    const loadedPaths = Object.entries(harness.current.contextFilesByPath)
      .filter(([, state]) => state.status === 'loaded')
      .map(([path]) => path);
    expect(loadedPaths).toHaveLength(3);
    // ctx-0 is protected as active; ctx-3 and ctx-4 are most recent; ctx-1 and ctx-2 were evicted
    expect(loadedPaths).toContain('src/ctx-0.ts');
    expect(loadedPaths).toContain('src/ctx-3.ts');
    expect(loadedPaths).toContain('src/ctx-4.ts');
    expect(harness.current.contextFilesByPath['src/ctx-1.ts']).toBeUndefined();
    expect(harness.current.contextFilesByPath['src/ctx-2.ts']).toBeUndefined();

    // Re-requesting evicted ctx-1 re-fetches transparently
    await act(async () => {
      harness.current.request(['src/ctx-1.ts']);
      await Promise.resolve();
    });
    expect(harness.current.contextFilesByPath['src/ctx-1.ts']?.status).toBe('loaded');
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it('supports manual retry after error and invokes onUnauthorized on 401', async () => {
    const contextFiles: ContextFileSummary[] = [
      { path: 'src/a.ts', exists: true, isBinary: false, sizeBytes: 10 },
      { path: 'src/b.ts', exists: true, isBinary: false, sizeBytes: 10 },
    ];
    let attempt = 0;
    const fetcher = vi.fn(async (req: ContextFileRequest) => {
      if (req.filePath === 'src/b.ts') {
        throw new ApiError(401, 'Unauthorized');
      }
      attempt += 1;
      if (attempt === 1) {
        throw new Error('Disk busy');
      }
      return makeContextResponse(req.filePath);
    });

    const onUnauthorized = vi.fn();
    const harness = mountQueue({ contextFiles, fetcher, onUnauthorized });
    await harness.render();

    await act(async () => {
      harness.current.requestOne('src/a.ts');
      await Promise.resolve();
    });
    expect(harness.current.contextFilesByPath['src/a.ts']).toEqual({
      status: 'error',
      error: 'Disk busy',
    });

    // Retry succeeds
    await act(async () => {
      harness.current.requestOne('src/a.ts');
      await Promise.resolve();
    });
    expect(harness.current.contextFilesByPath['src/a.ts']?.status).toBe('loaded');

    // 401 triggers onUnauthorized
    await act(async () => {
      harness.current.requestOne('src/b.ts');
      await Promise.resolve();
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
