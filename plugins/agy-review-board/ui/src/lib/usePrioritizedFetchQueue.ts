import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ApiError, isAbortError } from '../api/client';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type DiffFileSummary,
  type PatchKeyScope,
  type ReviewSnapshotDataResponse,
} from '../api/types';

interface SnapshotKeyIndex {
  activePatchKeys: ReadonlySet<string>;
  selectionToPatchKey: ReadonlyMap<string, string>;
}

const snapshotKeyIndexCache = new WeakMap<ReviewSnapshotDataResponse, SnapshotKeyIndex>();

function getSnapshotKeyIndex(snapshot: ReviewSnapshotDataResponse): SnapshotKeyIndex {
  const cached = snapshotKeyIndexCache.get(snapshot);
  if (cached) return cached;

  const activePatchKeys = new Set<string>();
  const selectionToPatchKey = new Map<string, string>();
  const baseSha = snapshot.baseRefInfo.baseSha;

  for (const file of snapshot.files) {
    const patchKey = getFilePatchKey(baseSha, file);
    activePatchKeys.add(patchKey);
    const selectionKey = getFileSelectionKey(file);
    if (!selectionToPatchKey.has(selectionKey)) {
      selectionToPatchKey.set(selectionKey, patchKey);
    }
  }

  for (const wt of snapshot.worktrees) {
    for (const file of wt.files) {
      const worktreePath = file.worktreePath ?? wt.worktreePath;
      const keyTarget =
        worktreePath === file.worktreePath
          ? file
          : {
              path: file.path,
              contentHash: file.contentHash,
              worktreePath,
            };
      const patchKey = getFilePatchKey(baseSha, keyTarget);
      activePatchKeys.add(patchKey);
      const selectionKey = getFileSelectionKey(keyTarget);
      if (!selectionToPatchKey.has(selectionKey)) {
        selectionToPatchKey.set(selectionKey, patchKey);
      }
    }
  }

  const index: SnapshotKeyIndex = { activePatchKeys, selectionToPatchKey };
  snapshotKeyIndexCache.set(snapshot, index);
  return index;
}

function buildKeyIndexForFiles(
  files: readonly DiffFileSummary[],
  baseSha: string | null,
  scope?: PatchKeyScope,
): SnapshotKeyIndex {
  const activePatchKeys = new Set<string>();
  const selectionToPatchKey = new Map<string, string>();
  for (const file of files) {
    const patchKey = getFilePatchKey(baseSha, file, scope);
    activePatchKeys.add(patchKey);
    const selectionKey = getFileSelectionKey(file);
    if (!selectionToPatchKey.has(selectionKey)) {
      selectionToPatchKey.set(selectionKey, patchKey);
    }
  }
  return { activePatchKeys, selectionToPatchKey };
}

function getScopedSnapshotKeyIndex(
  snapshot: ReviewSnapshotDataResponse,
  scope?: PatchKeyScope,
): SnapshotKeyIndex {
  if (!scope) return getSnapshotKeyIndex(snapshot);
  const activePatchKeys = new Set<string>();
  const selectionToPatchKey = new Map<string, string>();
  const baseSha = snapshot.baseRefInfo.baseSha;
  for (const file of snapshot.files) {
    const patchKey = getFilePatchKey(baseSha, file, scope);
    activePatchKeys.add(patchKey);
    const selectionKey = getFileSelectionKey(file);
    if (!selectionToPatchKey.has(selectionKey)) {
      selectionToPatchKey.set(selectionKey, patchKey);
    }
  }
  for (const wt of snapshot.worktrees) {
    for (const file of wt.files) {
      const worktreePath = file.worktreePath ?? wt.worktreePath;
      const keyTarget =
        worktreePath === file.worktreePath
          ? file
          : { path: file.path, contentHash: file.contentHash, worktreePath };
      const patchKey = getFilePatchKey(baseSha, keyTarget, scope);
      activePatchKeys.add(patchKey);
      const selectionKey = getFileSelectionKey(keyTarget);
      if (!selectionToPatchKey.has(selectionKey)) {
        selectionToPatchKey.set(selectionKey, patchKey);
      }
    }
  }
  return { activePatchKeys, selectionToPatchKey };
}

function resolveActiveKeyIndex(
  snapshot: ReviewSnapshotDataResponse | null,
  activeFiles: DiffFileSummary[] | null | undefined,
  scope?: PatchKeyScope,
): SnapshotKeyIndex | null {
  if (activeFiles !== null && activeFiles !== undefined) {
    return buildKeyIndexForFiles(activeFiles, snapshot?.baseRefInfo.baseSha ?? null, scope);
  }
  if (!snapshot) return null;
  return getScopedSnapshotKeyIndex(snapshot, scope);
}

export function getSelectedPatchKey(
  snapshot: ReviewSnapshotDataResponse | null,
  selectedFileKey: string | null,
): string | null {
  if (!snapshot || !selectedFileKey) return null;
  return getSnapshotKeyIndex(snapshot).selectionToPatchKey.get(selectedFileKey) ?? null;
}

export function isPatchKeyActiveInSnapshot(
  snapshot: ReviewSnapshotDataResponse | null,
  patchKey: string,
): boolean {
  if (!snapshot) return false;
  return getSnapshotKeyIndex(snapshot).activePatchKeys.has(patchKey);
}

function trimCacheLru<T>(
  entries: Record<string, T | undefined>,
  maxEntries: number,
  protectedKeys: ReadonlySet<string>,
  onEvict?: (value: T | undefined) => void,
): void {
  const keys = Object.keys(entries);
  if (keys.length <= maxEntries) return;
  let removed = 0;
  const toRemove = keys.length - maxEntries;
  for (const key of keys) {
    if (removed >= toRemove) break;
    if (protectedKeys.has(key)) continue;
    onEvict?.(entries[key]);
    delete entries[key];
    removed += 1;
  }
}

export function pruneCacheByKey<T>(
  prev: Record<string, T | undefined>,
  res: ReviewSnapshotDataResponse,
  selectedFileKey: string | null,
  maxEntries: number,
  onEvict?: (value: T | undefined) => void,
  keyIndex?: SnapshotKeyIndex,
): Record<string, T | undefined> {
  const prevKeys = Object.keys(prev);
  if (prevKeys.length === 0) return prev;

  const { activePatchKeys, selectionToPatchKey } = keyIndex ?? getSnapshotKeyIndex(res);
  const selectedPatchKey = selectedFileKey
    ? (selectionToPatchKey.get(selectedFileKey) ?? null)
    : null;

  const keptKeys = prevKeys.filter((k) => activePatchKeys.has(k));
  const finalKeys =
    keptKeys.length <= maxEntries
      ? keptKeys
      : (() => {
          const toKeep = new Set<string>();
          if (selectedPatchKey && keptKeys.includes(selectedPatchKey)) {
            toKeep.add(selectedPatchKey);
          }
          for (let i = keptKeys.length - 1; i >= 0; i -= 1) {
            if (toKeep.size >= maxEntries) break;
            toKeep.add(keptKeys[i]);
          }
          return keptKeys.filter((k) => toKeep.has(k));
        })();

  if (finalKeys.length === prevKeys.length) {
    return prev;
  }

  const finalSet = new Set(finalKeys);
  if (onEvict) {
    for (const key of prevKeys) {
      if (!finalSet.has(key)) {
        onEvict(prev[key]);
      }
    }
  }

  const next: Record<string, T | undefined> = {};
  for (const key of finalKeys) {
    next[key] = prev[key];
  }
  return next;
}

export interface QueuedFetchItem {
  patchKey: string;
  selectionKey: string;
  file: DiffFileSummary;
}

export interface FetchBatchParams {
  items: QueuedFetchItem[];
  repoRoot: string;
  baseSha: string | null;
  signal?: AbortSignal;
}

export interface QueueRequestOptions {
  prioritizeSelected?: boolean;
  twoStage?: boolean;
  force?: boolean;
}

export interface UsePrioritizedFetchQueueOptions<T> {
  maxConcurrent: number;
  maxCacheEntries: number;
  batchSize: number;
  initialFastBatch?: number;
  isEligible: (file: DiffFileSummary) => boolean;
  fetchBatch: (params: FetchBatchParams) => Promise<Record<string, T | undefined>>;
  onEvict?: (value: T | undefined) => void;
  formatError: (items: QueuedFetchItem[], error: unknown) => string;
  onError: (message: string) => void;
  onUnauthorized: () => void;
  diffEpochRef: RefObject<number>;
  mountedRef: RefObject<boolean>;
  snapshotRef: RefObject<ReviewSnapshotDataResponse | null>;
  selectedFileKeyRef: RefObject<string | null>;
  patchKeyScopeRef?: RefObject<PatchKeyScope | undefined>;
  activeFilesRef?: RefObject<DiffFileSummary[] | null>;
}

export interface PrioritizedFetchQueueResult<T> {
  cacheByKey: Record<string, T | undefined>;
  loadingKeys: Set<string>;
  request: (files: DiffFileSummary[], opts?: QueueRequestOptions) => void;
  requestOne: (file: DiffFileSummary, opts?: { force?: boolean }) => void;
  cancel: (clearCache: boolean, opts?: { bumpEpoch?: boolean }) => void;
  prune: (snapshot: ReviewSnapshotDataResponse) => void;
}

interface QueuedBatch {
  id: number;
  items: QueuedFetchItem[];
  repoRoot: string;
  baseSha: string | null;
  epoch: number;
}

export function usePrioritizedFetchQueue<T>(
  options: UsePrioritizedFetchQueueOptions<T>,
): PrioritizedFetchQueueResult<T> {
  const {
    diffEpochRef,
    mountedRef,
    snapshotRef,
    selectedFileKeyRef,
    patchKeyScopeRef,
    activeFilesRef,
  } = options;

  const [cacheByKey, setCacheByKey] = useState<Record<string, T | undefined>>({});
  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(() => new Set());

  const cacheByKeyRef = useRef<Record<string, T | undefined>>({});
  const loadingKeysRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<QueuedBatch[]>([]);
  const activeCountRef = useRef<number>(0);
  const abortControllersRef = useRef<Map<number, AbortController>>(new Map());
  const seqRef = useRef<number>(0);

  const configRef = useRef(options);
  configRef.current = options;

  const commitCache = useCallback((next: Record<string, T | undefined>) => {
    cacheByKeyRef.current = next;
    setCacheByKey(next);
  }, []);

  useEffect(() => {
    return () => {
      for (const controller of abortControllersRef.current.values()) {
        controller.abort();
      }
      abortControllersRef.current.clear();
      queueRef.current = [];
      const onEvict = configRef.current.onEvict;
      if (onEvict) {
        for (const key of Object.keys(cacheByKeyRef.current)) {
          onEvict(cacheByKeyRef.current[key]);
        }
      }
      cacheByKeyRef.current = {};
    };
  }, []);

  const drainQueue = useCallback(() => {
    while (
      activeCountRef.current < configRef.current.maxConcurrent &&
      queueRef.current.length > 0
    ) {
      const activeSelectedKey = selectedFileKeyRef.current;
      let nextIdx = 0;
      if (activeSelectedKey) {
        const prioritized = queueRef.current.findIndex((batch) =>
          batch.items.some((item) => item.selectionKey === activeSelectedKey),
        );
        if (prioritized >= 0) {
          nextIdx = prioritized;
        }
      }
      const [batch] = queueRef.current.splice(nextIdx, 1);
      if (!batch || batch.epoch !== diffEpochRef.current) {
        if (batch) {
          for (const item of batch.items) {
            loadingKeysRef.current.delete(item.patchKey);
          }
        }
        continue;
      }

      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) {
        abortControllersRef.current.set(batch.id, controller);
      }

      activeCountRef.current += 1;

      configRef.current
        .fetchBatch({
          items: batch.items,
          repoRoot: batch.repoRoot,
          baseSha: batch.baseSha,
          signal: controller?.signal,
        })
        .then((results) => {
          const { maxCacheEntries, onEvict } = configRef.current;
          if (!mountedRef.current || batch.epoch !== diffEpochRef.current) {
            if (onEvict) {
              for (const key of Object.keys(results)) {
                onEvict(results[key]);
              }
            }
            return;
          }

          const activeResults: Record<string, T | undefined> = {};
          const currentSnap = snapshotRef.current;
          const activeIndex = resolveActiveKeyIndex(
            currentSnap,
            activeFilesRef?.current,
            patchKeyScopeRef?.current,
          );
          for (const key of Object.keys(results)) {
            if (activeIndex?.activePatchKeys.has(key)) {
              activeResults[key] = results[key];
            } else {
              onEvict?.(results[key]);
            }
          }

          const keysReturned = Object.keys(activeResults);
          if (keysReturned.length > 0) {
            const next: Record<string, T | undefined> = {
              ...cacheByKeyRef.current,
            };
            for (const key of keysReturned) {
              if (next[key] !== undefined) {
                onEvict?.(next[key]);
                delete next[key];
              }
              next[key] = activeResults[key];
            }
            const protectedKeys = new Set<string>(keysReturned);
            const selectedKey = selectedFileKeyRef.current;
            const selectedPatchKey = selectedKey
              ? (activeIndex?.selectionToPatchKey.get(selectedKey) ?? null)
              : null;
            if (selectedPatchKey) protectedKeys.add(selectedPatchKey);
            trimCacheLru(next, maxCacheEntries, protectedKeys, onEvict);
            commitCache(next);
          }

          for (const item of batch.items) {
            loadingKeysRef.current.delete(item.patchKey);
          }
          setLoadingKeys((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const item of batch.items) {
              if (next.delete(item.patchKey)) changed = true;
            }
            return changed ? next : prev;
          });
        })
        .catch((err) => {
          if (isAbortError(err)) return;
          if (!mountedRef.current || batch.epoch !== diffEpochRef.current) {
            return;
          }
          for (const item of batch.items) {
            loadingKeysRef.current.delete(item.patchKey);
          }
          setLoadingKeys((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const item of batch.items) {
              if (next.delete(item.patchKey)) changed = true;
            }
            return changed ? next : prev;
          });
          if (err instanceof ApiError && err.status === 401) {
            configRef.current.onUnauthorized();
            return;
          }
          configRef.current.onError(configRef.current.formatError(batch.items, err));
        })
        .finally(() => {
          activeCountRef.current -= 1;
          if (controller && abortControllersRef.current.get(batch.id) === controller) {
            abortControllersRef.current.delete(batch.id);
          }
          if (batch.epoch === diffEpochRef.current) {
            for (const item of batch.items) {
              loadingKeysRef.current.delete(item.patchKey);
            }
          }
          if (mountedRef.current) {
            drainQueue();
          }
        });
    }
  }, [
    activeFilesRef,
    commitCache,
    diffEpochRef,
    mountedRef,
    patchKeyScopeRef,
    selectedFileKeyRef,
    snapshotRef,
  ]);

  const request = useCallback(
    (files: DiffFileSummary[], opts?: QueueRequestOptions) => {
      const currentSnapshot = snapshotRef.current;
      const repo = currentSnapshot?.activeRepo;
      if (!repo || files.length === 0) return;

      const { isEligible, batchSize, initialFastBatch } = configRef.current;
      const currentBaseSha = currentSnapshot.baseRefInfo.baseSha;
      const currentScope = patchKeyScopeRef?.current;
      const seen = new Set<string>();
      const pendingItems: QueuedFetchItem[] = [];

      for (const file of files) {
        if (!isEligible(file)) continue;
        const patchKey = getFilePatchKey(currentBaseSha, file, currentScope);
        if (
          seen.has(patchKey) ||
          (!opts?.force && cacheByKeyRef.current[patchKey]) ||
          loadingKeysRef.current.has(patchKey)
        ) {
          continue;
        }
        seen.add(patchKey);
        pendingItems.push({
          patchKey,
          selectionKey: getFileSelectionKey(file),
          file,
        });
      }

      if (pendingItems.length === 0) return;

      if (opts?.prioritizeSelected && selectedFileKeyRef.current) {
        const activeKey = selectedFileKeyRef.current;
        const idx = pendingItems.findIndex((i) => i.selectionKey === activeKey);
        if (idx > 0) {
          const [picked] = pendingItems.splice(idx, 1);
          pendingItems.unshift(picked);
        }
      }

      for (const item of pendingItems) {
        loadingKeysRef.current.add(item.patchKey);
      }
      setLoadingKeys((prev) => {
        const next = new Set(prev);
        let changed = false;
        for (const item of pendingItems) {
          if (!next.has(item.patchKey)) {
            next.add(item.patchKey);
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const chunks: QueuedFetchItem[][] = [];
      if (opts?.twoStage && initialFastBatch && pendingItems.length > initialFastBatch) {
        chunks.push(pendingItems.slice(0, initialFastBatch));
        for (let i = initialFastBatch; i < pendingItems.length; i += batchSize) {
          chunks.push(pendingItems.slice(i, i + batchSize));
        }
      } else {
        for (let i = 0; i < pendingItems.length; i += batchSize) {
          chunks.push(pendingItems.slice(i, i + batchSize));
        }
      }

      const epoch = diffEpochRef.current;
      for (const items of chunks) {
        seqRef.current += 1;
        const batch: QueuedBatch = {
          id: seqRef.current,
          items,
          repoRoot: repo.repoRoot,
          baseSha: currentBaseSha,
          epoch,
        };
        if (
          selectedFileKeyRef.current &&
          items.some((item) => item.selectionKey === selectedFileKeyRef.current)
        ) {
          queueRef.current.unshift(batch);
        } else {
          queueRef.current.push(batch);
        }
      }

      drainQueue();
    },
    [diffEpochRef, drainQueue, patchKeyScopeRef, selectedFileKeyRef, snapshotRef],
  );

  const requestOne = useCallback(
    (file: DiffFileSummary, opts?: { force?: boolean }) => {
      request([file], { force: opts?.force, prioritizeSelected: true });
    },
    [request],
  );

  const cancel = useCallback(
    (clearCache: boolean, opts?: { bumpEpoch?: boolean }) => {
      if (opts?.bumpEpoch !== false) {
        diffEpochRef.current += 1;
      }
      queueRef.current = [];
      for (const controller of abortControllersRef.current.values()) {
        controller.abort();
      }
      abortControllersRef.current.clear();
      loadingKeysRef.current.clear();
      setLoadingKeys((prev) => (prev.size === 0 ? prev : new Set()));

      if (clearCache) {
        const onEvict = configRef.current.onEvict;
        if (onEvict) {
          for (const key of Object.keys(cacheByKeyRef.current)) {
            onEvict(cacheByKeyRef.current[key]);
          }
        }
        commitCache({});
      }
    },
    [commitCache, diffEpochRef],
  );

  const prune = useCallback(
    (snapshot: ReviewSnapshotDataResponse) => {
      const { maxCacheEntries, onEvict } = configRef.current;
      const keyIndex =
        resolveActiveKeyIndex(snapshot, activeFilesRef?.current, patchKeyScopeRef?.current) ??
        undefined;
      const pruned = pruneCacheByKey(
        cacheByKeyRef.current,
        snapshot,
        selectedFileKeyRef.current,
        maxCacheEntries,
        onEvict,
        keyIndex,
      );
      if (pruned !== cacheByKeyRef.current) {
        commitCache(pruned);
      }
    },
    [activeFilesRef, commitCache, patchKeyScopeRef, selectedFileKeyRef],
  );

  return {
    cacheByKey,
    loadingKeys,
    request,
    requestOne,
    cancel,
    prune,
  };
}
