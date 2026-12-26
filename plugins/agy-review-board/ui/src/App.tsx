import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiError,
  addComment,
  deleteComment,
  fetchFileDiffs,
  fetchFileImageDiff,
  fetchPlanArtifact,
  fetchSnapshot,
  initAuthFromUrl,
  isAbortError,
  openReviewStream,
  revokeImageDiffUrls,
  sendReviewRound,
  setBaseRef,
  setFileViewed,
  updateComment,
  updateReviewRound,
} from './api/client';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type DiffFileSummary,
  type DiffTheme,
  type DiffViewStyle,
  type FileDiffBatchItem,
  type FileDiffResponse,
  type FileImageDiffState,
  type PivotMode,
  type PlanArtifactName,
  type ReviewSnapshotDataResponse,
  type RoundMode,
  type RoundPoint,
  type ScopeSelection,
  type SendReviewRoundResponse,
} from './api/types';
import {
  DiffWorkspace,
  type AddCommentInput,
} from './components/DiffWorkspace';
import { ScopeSidebar } from './components/ScopeSidebar';
import { TopBar } from './components/TopBar';
import {
  MAX_EAGER_FILES,
  shouldAutoCollapse,
  shouldUseLazyLoading,
} from './lib/autoCollapse';
import {
  isPreviewableImagePath,
  isPreviewableRasterFile,
} from './lib/imageFiles';
import { DiffWorkerProvider } from './lib/pierreConfig';
import { resolveScopedView } from './lib/scope';

function createLazyPlanDrawer() {
  return lazy(() =>
    import('./components/PlanDrawer').then((m) => ({ default: m.PlanDrawer })),
  );
}

function createLazySendReviewModal() {
  return lazy(() =>
    import('./components/SendReviewModal').then((m) => ({
      default: m.SendReviewModal,
    })),
  );
}

function createLazyReclassifyRoundModal() {
  return lazy(() =>
    import('./components/ReclassifyRoundModal').then((m) => ({
      default: m.ReclassifyRoundModal,
    })),
  );
}

interface LazyOverlayErrorBoundaryProps {
  onError: (error: unknown) => void;
  children: ReactNode;
}

class LazyOverlayErrorBoundary extends Component<
  LazyOverlayErrorBoundaryProps,
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: unknown): void {
    this.props.onError(error);
  }

  render(): ReactNode {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

const STREAM_RECONNECT_BASE_MS = 1000;
const STREAM_RECONNECT_MAX_MS = 15000;
const STALE_THRESHOLD_MS = 10000;
const MAX_CONCURRENT_DIFF_BATCHES = 2;
const INITIAL_FAST_BATCH = 5;
const MAX_BATCH_FILES = 10;
const MAX_PATCH_CACHE_ENTRIES = 50;
const MAX_IMAGE_CACHE_ENTRIES = 25;
const MAX_CONCURRENT_IMAGE_LOADS = 4;

function getAllSnapshotFiles(
  res: ReviewSnapshotDataResponse,
): DiffFileSummary[] {
  return [
    ...res.files,
    ...res.worktrees.flatMap((wt) =>
      wt.files.map((f) => ({
        ...f,
        worktreePath: f.worktreePath ?? wt.worktreePath,
      })),
    ),
  ];
}

function getSelectedPatchKey(
  snapshot: ReviewSnapshotDataResponse | null,
  selectedFileKey: string | null,
): string | null {
  if (!snapshot || !selectedFileKey) return null;
  for (const file of getAllSnapshotFiles(snapshot)) {
    if (getFileSelectionKey(file) === selectedFileKey) {
      return getFilePatchKey(snapshot.baseRefInfo.baseSha, file);
    }
  }
  return null;
}

function isPatchKeyActiveInSnapshot(
  snapshot: ReviewSnapshotDataResponse | null,
  patchKey: string,
): boolean {
  if (!snapshot) return false;
  const currentBaseSha = snapshot.baseRefInfo.baseSha;
  for (const file of getAllSnapshotFiles(snapshot)) {
    if (getFilePatchKey(currentBaseSha, file) === patchKey) {
      return true;
    }
  }
  return false;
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

function pruneCacheByKey<T>(
  prev: Record<string, T | undefined>,
  res: ReviewSnapshotDataResponse,
  selectedFileKey: string | null,
  maxEntries: number,
  onEvict?: (value: T | undefined) => void,
): Record<string, T | undefined> {
  const prevKeys = Object.keys(prev);
  if (prevKeys.length === 0) return prev;

  const currentBaseSha = res.baseRefInfo.baseSha;
  const allFiles = getAllSnapshotFiles(res);
  const activeKeys = new Set<string>();
  let selectedPatchKey: string | null = null;

  for (const file of allFiles) {
    const patchKey = getFilePatchKey(currentBaseSha, file);
    activeKeys.add(patchKey);
    if (selectedFileKey && getFileSelectionKey(file) === selectedFileKey) {
      selectedPatchKey = patchKey;
    }
  }

  const keptKeys = prevKeys.filter((k) => activeKeys.has(k));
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

function prunePatchesByKey(
  prev: Record<string, FileDiffResponse | undefined>,
  res: ReviewSnapshotDataResponse,
  selectedFileKey: string | null,
): Record<string, FileDiffResponse | undefined> {
  return pruneCacheByKey(prev, res, selectedFileKey, MAX_PATCH_CACHE_ENTRIES);
}

function pruneImagesByKey(
  prev: Record<string, FileImageDiffState | undefined>,
  res: ReviewSnapshotDataResponse,
  selectedFileKey: string | null,
): Record<string, FileImageDiffState | undefined> {
  return pruneCacheByKey(
    prev,
    res,
    selectedFileKey,
    MAX_IMAGE_CACHE_ENTRIES,
    revokeImageDiffUrls,
  );
}

interface QueuedDiffBatch {
  id: number;
  items: Array<{
    patchKey: string;
    selectionKey: string;
    file: DiffFileSummary;
  }>;
  repoRoot: string;
  baseSha: string | null;
  epoch: number;
}

interface QueuedImageLoad {
  id: number;
  patchKey: string;
  selectionKey: string;
  file: DiffFileSummary;
  repoRoot: string;
  baseSha: string | null;
  epoch: number;
}

function detectInitialTheme(): DiffTheme {
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark';
  }
  return 'light';
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="combobox"], [role="listbox"], [data-combobox-open="true"]',
    ),
  );
}

function pickDefaultArtifact(
  flags: ReviewSnapshotDataResponse['artifacts'],
): PlanArtifactName {
  if (flags.implementationPlan) return 'implementation_plan.md';
  if (flags.designSpec) return 'design_spec.md';
  if (flags.walkthrough) return 'walkthrough.md';
  return 'implementation_plan.md';
}

function isArtifactAvailable(
  flags: ReviewSnapshotDataResponse['artifacts'],
  name: PlanArtifactName,
): boolean {
  if (name === 'implementation_plan.md') return flags.implementationPlan;
  if (name === 'design_spec.md') return flags.designSpec;
  return flags.walkthrough;
}

function areFileSummariesArrayEqual(
  prev: DiffFileSummary[],
  next: DiffFileSummary[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (
      a.path !== b.path ||
      a.oldPath !== b.oldPath ||
      a.status !== b.status ||
      a.additions !== b.additions ||
      a.deletions !== b.deletions ||
      a.isBinary !== b.isBinary ||
      a.contentHash !== b.contentHash ||
      a.hasUncommitted !== b.hasUncommitted ||
      a.worktreePath !== b.worktreePath ||
      a.workerName !== b.workerName
    ) {
      return false;
    }
  }
  return true;
}

export function App() {
  const [initialAuth] = useState(() => initAuthFromUrl());
  const conversationId = initialAuth.conversationId;

  const [selectedRepoRoot, setSelectedRepoRoot] = useState<string | null>(
    initialAuth.repoRoot,
  );
  // Only changes on explicit user repo switch so auto-hydrating selectedRepoRoot
  // from the first snapshot does not tear down and reopen the SSE stream.
  const [streamRepoRoot, setStreamRepoRoot] = useState<string | null>(
    initialAuth.repoRoot,
  );
  const [PlanDrawerComp, setPlanDrawerComp] = useState(createLazyPlanDrawer);
  const [SendReviewModalComp, setSendReviewModalComp] = useState(
    createLazySendReviewModal,
  );
  const [ReclassifyRoundModalComp, setReclassifyRoundModalComp] = useState(
    createLazyReclassifyRoundModal,
  );
  const [authError, setAuthError] = useState<string | null>(null);

  const [theme, setTheme] = useState<DiffTheme>(detectInitialTheme);
  const [viewStyle, setViewStyle] = useState<DiffViewStyle>('split');
  const [pivot, setPivot] = useState<PivotMode>('all');
  const [selectedScope, setSelectedScope] = useState<ScopeSelection>({ kind: 'all' });
  const [compareRoundId, setCompareRoundId] = useState<string | null>(null);
  const [compareRoundPoint, setCompareRoundPoint] = useState<RoundPoint>('post');

  const [snapshot, setSnapshot] = useState<ReviewSnapshotDataResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [liveStatus, setLiveStatus] = useState<
    'live' | 'syncing' | 'stale' | 'error'
  >('syncing');
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [selectedFileKey, setSelectedFileKey] = useState<string | null>(null);
  const [patchesByKey, setPatchesByKey] = useState<
    Record<string, FileDiffResponse | undefined>
  >({});
  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(() => new Set());
  const [imagesByKey, setImagesByKey] = useState<
    Record<string, FileImageDiffState | undefined>
  >({});
  const [imageLoadingKeys, setImageLoadingKeys] = useState<Set<string>>(
    () => new Set(),
  );

  const [planOpen, setPlanOpen] = useState(false);
  const [activeArtifact, setActiveArtifact] = useState<PlanArtifactName>(
    'implementation_plan.md',
  );
  const [planContentByName, setPlanContentByName] = useState<
    Partial<Record<PlanArtifactName, { content: string; mtimeMs: number }>>
  >({});
  const [planErrorByName, setPlanErrorByName] = useState<
    Partial<Record<PlanArtifactName, string>>
  >({});
  const [planLoading, setPlanLoading] = useState(false);
  const [planTargetAnchor, setPlanTargetAnchor] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'send' | 'reclassify'>('send');

  // Refs for SSE stream lifecycle and avoiding stale closures / race conditions.
  const etagRef = useRef<string | undefined>(undefined);
  const sinceSeqRef = useRef<number>(0);
  const lastOkRef = useRef<number>(0);
  const requestGenRef = useRef<number>(0);
  const streamAbortRef = useRef<AbortController | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef<number>(0);
  const snapshotAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);

  const planReqGenRef = useRef<number>(0);
  const planInFlightNameRef = useRef<PlanArtifactName | null>(null);
  const patchesByKeyRef = useRef<Record<string, FileDiffResponse | undefined>>({});
  const loadingKeysRef = useRef<Set<string>>(new Set());
  const imagesByKeyRef = useRef<Record<string, FileImageDiffState | undefined>>(
    {},
  );
  const imageLoadingKeysRef = useRef<Set<string>>(new Set());
  const snapshotRef = useRef<ReviewSnapshotDataResponse | null>(null);
  const selectedFileKeyRef = useRef<string | null>(null);
  const selectedRepoRootRef = useRef<string | null>(selectedRepoRoot);
  const streamRepoRootRef = useRef<string | null>(streamRepoRoot);

  const diffBatchQueueRef = useRef<QueuedDiffBatch[]>([]);
  const diffActiveBatchesRef = useRef<number>(0);
  const diffBatchAbortControllersRef = useRef<Map<number, AbortController>>(
    new Map(),
  );
  const diffBatchSeqRef = useRef<number>(0);
  const diffEpochRef = useRef<number>(0);

  const imageQueueRef = useRef<QueuedImageLoad[]>([]);
  const imageActiveCountRef = useRef<number>(0);
  const imageAbortControllersRef = useRef<Map<number, AbortController>>(
    new Map(),
  );
  const imageSeqRef = useRef<number>(0);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      snapshotAbortRef.current?.abort();
      snapshotAbortRef.current = null;
      for (const controller of diffBatchAbortControllersRef.current.values()) {
        controller.abort();
      }
      diffBatchAbortControllersRef.current.clear();
      diffBatchQueueRef.current = [];
      for (const controller of imageAbortControllersRef.current.values()) {
        controller.abort();
      }
      imageAbortControllersRef.current.clear();
      imageQueueRef.current = [];
      for (const key of Object.keys(imagesByKeyRef.current)) {
        revokeImageDiffUrls(imagesByKeyRef.current[key]);
      }
      imagesByKeyRef.current = {};
    };
  }, []);

  const commitPatchesByKey = useCallback(
    (next: Record<string, FileDiffResponse | undefined>) => {
      patchesByKeyRef.current = next;
      setPatchesByKey(next);
    },
    [],
  );

  const commitImagesByKey = useCallback(
    (next: Record<string, FileImageDiffState | undefined>) => {
      imagesByKeyRef.current = next;
      setImagesByKey(next);
    },
    [],
  );

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    selectedFileKeyRef.current = selectedFileKey;
  }, [selectedFileKey]);

  useEffect(() => {
    selectedRepoRootRef.current = selectedRepoRoot;
  }, [selectedRepoRoot]);

  useEffect(() => {
    streamRepoRootRef.current = streamRepoRoot;
  }, [streamRepoRoot]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const streamSignature = `${conversationId ?? ''}|${streamRepoRoot ?? ''}|${compareRoundId ?? ''}|${compareRoundPoint}`;
  const prevStreamSigRef = useRef<string>(streamSignature);

  const cancelAllDiffRequests = useCallback((clearCache: boolean) => {
    diffEpochRef.current += 1;
    diffBatchQueueRef.current = [];
    for (const controller of diffBatchAbortControllersRef.current.values()) {
      controller.abort();
    }
    diffBatchAbortControllersRef.current.clear();
    loadingKeysRef.current.clear();
    setLoadingKeys(new Set());

    imageQueueRef.current = [];
    for (const controller of imageAbortControllersRef.current.values()) {
      controller.abort();
    }
    imageAbortControllersRef.current.clear();
    imageLoadingKeysRef.current.clear();
    setImageLoadingKeys(new Set());

    if (clearCache) {
      commitPatchesByKey({});
      for (const key of Object.keys(imagesByKeyRef.current)) {
        revokeImageDiffUrls(imagesByKeyRef.current[key]);
      }
      commitImagesByKey({});
    }
  }, [commitImagesByKey, commitPatchesByKey]);

  const applySnapshot = useCallback(
    (res: ReviewSnapshotDataResponse) => {
      if (!mountedRef.current) return;

      lastOkRef.current = Date.now();
      etagRef.current = res.etag;
      reconnectAttemptRef.current = 0;
      setLiveStatus('live');

      if (res.latestSeq > sinceSeqRef.current) {
        sinceSeqRef.current = res.latestSeq;
      }

      const prevRepoRoot = snapshotRef.current?.activeRepo?.repoRoot ?? null;
      const prevBaseSha = snapshotRef.current?.baseRefInfo.baseSha ?? null;
      const nextRepoRoot = res.activeRepo?.repoRoot ?? null;
      if (
        prevRepoRoot !== null &&
        (prevRepoRoot !== nextRepoRoot ||
          prevBaseSha !== res.baseRefInfo.baseSha)
      ) {
        cancelAllDiffRequests(true);
      } else {
        const pruned = prunePatchesByKey(
          patchesByKeyRef.current,
          res,
          selectedFileKeyRef.current,
        );
        if (pruned !== patchesByKeyRef.current) {
          commitPatchesByKey(pruned);
        }
        const prunedImages = pruneImagesByKey(
          imagesByKeyRef.current,
          res,
          selectedFileKeyRef.current,
        );
        if (prunedImages !== imagesByKeyRef.current) {
          commitImagesByKey(prunedImages);
        }
      }

      snapshotRef.current = res;
      setSnapshot(res);
      setInitialLoading(false);

      if (
        res.activeRepo &&
        (streamRepoRootRef.current === null || !selectedRepoRootRef.current)
      ) {
        selectedRepoRootRef.current = res.activeRepo.repoRoot;
        setSelectedRepoRoot(res.activeRepo.repoRoot);
      }
    },
    [cancelAllDiffRequests, commitImagesByKey, commitPatchesByKey],
  );

  // One-shot refresh used immediately after local mutations (base-ref, rounds).
  const refreshSnapshot = useCallback(async () => {
    if (authError || !mountedRef.current) return;
    const gen = requestGenRef.current + 1;
    requestGenRef.current = gen;
    snapshotAbortRef.current?.abort();
    const controller =
      typeof AbortController === 'function' ? new AbortController() : null;
    snapshotAbortRef.current = controller;

    try {
      const res = await fetchSnapshot(
        {
          conversationId,
          repoRoot:
            streamRepoRootRef.current ??
            snapshotRef.current?.activeRepo?.repoRoot ??
            selectedRepoRoot,
          compareRoundId,
          compareRoundPoint: compareRoundId ? compareRoundPoint : undefined,
          sinceSeq: sinceSeqRef.current > 0 ? sinceSeqRef.current : undefined,
        },
        controller ? { signal: controller.signal } : undefined,
      );
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (res.unchanged) {
        lastOkRef.current = Date.now();
        etagRef.current = res.etag;
        setLiveStatus('live');
        return;
      }
      applySnapshot(res);
    } catch (err) {
      if (isAbortError(err)) return;
      if (!mountedRef.current || gen !== requestGenRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        cancelAllDiffRequests(true);
        setAuthError(
          'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
        );
        setLiveStatus('error');
      }
    } finally {
      if (snapshotAbortRef.current === controller) {
        snapshotAbortRef.current = null;
      }
    }
  }, [
    applySnapshot,
    authError,
    cancelAllDiffRequests,
    compareRoundId,
    compareRoundPoint,
    conversationId,
    selectedRepoRoot,
  ]);

  // SSE stream lifecycle effect driven by streamSignature and document visibility.
  useEffect(() => {
    if (authError) return;

    const queryChanged = prevStreamSigRef.current !== streamSignature;
    prevStreamSigRef.current = streamSignature;
    if (queryChanged) {
      requestGenRef.current += 1;
      snapshotAbortRef.current?.abort();
      snapshotAbortRef.current = null;
      etagRef.current = undefined;
      sinceSeqRef.current = 0;
      reconnectAttemptRef.current = 0;
      cancelAllDiffRequests(true);
    }

    let cancelled = false;

    const closeStream = () => {
      clearReconnectTimer();
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
    };

    const scheduleReconnect = () => {
      if (cancelled || !mountedRef.current || document.hidden || authError) {
        return;
      }
      clearReconnectTimer();
      const attempt = reconnectAttemptRef.current;
      reconnectAttemptRef.current = attempt + 1;
      const delay = Math.min(
        STREAM_RECONNECT_MAX_MS,
        STREAM_RECONNECT_BASE_MS * 2 ** attempt,
      );
      const isStale =
        lastOkRef.current > 0 &&
        Date.now() - lastOkRef.current > STALE_THRESHOLD_MS;
      setLiveStatus(isStale ? 'stale' : 'syncing');

      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!cancelled && mountedRef.current && !document.hidden) {
          void connectStream();
        }
      }, delay);
    };

    const connectStream = async () => {
      if (cancelled || !mountedRef.current || document.hidden || authError) {
        return;
      }
      closeStream();

      const controller =
        typeof AbortController === 'function' ? new AbortController() : null;
      streamAbortRef.current = controller;
      if (!snapshotRef.current) {
        setLiveStatus('syncing');
      }

      try {
        await openReviewStream(
          {
            conversationId,
            repoRoot: streamRepoRoot,
            compareRoundId,
            compareRoundPoint: compareRoundId ? compareRoundPoint : undefined,
            sinceSeq: sinceSeqRef.current > 0 ? sinceSeqRef.current : undefined,
            lastEtag: etagRef.current,
          },
          {
            onSnapshot: (data) => {
              if (cancelled || streamAbortRef.current !== controller) return;
              applySnapshot(data);
            },
            onUnchanged: (etag) => {
              if (cancelled || streamAbortRef.current !== controller) return;
              lastOkRef.current = Date.now();
              etagRef.current = etag;
              reconnectAttemptRef.current = 0;
              setLiveStatus('live');
            },
            onKeepalive: () => {
              if (cancelled || streamAbortRef.current !== controller) return;
              lastOkRef.current = Date.now();
            },
          },
          controller ? { signal: controller.signal } : undefined,
        );

        if (cancelled || streamAbortRef.current !== controller) return;
        streamAbortRef.current = null;
        scheduleReconnect();
      } catch (err) {
        if (isAbortError(err)) return;
        if (cancelled || streamAbortRef.current !== controller) return;
        controller?.abort();
        streamAbortRef.current = null;
        setInitialLoading(false);

        if (err instanceof ApiError && err.status === 401) {
          clearReconnectTimer();
          cancelAllDiffRequests(true);
          setAuthError(
            'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
          );
          setLiveStatus('error');
          return;
        }

        if (!snapshotRef.current) {
          setActionError(
            err instanceof Error
              ? err.message
              : 'Failed to connect to review stream.',
          );
        }
        scheduleReconnect();
      }
    };

    if (!document.hidden) {
      void connectStream();
    }

    const onVisibilityChange = () => {
      if (document.hidden) {
        closeStream();
      } else {
        reconnectAttemptRef.current = 0;
        void connectStream();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      closeStream();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    applySnapshot,
    authError,
    cancelAllDiffRequests,
    clearReconnectTimer,
    compareRoundId,
    compareRoundPoint,
    conversationId,
    streamSignature,
    streamRepoRoot,
  ]);

  // Scoped files, contributing commits, and active worker brief for current pivot.
  const scopedView = useMemo(
    () =>
      snapshot
        ? resolveScopedView(snapshot, pivot, selectedScope)
        : { files: [], contributingCommits: [], activeBrief: null, isValid: true },
    [pivot, selectedScope, snapshot],
  );

  const stableScopedFilesRef = useRef<DiffFileSummary[]>([]);
  const stableScopedFiles = useMemo(() => {
    if (areFileSummariesArrayEqual(stableScopedFilesRef.current, scopedView.files)) {
      return stableScopedFilesRef.current;
    }
    stableScopedFilesRef.current = scopedView.files;
    return scopedView.files;
  }, [scopedView.files]);

  // Reset scope cleanly if the selected wave/worker/round disappears on a pushed snapshot.
  useEffect(() => {
    if (snapshot && !scopedView.isValid && selectedScope.kind !== 'all') {
      setSelectedScope({ kind: 'all' });
      if (pivot === 'round') {
        setCompareRoundId(null);
      }
    }
  }, [pivot, scopedView.isValid, selectedScope.kind, snapshot]);

  const allBranchFiles = useMemo(
    () =>
      snapshot
        ? [...snapshot.files, ...snapshot.worktrees.flatMap((w) => w.files)]
        : [],
    [snapshot],
  );

  const baseSha = snapshot?.baseRefInfo.baseSha ?? null;
  const activeRepo = snapshot?.activeRepo ?? null;
  const activeRepoRoot = activeRepo?.repoRoot ?? null;

  const drainDiffBatchQueue = useCallback(() => {
    while (
      diffActiveBatchesRef.current < MAX_CONCURRENT_DIFF_BATCHES &&
      diffBatchQueueRef.current.length > 0
    ) {
      const activeSelectedKey = selectedFileKeyRef.current;
      let nextIdx = 0;
      if (activeSelectedKey) {
        const prioritized = diffBatchQueueRef.current.findIndex((batch) =>
          batch.items.some((item) => item.selectionKey === activeSelectedKey),
        );
        if (prioritized >= 0) {
          nextIdx = prioritized;
        }
      }
      const [batch] = diffBatchQueueRef.current.splice(nextIdx, 1);
      if (!batch || batch.epoch !== diffEpochRef.current) {
        if (batch) {
          for (const item of batch.items) {
            loadingKeysRef.current.delete(item.patchKey);
          }
        }
        continue;
      }

      const controller =
        typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) {
        diffBatchAbortControllersRef.current.set(batch.id, controller);
      }

      diffActiveBatchesRef.current += 1;

      const reqFiles: FileDiffBatchItem[] = batch.items.map((item) => ({
        key: item.patchKey,
        filePath: item.file.path,
        oldPath: item.file.status === 'R' ? item.file.oldPath : undefined,
        status: item.file.status,
        worktreePath: item.file.worktreePath ?? null,
        cacheKey: item.patchKey,
      }));

      fetchFileDiffs(
        {
          conversationId,
          repoRoot: batch.repoRoot,
          baseSha: batch.baseSha,
          headRef: 'HEAD',
          includeUncommitted: true,
          files: reqFiles,
        },
        controller ? { signal: controller.signal } : undefined,
      )
        .then((res) => {
          if (!mountedRef.current || batch.epoch !== diffEpochRef.current) {
            return;
          }
          const diffs = res.diffs ?? {};
          const activeDiffs: Record<string, FileDiffResponse | undefined> = {};
          const currentSnap = snapshotRef.current;
          for (const key of Object.keys(diffs)) {
            if (isPatchKeyActiveInSnapshot(currentSnap, key)) {
              activeDiffs[key] = diffs[key];
            }
          }
          const keysReturned = Object.keys(activeDiffs);
          if (keysReturned.length > 0) {
            const next: Record<string, FileDiffResponse | undefined> = {
              ...patchesByKeyRef.current,
              ...activeDiffs,
            };
            const protectedKeys = new Set<string>(keysReturned);
            const selectedPatchKey = getSelectedPatchKey(
              currentSnap,
              selectedFileKeyRef.current,
            );
            if (selectedPatchKey) protectedKeys.add(selectedPatchKey);
            trimCacheLru(next, MAX_PATCH_CACHE_ENTRIES, protectedKeys);
            commitPatchesByKey(next);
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
            cancelAllDiffRequests(true);
            setAuthError(
              'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
            );
            return;
          }
          const label =
            batch.items.length === 1
              ? batch.items[0].file.path
              : `${batch.items.length} files`;
          setActionError(
            err instanceof Error
              ? `Failed to load diff for ${label}: ${err.message}`
              : `Failed to load diff for ${label}.`,
          );
        })
        .finally(() => {
          diffActiveBatchesRef.current -= 1;
          if (
            controller &&
            diffBatchAbortControllersRef.current.get(batch.id) === controller
          ) {
            diffBatchAbortControllersRef.current.delete(batch.id);
          }
          if (batch.epoch === diffEpochRef.current) {
            for (const item of batch.items) {
              loadingKeysRef.current.delete(item.patchKey);
            }
          }
          if (mountedRef.current) {
            drainDiffBatchQueue();
          }
        });
    }
  }, [cancelAllDiffRequests, commitPatchesByKey, conversationId]);

  const requestPatches = useCallback(
    (files: DiffFileSummary[], opts?: { prioritizeSelected?: boolean; twoStage?: boolean }) => {
      const currentSnapshot = snapshotRef.current;
      const repo = currentSnapshot?.activeRepo;
      if (!repo || files.length === 0) return;

      const currentBaseSha = currentSnapshot.baseRefInfo.baseSha;
      const seen = new Set<string>();
      const pendingItems: QueuedDiffBatch['items'] = [];

      for (const file of files) {
        if (file.isBinary || isPreviewableRasterFile(file)) continue;
        const patchKey = getFilePatchKey(currentBaseSha, file);
        if (
          seen.has(patchKey) ||
          patchesByKeyRef.current[patchKey] ||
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

      const chunks: QueuedDiffBatch['items'][] = [];
      if (opts?.twoStage && pendingItems.length > INITIAL_FAST_BATCH) {
        chunks.push(pendingItems.slice(0, INITIAL_FAST_BATCH));
        for (
          let i = INITIAL_FAST_BATCH;
          i < pendingItems.length;
          i += MAX_BATCH_FILES
        ) {
          chunks.push(pendingItems.slice(i, i + MAX_BATCH_FILES));
        }
      } else {
        for (let i = 0; i < pendingItems.length; i += MAX_BATCH_FILES) {
          chunks.push(pendingItems.slice(i, i + MAX_BATCH_FILES));
        }
      }

      const epoch = diffEpochRef.current;
      for (const items of chunks) {
        diffBatchSeqRef.current += 1;
        const batch: QueuedDiffBatch = {
          id: diffBatchSeqRef.current,
          items,
          repoRoot: repo.repoRoot,
          baseSha: currentBaseSha,
          epoch,
        };
        if (
          selectedFileKeyRef.current &&
          items.some((item) => item.selectionKey === selectedFileKeyRef.current)
        ) {
          diffBatchQueueRef.current.unshift(batch);
        } else {
          diffBatchQueueRef.current.push(batch);
        }
      }

      drainDiffBatchQueue();
    },
    [drainDiffBatchQueue],
  );

  const requestPatch = useCallback(
    (file: DiffFileSummary) => {
      requestPatches([file], { prioritizeSelected: true });
    },
    [requestPatches],
  );

  const drainImageQueue = useCallback(() => {
    while (
      imageActiveCountRef.current < MAX_CONCURRENT_IMAGE_LOADS &&
      imageQueueRef.current.length > 0
    ) {
      const activeSelectedKey = selectedFileKeyRef.current;
      let nextIdx = 0;
      if (activeSelectedKey) {
        const prioritized = imageQueueRef.current.findIndex(
          (item) => item.selectionKey === activeSelectedKey,
        );
        if (prioritized >= 0) {
          nextIdx = prioritized;
        }
      }
      const [item] = imageQueueRef.current.splice(nextIdx, 1);
      if (!item || item.epoch !== diffEpochRef.current) {
        if (item) {
          imageLoadingKeysRef.current.delete(item.patchKey);
        }
        continue;
      }

      const controller =
        typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) {
        imageAbortControllersRef.current.set(item.id, controller);
      }

      imageActiveCountRef.current += 1;

      fetchFileImageDiff(
        {
          repoRoot: item.repoRoot,
          conversationId,
          baseSha: item.baseSha,
          headRef: 'HEAD',
          includeUncommitted: true,
          file: item.file,
        },
        controller ? { signal: controller.signal } : undefined,
      )
        .then((result) => {
          if (!mountedRef.current || item.epoch !== diffEpochRef.current) {
            revokeImageDiffUrls(result);
            return;
          }

          const currentSnap = snapshotRef.current;
          if (!isPatchKeyActiveInSnapshot(currentSnap, item.patchKey)) {
            revokeImageDiffUrls(result);
          } else {
            const next: Record<string, FileImageDiffState | undefined> = {
              ...imagesByKeyRef.current,
            };
            if (next[item.patchKey]) {
              revokeImageDiffUrls(next[item.patchKey]);
              delete next[item.patchKey];
            }
            next[item.patchKey] = result;

            const protectedKeys = new Set<string>([item.patchKey]);
            const selectedPatchKey = getSelectedPatchKey(
              currentSnap,
              selectedFileKeyRef.current,
            );
            if (selectedPatchKey) protectedKeys.add(selectedPatchKey);
            trimCacheLru(
              next,
              MAX_IMAGE_CACHE_ENTRIES,
              protectedKeys,
              revokeImageDiffUrls,
            );
            commitImagesByKey(next);
          }

          imageLoadingKeysRef.current.delete(item.patchKey);
          setImageLoadingKeys((prev) => {
            if (!prev.has(item.patchKey)) return prev;
            const next = new Set(prev);
            next.delete(item.patchKey);
            return next;
          });
        })
        .catch((err) => {
          if (isAbortError(err)) return;
          if (!mountedRef.current || item.epoch !== diffEpochRef.current) {
            return;
          }
          imageLoadingKeysRef.current.delete(item.patchKey);
          setImageLoadingKeys((prev) => {
            if (!prev.has(item.patchKey)) return prev;
            const next = new Set(prev);
            next.delete(item.patchKey);
            return next;
          });
          if (err instanceof ApiError && err.status === 401) {
            cancelAllDiffRequests(true);
            setAuthError(
              'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
            );
            return;
          }
          setActionError(
            err instanceof Error
              ? `Failed to load image for ${item.file.path}: ${err.message}`
              : `Failed to load image for ${item.file.path}.`,
          );
        })
        .finally(() => {
          imageActiveCountRef.current -= 1;
          if (
            controller &&
            imageAbortControllersRef.current.get(item.id) === controller
          ) {
            imageAbortControllersRef.current.delete(item.id);
          }
          if (item.epoch === diffEpochRef.current) {
            imageLoadingKeysRef.current.delete(item.patchKey);
          }
          if (mountedRef.current) {
            drainImageQueue();
          }
        });
    }
  }, [cancelAllDiffRequests, commitImagesByKey, conversationId]);

  const requestImages = useCallback(
    (
      files: DiffFileSummary[],
      opts?: { force?: boolean; prioritizeSelected?: boolean },
    ) => {
      const currentSnapshot = snapshotRef.current;
      const repo = currentSnapshot?.activeRepo;
      if (!repo || files.length === 0) return;

      const currentBaseSha = currentSnapshot.baseRefInfo.baseSha;
      const seen = new Set<string>();
      const pendingItems: Array<{
        patchKey: string;
        selectionKey: string;
        file: DiffFileSummary;
      }> = [];

      for (const file of files) {
        if (!isPreviewableImagePath(file.path)) {
          continue;
        }
        const patchKey = getFilePatchKey(currentBaseSha, file);
        if (
          seen.has(patchKey) ||
          (!opts?.force && imagesByKeyRef.current[patchKey]) ||
          imageLoadingKeysRef.current.has(patchKey)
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
        imageLoadingKeysRef.current.add(item.patchKey);
      }
      setImageLoadingKeys((prev) => {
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

      const epoch = diffEpochRef.current;
      for (const item of pendingItems) {
        imageSeqRef.current += 1;
        const queued: QueuedImageLoad = {
          id: imageSeqRef.current,
          patchKey: item.patchKey,
          selectionKey: item.selectionKey,
          file: item.file,
          repoRoot: repo.repoRoot,
          baseSha: currentBaseSha,
          epoch,
        };
        if (
          selectedFileKeyRef.current &&
          item.selectionKey === selectedFileKeyRef.current
        ) {
          imageQueueRef.current.unshift(queued);
        } else {
          imageQueueRef.current.push(queued);
        }
      }

      drainImageQueue();
    },
    [drainImageQueue],
  );

  const requestImage = useCallback(
    (file: DiffFileSummary, opts?: { force?: boolean }) => {
      requestImages([file], { force: opts?.force, prioritizeSelected: true });
    },
    [requestImages],
  );

  // 2-stage batched eager load for visible non-collapsed diffs within MAX_EAGER_FILES.
  useEffect(() => {
    if (!activeRepoRoot) return;
    const files = stableScopedFiles;
    if (files.length === 0) return;
    if (shouldUseLazyLoading(files)) return;

    const eligibleAll: DiffFileSummary[] = [];
    const activeSelectedKey = selectedFileKeyRef.current;
    let selectedEligible: DiffFileSummary | null = null;
    for (const file of files) {
      const isImage = isPreviewableImagePath(file.path);
      if ((file.isBinary && !isImage) || shouldAutoCollapse(file).collapsed) {
        continue;
      }
      if (activeSelectedKey && getFileSelectionKey(file) === activeSelectedKey) {
        selectedEligible = file;
      } else {
        eligibleAll.push(file);
      }
    }
    const ordered = selectedEligible
      ? [selectedEligible, ...eligibleAll]
      : eligibleAll;
    const eligible = ordered.slice(0, MAX_EAGER_FILES);

    if (eligible.length === 0) return;

    const imageEligible: DiffFileSummary[] = [];
    const patchEligible: DiffFileSummary[] = [];
    for (const file of eligible) {
      if (isPreviewableImagePath(file.path)) {
        imageEligible.push(file);
      } else if (!file.isBinary) {
        patchEligible.push(file);
      }
    }

    if (imageEligible.length > 0) {
      requestImages(imageEligible, { prioritizeSelected: true });
    }
    if (patchEligible.length > 0) {
      requestPatches(patchEligible, { prioritizeSelected: true, twoStage: true });
    }
  }, [activeRepoRoot, baseSha, requestImages, requestPatches, stableScopedFiles]);

  // Always ensure the explicitly selected file loads its patch or image.
  useEffect(() => {
    if (!selectedFileKey || !activeRepoRoot) return;
    const file = stableScopedFiles.find(
      (f) => getFileSelectionKey(f) === selectedFileKey,
    );
    if (!file) return;
    if (isPreviewableImagePath(file.path)) {
      requestImage(file);
      return;
    }
    if (file.isBinary) return;
    requestPatch(file);
  }, [activeRepoRoot, baseSha, requestImage, requestPatch, selectedFileKey, stableScopedFiles]);

  // Plan artifact lazy loading.
  const loadPlanArtifact = useCallback(
    async (name: PlanArtifactName, forceRetry = false) => {
      if (!conversationId) return;
      const gen = planReqGenRef.current + 1;
      planReqGenRef.current = gen;
      planInFlightNameRef.current = name;
      if (forceRetry) {
        setPlanErrorByName((prev) => {
          if (!(name in prev)) return prev;
          const next = { ...prev };
          delete next[name];
          return next;
        });
      }
      setPlanLoading(true);
      try {
        const res = await fetchPlanArtifact({ conversationId, name });
        if (gen !== planReqGenRef.current) return;
        setPlanContentByName((prev) => ({
          ...prev,
          [name]: { content: res.content, mtimeMs: res.mtimeMs },
        }));
        setPlanErrorByName((prev) => {
          if (!(name in prev)) return prev;
          const next = { ...prev };
          delete next[name];
          return next;
        });
      } catch (err) {
        if (gen !== planReqGenRef.current) return;
        const message =
          err instanceof Error
            ? `Failed to load ${name}: ${err.message}`
            : `Failed to load ${name}.`;
        setPlanErrorByName((prev) => ({ ...prev, [name]: message }));
      } finally {
        if (gen === planReqGenRef.current) {
          planInFlightNameRef.current = null;
          setPlanLoading(false);
        }
      }
    },
    [conversationId],
  );

  useEffect(() => {
    if (!planOpen || !conversationId || !snapshot) return;
    const targetName = isArtifactAvailable(snapshot.artifacts, activeArtifact)
      ? activeArtifact
      : pickDefaultArtifact(snapshot.artifacts);
    if (targetName !== activeArtifact) {
      setActiveArtifact(targetName);
      return;
    }
    if (!isArtifactAvailable(snapshot.artifacts, targetName)) return;
    if (planContentByName[targetName] || planErrorByName[targetName]) {
      setPlanLoading(false);
      return;
    }
    if (planInFlightNameRef.current === targetName) return;
    void loadPlanArtifact(targetName);
  }, [
    activeArtifact,
    conversationId,
    loadPlanArtifact,
    planContentByName,
    planErrorByName,
    planOpen,
    snapshot,
  ]);

  // Handlers
  const handleSelectRepo = useCallback(
    (repoRoot: string) => {
      cancelAllDiffRequests(true);
      setSelectedRepoRoot(repoRoot);
      setStreamRepoRoot(repoRoot);
      setSelectedScope({ kind: 'all' });
      setSelectedFileKey(null);
      setCompareRoundId(null);
      setPivot('all');
    },
    [cancelAllDiffRequests],
  );

  const handleChangePivot = useCallback(
    (nextPivot: PivotMode) => {
      setPivot(nextPivot);
      if (nextPivot !== 'round') {
        setCompareRoundId(null);
        setSelectedScope({ kind: 'all' });
      } else if (compareRoundId) {
        setSelectedScope({
          kind: 'round',
          roundId: compareRoundId,
          point: compareRoundPoint,
        });
      } else {
        setSelectedScope({ kind: 'all' });
      }
    },
    [compareRoundId, compareRoundPoint],
  );

  const handleSelectScope = useCallback(
    (scope: ScopeSelection) => {
      if (scope.kind === 'round') {
        setCompareRoundId(scope.roundId);
        setCompareRoundPoint(scope.point);
        setSelectedScope(scope);
        return;
      }
      if (pivot === 'round' && scope.kind === 'all') {
        setCompareRoundId(null);
      }
      setSelectedScope(scope);
    },
    [pivot],
  );

  const handleSelectCompareRound = useCallback((roundId: string | null) => {
    if (!roundId) {
      setCompareRoundId(null);
      setSelectedScope({ kind: 'all' });
      return;
    }
    const round = snapshotRef.current?.rounds.find((r) => r.roundId === roundId);
    const point: RoundPoint = round?.postReviewSha ? 'post' : 'pre';
    setCompareRoundId(roundId);
    setCompareRoundPoint(point);
    setSelectedScope({ kind: 'round', roundId, point });
  }, []);

  const handleChangeCompareRoundPoint = useCallback(
    (point: RoundPoint) => {
      setCompareRoundPoint(point);
      if (compareRoundId) {
        setSelectedScope({ kind: 'round', roundId: compareRoundId, point });
      }
    },
    [compareRoundId],
  );

  const handleChangeBaseRef = useCallback(
    async (baseRef: string | null): Promise<void> => {
      if (!activeRepo) return;
      setActionError(null);
      await setBaseRef({
        repoRoot: activeRepo.repoRoot,
        branch: activeRepo.branch,
        baseRef,
      });
      if (pivot === 'round') {
        setPivot('all');
        setCompareRoundId(null);
        setSelectedScope({ kind: 'all' });
      }
      if (compareRoundId === null) {
        await refreshSnapshot();
      }
    },
    [activeRepo, compareRoundId, pivot, refreshSnapshot],
  );

  const handleToggleViewed = useCallback(
    async (file: DiffFileSummary, viewed: boolean) => {
      const repo = snapshotRef.current?.activeRepo;
      if (!repo) return;
      setActionError(null);
      try {
        const res = await setFileViewed({
          repoRoot: repo.repoRoot,
          branch: repo.branch,
          filePath: file.path,
          shaOrHash: file.contentHash,
          viewed,
        });
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next = { ...prev, viewed: res.viewed };
          snapshotRef.current = next;
          return next;
        });
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : 'Failed to update viewed state.',
        );
      }
    },
    [],
  );

  const handleAddComment = useCallback(
    async (input: AddCommentInput) => {
      const repo = snapshotRef.current?.activeRepo;
      if (!repo) {
        throw new Error('No active repository selected.');
      }
      const res = await addComment({
        repoRoot: repo.repoRoot,
        branch: repo.branch,
        filePath: input.filePath,
        side: input.side,
        lineNumber: input.lineNumber,
        endLineNumber: input.endLineNumber,
        quote: input.quote,
        anchor: input.anchor,
        body: input.body,
      });
      setSnapshot((prev) => {
        if (!prev) return prev;
        if (prev.comments.some((c) => c.id === res.comment.id)) return prev;
        const next = { ...prev, comments: [...prev.comments, res.comment] };
        snapshotRef.current = next;
        return next;
      });
    },
    [],
  );

  const handleUpdateComment = useCallback(
    async (id: string, patch: { body?: string; resolved?: boolean }) => {
      const repo = snapshotRef.current?.activeRepo;
      if (!repo) {
        throw new Error('No active repository selected.');
      }
      const res = await updateComment({
        repoRoot: repo.repoRoot,
        branch: repo.branch,
        id,
        ...patch,
      });
      setSnapshot((prev) => {
        if (!prev) return prev;
        const next = {
          ...prev,
          comments: prev.comments.map((c) => (c.id === id ? res.comment : c)),
        };
        snapshotRef.current = next;
        return next;
      });
    },
    [],
  );

  const handleDeleteComment = useCallback(
    async (id: string) => {
      const repo = snapshotRef.current?.activeRepo;
      if (!repo) {
        throw new Error('No active repository selected.');
      }
      await deleteComment({
        repoRoot: repo.repoRoot,
        branch: repo.branch,
        id,
      });
      setSnapshot((prev) => {
        if (!prev) return prev;
        const next = {
          ...prev,
          comments: prev.comments.filter((c) => c.id !== id),
        };
        snapshotRef.current = next;
        return next;
      });
    },
    [],
  );

  const handleJumpToPlan = useCallback((rosterName: string) => {
    setPlanTargetAnchor(rosterName);
    setActiveArtifact('implementation_plan.md');
    setPlanOpen(true);
  }, []);

  const handleSubmitReview = useCallback(
    async (payload: {
      mode: RoundMode;
      commentIds: string[];
      generalNote: string;
    }): Promise<SendReviewRoundResponse | null> => {
      if (!activeRepo) {
        throw new Error('No active repository selected.');
      }
      const res = await sendReviewRound({
        conversationId,
        repoRoot: activeRepo.repoRoot,
        branch: activeRepo.branch,
        mode: payload.mode,
        commentIds: payload.commentIds,
        generalNote: payload.generalNote,
      });
      setActionError(null);
      if (payload.mode !== 'copy') {
        setActionNotice(
          res.dispatched
            ? `Sent ${res.round.roundId} (${payload.mode}) to agent.`
            : `Created ${res.round.roundId} (${payload.mode}).`,
        );
      }
      await refreshSnapshot();
      return res;
    },
    [activeRepo, conversationId, refreshSnapshot],
  );

  const handleCloseOrReclassify = useCallback(
    async (payload: {
      roundId: string;
      action: 'close' | 'reclassify';
      keepShas: string[];
      reclassifyKind?: 'one-off' | 'plan';
      postReviewSha?: string | null;
    }) => {
      if (!activeRepo) {
        throw new Error('No active repository selected.');
      }
      const res = await updateReviewRound({
        repoRoot: activeRepo.repoRoot,
        branch: activeRepo.branch,
        roundId: payload.roundId,
        action: payload.action,
        keepShas: payload.keepShas,
        reclassifyKind: payload.reclassifyKind,
        postReviewSha: payload.postReviewSha,
      });
      setActionError(null);
      setActionNotice(
        payload.action === 'close'
          ? `Closed ${res.round.roundId}.`
          : `Reclassified commits in ${res.round.roundId}.`,
      );
      await refreshSnapshot();
    },
    [activeRepo, refreshSnapshot],
  );

  const handleToggleViewedCb = useCallback(
    (file: DiffFileSummary, viewed: boolean) => {
      void handleToggleViewed(file, viewed);
    },
    [handleToggleViewed],
  );

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  }, []);

  const handleOpenPlan = useCallback(() => {
    setPlanTargetAnchor(null);
    setPlanOpen(true);
  }, []);

  const handleClosePlan = useCallback(() => {
    setPlanOpen(false);
  }, []);

  const handleRetryPlan = useCallback(() => {
    void loadPlanArtifact(activeArtifact, true);
  }, [activeArtifact, loadPlanArtifact]);

  const handleSelectArtifact = useCallback((name: PlanArtifactName) => {
    setPlanTargetAnchor(null);
    planReqGenRef.current += 1;
    planInFlightNameRef.current = null;
    setActiveArtifact(name);
  }, []);

  const handleOpenCloseRound = useCallback(() => {
    setModalMode('reclassify');
    setModalOpen(true);
  }, []);

  const handleOpenSendReview = useCallback(() => {
    setModalMode('send');
    setModalOpen(true);
  }, []);

  const handleCloseModal = useCallback(() => {
    setModalOpen(false);
  }, []);

  // Global keyboard shortcuts: ] / [ next/prev file, v toggle viewed, p toggle plan drawer.
  const keydownStateRef = useRef({
    handleToggleViewed,
    modalOpen,
    files: scopedView.files,
    selectedFileKey,
    snapshot,
  });
  keydownStateRef.current = {
    handleToggleViewed,
    modalOpen,
    files: scopedView.files,
    selectedFileKey,
    snapshot,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const {
        handleToggleViewed: toggleViewed,
        modalOpen: isModalOpen,
        files,
        selectedFileKey: activeKey,
        snapshot: snap,
      } = keydownStateRef.current;
      if (isModalOpen) return;
      if (isEditableElement(e.target)) return;

      if (e.key === ']') {
        if (files.length === 0) return;
        e.preventDefault();
        const curIdx = activeKey
          ? files.findIndex((f) => getFileSelectionKey(f) === activeKey)
          : -1;
        const nextIdx = curIdx < 0 ? 0 : Math.min(curIdx + 1, files.length - 1);
        setSelectedFileKey(getFileSelectionKey(files[nextIdx]));
        return;
      }

      if (e.key === '[') {
        if (files.length === 0) return;
        e.preventDefault();
        const curIdx = activeKey
          ? files.findIndex((f) => getFileSelectionKey(f) === activeKey)
          : files.length;
        const prevIdx =
          curIdx >= files.length ? files.length - 1 : Math.max(curIdx - 1, 0);
        setSelectedFileKey(getFileSelectionKey(files[prevIdx]));
        return;
      }

      if (e.key === 'v') {
        if (!activeKey || !snap) return;
        const target = files.find(
          (f) => getFileSelectionKey(f) === activeKey,
        );
        if (!target) return;
        e.preventDefault();
        const isCurrentlyViewed =
          snap.viewed[target.path]?.shaOrHash === target.contentHash;
        void toggleViewed(target, !isCurrentlyViewed);
        return;
      }

      if (e.key === 'p') {
        e.preventDefault();
        setPlanTargetAnchor(null);
        setPlanOpen((prev) => !prev);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const unresolvedCount = useMemo(
    () =>
      snapshot
        ? snapshot.comments.filter((c) => !c.resolved && c.roundId === null).length
        : 0,
    [snapshot],
  );

  // Auth error screen
  if (authError) {
    return (
      <div className="status-screen">
        <div className="status-card" role="alert">
          <h1 className="status-title">AGY Review Board</h1>
          <p className="status-text">{authError}</p>
          <p className="status-text">
            Open the plugin side pane via{' '}
            <code className="status-code">
              sidecar://agy-review-board/review/
            </code>{' '}
            and click <strong>Open Review in Browser</strong>.
          </p>
        </div>
      </div>
    );
  }

  // Initial loading screen
  if (initialLoading || !snapshot) {
    return (
      <div className="status-screen">
        <div className="status-card" aria-live="polite" aria-busy="true">
          <h1 className="status-title">Loading Review Board…</h1>
          <p className="status-text">
            {actionError ?? 'Fetching repository snapshot and Swarm context.'}
          </p>
        </div>
      </div>
    );
  }

  // No Git repo detected
  if (!snapshot.activeRepo) {
    return (
      <div className="status-screen">
        <div className="status-card">
          <h1 className="status-title">No Git Repository Detected</h1>
          <p className="status-text">
            AGY Review Board could not find a Git repository in the active
            Antigravity workspace.
          </p>
          <p className="status-text">
            Open a workspace containing a Git repository, then reopen this view
            from the{' '}
            <code className="status-code">
              sidecar://agy-review-board/review/
            </code>{' '}
            launcher in the Antigravity <strong>AUX_PANE</strong>.
          </p>
        </div>
      </div>
    );
  }

  const activeArtifactEntry = planContentByName[activeArtifact];
  const activeArtifactError = planErrorByName[activeArtifact] ?? null;

  return (
    <DiffWorkerProvider>
      <div className="app-shell">
        <TopBar
          repos={snapshot.repos}
          activeRepoRoot={snapshot.activeRepo.repoRoot}
          onSelectRepo={handleSelectRepo}
          branch={snapshot.activeRepo.branch}
          baseRefInfo={snapshot.baseRefInfo}
          onChangeBaseRef={handleChangeBaseRef}
          pivot={pivot}
          onChangePivot={handleChangePivot}
          viewStyle={viewStyle}
          onChangeViewStyle={setViewStyle}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          rounds={snapshot.rounds}
          compareRoundId={compareRoundId}
          compareRoundPoint={compareRoundPoint}
          onSelectCompareRound={handleSelectCompareRound}
          onChangeCompareRoundPoint={handleChangeCompareRoundPoint}
          openRound={snapshot.openRound}
          unresolvedCount={unresolvedCount}
          onOpenPlan={handleOpenPlan}
          onOpenCloseRound={handleOpenCloseRound}
          onOpenSendReview={handleOpenSendReview}
          liveStatus={liveStatus}
        />

        <div className="app-body">
          <ScopeSidebar
            pivot={pivot}
            snapshot={snapshot}
            scopedView={scopedView}
            selectedScope={selectedScope}
            onSelectScope={handleSelectScope}
            selectedFileKey={selectedFileKey}
            onSelectFile={setSelectedFileKey}
            onToggleViewed={handleToggleViewedCb}
            onJumpToPlanSection={handleJumpToPlan}
          />

          <main className="app-main">
            {actionError ? (
              <div className="banner-error" role="alert">
                <span>{actionError}</span>
                <button
                  type="button"
                  className="banner-dismiss"
                  aria-label="Dismiss error"
                  onClick={() => setActionError(null)}
                >
                  ×
                </button>
              </div>
            ) : null}

            {actionNotice ? (
              <div className="banner-notice" role="status">
                <span>{actionNotice}</span>
                <button
                  type="button"
                  className="banner-dismiss"
                  aria-label="Dismiss notice"
                  onClick={() => setActionNotice(null)}
                >
                  ×
                </button>
              </div>
            ) : null}

            <DiffWorkspace
              baseSha={baseSha}
              files={stableScopedFiles}
              allBranchFiles={allBranchFiles}
              showMissingFileOrphans={snapshot.baseRefInfo.source !== 'round'}
              patchesByKey={patchesByKey}
              loadingKeys={loadingKeys}
              onRequestPatch={requestPatch}
              onRequestPatches={requestPatches}
              imagesByKey={imagesByKey}
              imageLoadingKeys={imageLoadingKeys}
              onRequestImage={requestImage}
              onRequestImages={requestImages}
              viewStyle={viewStyle}
              theme={theme}
              comments={snapshot.comments}
              viewedMap={snapshot.viewed}
              onToggleViewed={handleToggleViewedCb}
              onAddComment={handleAddComment}
              onUpdateComment={handleUpdateComment}
              onDeleteComment={handleDeleteComment}
              activeFileKey={selectedFileKey}
              activeBrief={scopedView.activeBrief}
              contributingCommits={scopedView.contributingCommits}
              onJumpToPlan={handleJumpToPlan}
            />
          </main>
        </div>

        {planOpen ? (
          <LazyOverlayErrorBoundary
            onError={(err) => {
              setPlanOpen(false);
              setPlanDrawerComp(createLazyPlanDrawer);
              setActionError(
                err instanceof Error
                  ? `Failed to load Plan drawer: ${err.message}. Try reopening or reload the panel.`
                  : 'Failed to load Plan drawer. Try reopening or reload the panel.',
              );
            }}
          >
            <Suspense fallback={null}>
              <PlanDrawerComp
                open={planOpen}
                onClose={handleClosePlan}
                artifacts={snapshot.artifacts}
                activeArtifact={activeArtifact}
                content={activeArtifactEntry?.content ?? ''}
                loading={planLoading}
                error={activeArtifactError}
                onRetry={handleRetryPlan}
                targetAnchor={planTargetAnchor}
                swarm={snapshot.swarm}
                onSelectArtifact={handleSelectArtifact}
              />
            </Suspense>
          </LazyOverlayErrorBoundary>
        ) : null}

        {modalOpen && modalMode === 'send' ? (
          <LazyOverlayErrorBoundary
            onError={(err) => {
              setModalOpen(false);
              setSendReviewModalComp(createLazySendReviewModal);
              setActionError(
                err instanceof Error
                  ? `Failed to load Send Review modal: ${err.message}. Try reopening or reload the panel.`
                  : 'Failed to load Send Review modal. Try reopening or reload the panel.',
              );
            }}
          >
            <Suspense fallback={null}>
              <SendReviewModalComp
                open
                onClose={handleCloseModal}
                conversationId={conversationId}
                comments={snapshot.comments}
                openRound={snapshot.openRound}
                onSubmitReview={handleSubmitReview}
              />
            </Suspense>
          </LazyOverlayErrorBoundary>
        ) : null}

        {modalOpen && modalMode === 'reclassify' ? (
          <LazyOverlayErrorBoundary
            onError={(err) => {
              setModalOpen(false);
              setReclassifyRoundModalComp(createLazyReclassifyRoundModal);
              setActionError(
                err instanceof Error
                  ? `Failed to load Reclassify Round modal: ${err.message}. Try reopening or reload the panel.`
                  : 'Failed to load Reclassify Round modal. Try reopening or reload the panel.',
              );
            }}
          >
            <Suspense fallback={null}>
              <ReclassifyRoundModalComp
                open
                onClose={handleCloseModal}
                openRound={snapshot.openRound}
                rounds={snapshot.rounds}
                commits={snapshot.commits}
                onCloseOrReclassify={handleCloseOrReclassify}
              />
            </Suspense>
          </LazyOverlayErrorBoundary>
        ) : null}
      </div>
    </DiffWorkerProvider>
  );
}

export default App;
