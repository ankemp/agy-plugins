import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ApiError, fetchContextFile, isAbortError } from '../api/client';
import type {
  ContextFileResponse,
  ContextFileSummary,
  ReviewSnapshotDataResponse,
} from '../api/types';
import type { ContextFileLoadState } from '../components/ContextFileCard';

export const DEFAULT_MAX_CONCURRENT_CONTEXT_FILE_LOADS = 3;
export const DEFAULT_MAX_CONTEXT_FILE_CACHE_ENTRIES = 20;
export const MAX_CONTEXT_FILE_BYTES = 1024 * 1024;

const CONTEXT_KEY_PREFIX = 'context:';
const EMPTY_CONTEXT_FILES: ContextFileSummary[] = [];

function getActiveContextPath(selectedFileKey: string | null): string | null {
  if (!selectedFileKey?.startsWith(CONTEXT_KEY_PREFIX)) {
    return null;
  }
  return selectedFileKey.slice(CONTEXT_KEY_PREFIX.length);
}

function shouldInvalidateLoadedEntry(
  data: ContextFileResponse,
  summary: ContextFileSummary,
): boolean {
  return (
    !data.missing !== summary.exists ||
    data.isBinary !== summary.isBinary ||
    data.sizeBytes !== summary.sizeBytes ||
    (summary.sizeBytes <= MAX_CONTEXT_FILE_BYTES && data.truncated)
  );
}

function trimLoadedEntriesLru(
  entries: Record<string, ContextFileLoadState>,
  maxCacheEntries: number,
  protectedPaths: ReadonlySet<string>,
): boolean {
  const loadedPaths = Object.keys(entries).filter((path) => entries[path]?.status === 'loaded');
  if (loadedPaths.length <= maxCacheEntries) {
    return false;
  }

  let removed = 0;
  const toRemove = loadedPaths.length - maxCacheEntries;
  for (const path of loadedPaths) {
    if (removed >= toRemove) break;
    if (protectedPaths.has(path)) continue;
    delete entries[path];
    removed += 1;
  }
  return removed > 0;
}

export interface ContextFileRequestOptions {
  prioritize?: boolean;
  force?: boolean;
}

export interface UseContextFileQueueOptions {
  maxConcurrent?: number;
  maxCacheEntries?: number;
  mountedRef: RefObject<boolean>;
  snapshotRef: RefObject<ReviewSnapshotDataResponse | null>;
  selectedFileKeyRef: RefObject<string | null>;
  onUnauthorized: () => void;
  fetcher?: typeof fetchContextFile;
}

export interface ContextFileQueueResult {
  contextFilesByPath: Record<string, ContextFileLoadState>;
  request: (filePaths: string[], opts?: ContextFileRequestOptions) => void;
  requestOne: (filePath: string, opts?: ContextFileRequestOptions) => void;
  cancel: (clearCache: boolean) => void;
  prune: (snapshot: ReviewSnapshotDataResponse) => void;
}

interface QueuedContextItem {
  path: string;
  repoRoot: string;
  branch: string;
  epoch: number;
}

export function useContextFileQueue(options: UseContextFileQueueOptions): ContextFileQueueResult {
  const { mountedRef, snapshotRef, selectedFileKeyRef } = options;

  const [contextFilesByPath, setContextFilesByPath] = useState<
    Record<string, ContextFileLoadState>
  >({});

  const stateRef = useRef<Record<string, ContextFileLoadState>>({});
  const queueRef = useRef<QueuedContextItem[]>([]);
  const queuedPathsRef = useRef<Set<string>>(new Set());
  const inFlightControllersRef = useRef<Map<string, AbortController>>(new Map());
  const epochRef = useRef<number>(0);

  const configRef = useRef(options);
  configRef.current = options;

  const commitState = useCallback((next: Record<string, ContextFileLoadState>) => {
    stateRef.current = next;
    setContextFilesByPath(next);
  }, []);

  useEffect(() => {
    return () => {
      epochRef.current += 1;
      queueRef.current = [];
      queuedPathsRef.current.clear();
      for (const controller of inFlightControllersRef.current.values()) {
        controller.abort();
      }
      inFlightControllersRef.current.clear();
    };
  }, []);

  const drainQueue = useCallback(() => {
    const maxConcurrent =
      configRef.current.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_CONTEXT_FILE_LOADS;

    while (inFlightControllersRef.current.size < maxConcurrent && queueRef.current.length > 0) {
      const activePath = getActiveContextPath(selectedFileKeyRef.current);
      let nextIdx = 0;
      if (activePath) {
        const prioritizedIdx = queueRef.current.findIndex((item) => item.path === activePath);
        if (prioritizedIdx >= 0) {
          nextIdx = prioritizedIdx;
        }
      }

      const [item] = queueRef.current.splice(nextIdx, 1);
      if (!item) continue;
      queuedPathsRef.current.delete(item.path);

      if (item.epoch !== epochRef.current) {
        continue;
      }

      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) {
        inFlightControllersRef.current.set(item.path, controller);
      }

      const doFetch = configRef.current.fetcher ?? fetchContextFile;
      void doFetch(
        {
          repoRoot: item.repoRoot,
          branch: item.branch,
          filePath: item.path,
        },
        controller ? { signal: controller.signal } : undefined,
      )
        .then((data) => {
          if (!mountedRef.current || item.epoch !== epochRef.current) return;

          const currentContextFiles = snapshotRef.current?.contextFiles ?? EMPTY_CONTEXT_FILES;
          const summary = currentContextFiles.find((cf) => cf.path === item.path);
          if (!summary) {
            if (stateRef.current[item.path]) {
              const next = { ...stateRef.current };
              delete next[item.path];
              commitState(next);
            }
            return;
          }

          const maxCacheEntries =
            configRef.current.maxCacheEntries ?? DEFAULT_MAX_CONTEXT_FILE_CACHE_ENTRIES;
          const next = { ...stateRef.current };
          // Re-insert at the end so object key order reflects LRU recency.
          delete next[item.path];
          next[item.path] = { status: 'loaded', data };

          const protectedPaths = new Set<string>([item.path]);
          const currentActivePath = getActiveContextPath(selectedFileKeyRef.current);
          if (currentActivePath) {
            protectedPaths.add(currentActivePath);
          }
          trimLoadedEntriesLru(next, maxCacheEntries, protectedPaths);
          commitState(next);
        })
        .catch((err) => {
          if (isAbortError(err)) return;
          if (!mountedRef.current || item.epoch !== epochRef.current) return;
          if (err instanceof ApiError && err.status === 401) {
            configRef.current.onUnauthorized();
            return;
          }
          const next: Record<string, ContextFileLoadState> = {
            ...stateRef.current,
            [item.path]: {
              status: 'error',
              error: err instanceof Error ? err.message : `Failed to load ${item.path}.`,
            },
          };
          commitState(next);
        })
        .finally(() => {
          if (controller && inFlightControllersRef.current.get(item.path) === controller) {
            inFlightControllersRef.current.delete(item.path);
          }
          if (mountedRef.current) {
            drainQueue();
          }
        });
    }
  }, [commitState, mountedRef, selectedFileKeyRef, snapshotRef]);

  const request = useCallback(
    (filePaths: string[], opts?: ContextFileRequestOptions) => {
      const repo = snapshotRef.current?.activeRepo;
      if (!repo || filePaths.length === 0) return;

      const epoch = epochRef.current;
      const activePath = getActiveContextPath(selectedFileKeyRef.current);
      const prioritize = Boolean(opts?.prioritize);
      const force = Boolean(opts?.force);

      let stateMutated = false;
      let nextState: Record<string, ContextFileLoadState> | null = null;
      const seen = new Set<string>();

      for (const filePath of filePaths) {
        if (!filePath || seen.has(filePath)) continue;
        seen.add(filePath);

        if (inFlightControllersRef.current.has(filePath)) {
          continue;
        }

        const existing = (nextState ?? stateRef.current)[filePath];
        const isPrioritized = prioritize || filePath === activePath;

        if (queuedPathsRef.current.has(filePath)) {
          if (isPrioritized) {
            const idx = queueRef.current.findIndex((q) => q.path === filePath);
            if (idx > 0) {
              const [picked] = queueRef.current.splice(idx, 1);
              queueRef.current.unshift(picked);
            }
          }
          continue;
        }

        if (!force && existing?.status === 'loaded') {
          // Touch LRU order when an already-loaded file is prioritized/re-selected.
          if (isPrioritized) {
            const current = nextState ?? stateRef.current;
            const keys = Object.keys(current);
            if (keys[keys.length - 1] !== filePath) {
              nextState = nextState ?? { ...stateRef.current };
              delete nextState[filePath];
              nextState[filePath] = existing;
              stateMutated = true;
            }
          }
          continue;
        }

        const item: QueuedContextItem = {
          path: filePath,
          repoRoot: repo.repoRoot,
          branch: repo.branch,
          epoch,
        };
        if (isPrioritized) {
          queueRef.current.unshift(item);
        } else {
          queueRef.current.push(item);
        }
        queuedPathsRef.current.add(filePath);

        nextState = nextState ?? { ...stateRef.current };
        nextState[filePath] = { status: 'loading' };
        stateMutated = true;
      }

      if (stateMutated && nextState) {
        commitState(nextState);
      }

      drainQueue();
    },
    [commitState, drainQueue, selectedFileKeyRef, snapshotRef],
  );

  const requestOne = useCallback(
    (filePath: string, opts?: ContextFileRequestOptions) => {
      if (!filePath) return;
      request([filePath], {
        prioritize: opts?.prioritize ?? true,
        force: opts?.force,
      });
    },
    [request],
  );

  const cancel = useCallback(
    (clearCache: boolean) => {
      epochRef.current += 1;
      queueRef.current = [];
      queuedPathsRef.current.clear();
      for (const controller of inFlightControllersRef.current.values()) {
        controller.abort();
      }
      inFlightControllersRef.current.clear();

      if (clearCache) {
        if (Object.keys(stateRef.current).length > 0) {
          commitState({});
        }
        return;
      }

      const prev = stateRef.current;
      let changed = false;
      let next: Record<string, ContextFileLoadState> | null = null;
      for (const [path, entry] of Object.entries(prev)) {
        if (entry.status === 'loading') {
          if (!next) next = { ...prev };
          delete next[path];
          changed = true;
        }
      }
      if (changed && next) {
        commitState(next);
      }
    },
    [commitState],
  );

  const prune = useCallback(
    (snapshot: ReviewSnapshotDataResponse) => {
      const summaryByPath = new Map(
        (snapshot.contextFiles ?? EMPTY_CONTEXT_FILES).map((cf) => [cf.path, cf]),
      );

      const prev = stateRef.current;
      let changed = false;
      let next: Record<string, ContextFileLoadState> | null = null;

      for (const [path, entry] of Object.entries(prev)) {
        const summary = summaryByPath.get(path);
        let shouldDrop = !summary;
        if (!shouldDrop && summary && entry.status === 'loaded' && entry.data) {
          shouldDrop = shouldInvalidateLoadedEntry(entry.data, summary);
        }
        if (shouldDrop) {
          if (!next) next = { ...prev };
          delete next[path];
          changed = true;

          if (queuedPathsRef.current.delete(path)) {
            queueRef.current = queueRef.current.filter((item) => item.path !== path);
          }
          const controller = inFlightControllersRef.current.get(path);
          if (controller) {
            inFlightControllersRef.current.delete(path);
            controller.abort();
          }
        }
      }

      const maxCacheEntries =
        configRef.current.maxCacheEntries ?? DEFAULT_MAX_CONTEXT_FILE_CACHE_ENTRIES;
      const protectedPaths = new Set<string>();
      const activePath = getActiveContextPath(selectedFileKeyRef.current);
      if (activePath) {
        protectedPaths.add(activePath);
      }

      const candidate = next ?? { ...prev };
      if (trimLoadedEntriesLru(candidate, maxCacheEntries, protectedPaths)) {
        next = candidate;
        changed = true;
      }

      if (changed && next) {
        commitState(next);
      }
    },
    [commitState, selectedFileKeyRef],
  );

  return {
    contextFilesByPath,
    request,
    requestOne,
    cancel,
    prune,
  };
}
