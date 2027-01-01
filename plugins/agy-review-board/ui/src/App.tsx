import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiError,
  addComment,
  bulkTriageComments,
  deleteComment,
  fetchFileDiffs,
  fetchFileImageDiff,
  fetchModels,
  fetchPlanArtifact,
  fetchPreferences,
  fetchSnapshot,
  fetchTurnFiles,
  initAuthFromUrl,
  isAbortError,
  openReviewStream,
  revokeImageDiffUrls,
  sendReviewRound,
  setBaseRef,
  setFileViewed,
  triageComment,
  updateComment,
  updatePreferences,
  updateReviewRound,
} from './api/client';
import {
  getFileSelectionKey,
  type CommentSeverity,
  type CommentTriageStatus,
  type ContextFileSummary,
  type DiffFileSummary,
  type DiffTheme,
  type DiffViewStyle,
  type DispatchActionPreference,
  type DispatchTarget,
  type FileDiffBatchItem,
  type FileDiffResponse,
  type FileImageDiffState,
  type ModelsResponse,
  type PatchKeyScope,
  type PivotMode,
  type PlanArtifactName,
  type ReviewComment,
  type ReviewPreferences,
  type ReviewSnapshotDataResponse,
  type RoundMode,
  type ScopeSelection,
  type SendReviewRoundResponse,
  type TriageAction,
  type TurnFilesResponse,
  type UpdatePreferencesRequest,
} from './api/types';
import {
  DEFAULT_MODEL_TIERS,
  cloneDefaultPreferences,
} from '../../sidecars/review/shared/preferences-schema';
import {
  createSseReconnectLoop,
  type SseReconnectLoop,
} from '../../sidecars/review/shared/sse-client';
import {
  DiffWorkspace,
  type ActiveTurnInfo,
  type AddCommentInput,
} from './components/DiffWorkspace';
import { ScopeSidebar, type TurnCachedStats } from './components/ScopeSidebar';
import { SettingsPopover } from './components/SettingsPopover';
import { TopBar } from './components/TopBar';
import { MAX_EAGER_FILES, shouldAutoCollapse, shouldUseLazyLoading } from './lib/autoCollapse';
import {
  buildCommentNavList,
  filterNavListByScope,
  filterVisibleTopLevelComments,
  hasTriageableComments,
  resolveAutoAdvanceTarget,
  resolveNextNavComment,
  type NavScope,
} from './lib/commentNav';
import {
  getErrorMessage,
  isProposedComment,
  isSendableComment,
  isTopLevelComment,
} from './lib/format';
import { isPreviewableImagePath, isPreviewableRasterFile } from './lib/imageFiles';
import { DiffWorkerProvider } from './lib/pierreConfig';
import {
  filterTurnsForScope,
  getAvailablePivots,
  isSameScope,
  resolveScopedView,
} from './lib/scope';
import {
  DEFAULT_MAX_CONCURRENT_CONTEXT_FILE_LOADS,
  DEFAULT_MAX_CONTEXT_FILE_CACHE_ENTRIES,
  useContextFileQueue,
} from './lib/useContextFileQueue';
import { usePrioritizedFetchQueue } from './lib/usePrioritizedFetchQueue';
import { getRovingPanelId, getRovingTabId } from './lib/useRovingTablist';

function createLazyPlanDrawer() {
  return lazy(() => import('./components/PlanDrawer').then((m) => ({ default: m.PlanDrawer })));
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
const MAX_CONCURRENT_CONTEXT_FILE_LOADS = DEFAULT_MAX_CONCURRENT_CONTEXT_FILE_LOADS;
const MAX_CONTEXT_FILE_CACHE_ENTRIES = DEFAULT_MAX_CONTEXT_FILE_CACHE_ENTRIES;
const HIGHLIGHT_DURATION_MS = 1800;
const EMPTY_CONTEXT_FILES: ContextFileSummary[] = [];
const EMPTY_DIFF_FILES: DiffFileSummary[] = [];
const EMPTY_REVIEW_COMMENTS: ReviewComment[] = [];

function isSameActiveRepoBranch(
  snapshot: ReviewSnapshotDataResponse,
  repo: { repoRoot: string; branch: string },
): boolean {
  return (
    snapshot.activeRepo?.repoRoot === repo.repoRoot && snapshot.activeRepo?.branch === repo.branch
  );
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

function pickDefaultArtifact(flags: ReviewSnapshotDataResponse['artifacts']): PlanArtifactName {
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

function areFileSummariesArrayEqual(prev: DiffFileSummary[], next: DiffFileSummary[]): boolean {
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

  const [selectedRepoRoot, setSelectedRepoRoot] = useState<string | null>(initialAuth.repoRoot);
  // Only changes on explicit user repo switch so auto-hydrating selectedRepoRoot
  // from the first snapshot does not tear down and reopen the SSE stream.
  const [streamRepoRoot, setStreamRepoRoot] = useState<string | null>(initialAuth.repoRoot);
  const [PlanDrawerComp, setPlanDrawerComp] = useState(createLazyPlanDrawer);
  const [SendReviewModalComp, setSendReviewModalComp] = useState(createLazySendReviewModal);
  const [ReclassifyRoundModalComp, setReclassifyRoundModalComp] = useState(
    createLazyReclassifyRoundModal,
  );
  const [authError, setAuthError] = useState<string | null>(null);

  const [theme, setTheme] = useState<DiffTheme>(detectInitialTheme);
  const [viewStyle, setViewStyle] = useState<DiffViewStyle>('split');
  const [pivot, setPivot] = useState<PivotMode>('all');
  const [selectedScope, setSelectedScope] = useState<ScopeSelection>({ kind: 'all' });
  const [scopeAllChats, setScopeAllChats] = useState(false);
  const [showNoEditTurns, setShowNoEditTurns] = useState(false);
  const [turnFilesState, setTurnFilesState] = useState<{
    key: string | null;
    data: TurnFilesResponse | null;
    loading: boolean;
    error: string | null;
  }>({ key: null, data: null, loading: false, error: null });
  const [turnStatsById, setTurnStatsById] = useState<Record<string, TurnCachedStats>>({});

  const [snapshot, setSnapshot] = useState<ReviewSnapshotDataResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [liveStatus, setLiveStatus] = useState<'live' | 'syncing' | 'stale' | 'error'>('syncing');
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const pivotTabIdPrefix = useId();
  const pivotPanelId = getRovingPanelId(pivotTabIdPrefix);

  const [selectedFileKey, setSelectedFileKey] = useState<string | null>(null);

  const [planOpen, setPlanOpen] = useState(false);
  const [activeArtifact, setActiveArtifact] = useState<PlanArtifactName>('implementation_plan.md');
  const [planContentByName, setPlanContentByName] = useState<
    Partial<Record<PlanArtifactName, { content: string; mtimeMs: number }>>
  >({});
  const [planErrorByName, setPlanErrorByName] = useState<Partial<Record<PlanArtifactName, string>>>(
    {},
  );
  const [planLoading, setPlanLoading] = useState(false);
  const [planTargetAnchor, setPlanTargetAnchor] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'send' | 'reclassify'>('send');
  const [showDismissed, setShowDismissed] = useState(false);
  const [activeSource, setActiveSource] = useState('');
  const [activeSeverity, setActiveSeverity] = useState<CommentSeverity | ''>('');
  const [agentResolvedOnly, setAgentResolvedOnly] = useState(false);
  const [navScope, setNavScope] = useState<NavScope>('all');
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [commentJumpRequest, setCommentJumpRequest] = useState<{
    commentId: string;
    seq: number;
  } | null>(null);
  const [highlightedCommentId, setHighlightedCommentId] = useState<string | null>(null);

  const [preferences, setPreferences] = useState<ReviewPreferences>(cloneDefaultPreferences);
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [preferencesSaving, setPreferencesSaving] = useState(false);
  const [modelsState, setModelsState] = useState<ModelsResponse | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [uiUpdateAvailable, setUiUpdateAvailable] = useState(false);

  // Refs for SSE stream lifecycle and avoiding stale closures / race conditions.
  const etagRef = useRef<string | undefined>(undefined);
  const lastOkRef = useRef<number>(0);
  const requestGenRef = useRef<number>(0);
  const streamLoopRef = useRef<SseReconnectLoop | null>(null);
  const snapshotAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);
  const initialUiBuildIdRef = useRef<string | null>(null);
  const latestUiBuildIdRef = useRef<string | null>(null);
  const dismissedUiBuildIdRef = useRef<string | null>(null);
  const navScopeUserOverriddenRef = useRef<boolean>(false);
  const commentJumpSeqRef = useRef<number>(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const preferencesRef = useRef<ReviewPreferences>(preferences);
  preferencesRef.current = preferences;
  const prefsInFlightRef = useRef<number>(0);
  const prefsReqGenRef = useRef<number>(0);

  const planReqGenRef = useRef<number>(0);
  const planInFlightNameRef = useRef<PlanArtifactName | null>(null);
  const turnFilesReqGenRef = useRef<number>(0);
  const turnFilesAbortRef = useRef<AbortController | null>(null);
  const snapshotRef = useRef<ReviewSnapshotDataResponse | null>(null);
  const selectedFileKeyRef = useRef<string | null>(null);
  const selectedRepoRootRef = useRef<string | null>(selectedRepoRoot);
  const streamRepoRootRef = useRef<string | null>(streamRepoRoot);
  const patchKeyScopeRef = useRef<PatchKeyScope | undefined>(undefined);
  const activeFilesRef = useRef<DiffFileSummary[] | null>(null);
  const diffEpochRef = useRef<number>(0);
  const onUnauthorizedRef = useRef<() => void>(() => {});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamLoopRef.current?.dispose();
      streamLoopRef.current = null;
      snapshotAbortRef.current?.abort();
      snapshotAbortRef.current = null;
      turnFilesAbortRef.current?.abort();
      turnFilesAbortRef.current = null;
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  // Hydrate persisted preferences and available models on mount; degrade silently if unavailable.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const opts = { signal: controller.signal };

    void fetchPreferences(opts)
      .then((prefs) => {
        if (!cancelled && mountedRef.current && prefsReqGenRef.current === 0) {
          setPreferences(prefs);
        }
      })
      .catch(() => {
        // Keep default preferences silently when endpoint is unmocked or unavailable.
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) {
          setPreferencesLoaded(true);
        }
      });

    setModelsLoading(true);
    void fetchModels({}, opts)
      .then((res) => {
        if (!mountedRef.current) return;
        setModelsState(res);
      })
      .catch((err) => {
        if (isAbortError(err) || !mountedRef.current) return;
        setModelsState({
          models: [],
          tiers: [...DEFAULT_MODEL_TIERS],
          source: 'fallback',
          cachedAt: null,
          error: getErrorMessage(err, 'Failed to load models'),
        });
      })
      .finally(() => {
        if (mountedRef.current) {
          setModelsLoading(false);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const {
    cacheByKey: patchesByKey,
    loadingKeys,
    request: requestPatches,
    requestOne: requestPatch,
    cancel: cancelPatchQueue,
    prune: prunePatches,
  } = usePrioritizedFetchQueue<FileDiffResponse>({
    maxConcurrent: MAX_CONCURRENT_DIFF_BATCHES,
    maxCacheEntries: MAX_PATCH_CACHE_ENTRIES,
    batchSize: MAX_BATCH_FILES,
    initialFastBatch: INITIAL_FAST_BATCH,
    isEligible: (file) => !file.isBinary && !isPreviewableRasterFile(file),
    fetchBatch: async ({ items, repoRoot, baseSha: batchBaseSha, signal }) => {
      const scope = patchKeyScopeRef.current;
      const activeBranch = snapshotRef.current?.activeRepo?.branch;
      const reqFiles: FileDiffBatchItem[] = items.map((item) => ({
        key: item.patchKey,
        filePath: item.file.path,
        oldPath: item.file.status === 'R' ? item.file.oldPath : undefined,
        status: item.file.status,
        worktreePath: item.file.worktreePath ?? null,
        cacheKey: item.patchKey,
      }));
      const res = await fetchFileDiffs(
        {
          conversationId,
          repoRoot,
          ...(scope?.turnId && activeBranch ? { branch: activeBranch } : {}),
          baseSha: batchBaseSha,
          headRef: 'HEAD',
          includeUncommitted: true,
          ...(scope?.turnId ? { turnId: scope.turnId, turnMode: scope.turnMode ?? 'turn' } : {}),
          files: reqFiles,
        },
        signal ? { signal } : undefined,
      );
      return res.diffs ?? {};
    },
    formatError: (items, err) => {
      const label = items.length === 1 ? items[0].file.path : `${items.length} files`;
      return err instanceof Error
        ? `Failed to load diff for ${label}: ${err.message}`
        : `Failed to load diff for ${label}.`;
    },
    onError: setActionError,
    onUnauthorized: () => onUnauthorizedRef.current(),
    diffEpochRef,
    mountedRef,
    snapshotRef,
    selectedFileKeyRef,
    patchKeyScopeRef,
    activeFilesRef,
  });

  const {
    cacheByKey: imagesByKey,
    loadingKeys: imageLoadingKeys,
    request: requestImages,
    requestOne: requestImage,
    cancel: cancelImageQueue,
    prune: pruneImages,
  } = usePrioritizedFetchQueue<FileImageDiffState>({
    maxConcurrent: MAX_CONCURRENT_IMAGE_LOADS,
    maxCacheEntries: MAX_IMAGE_CACHE_ENTRIES,
    batchSize: 1,
    isEligible: (file) => isPreviewableImagePath(file.path),
    fetchBatch: async ({ items, repoRoot, baseSha: batchBaseSha, signal }) => {
      const item = items[0];
      const scope = patchKeyScopeRef.current;
      const activeBranch = snapshotRef.current?.activeRepo?.branch;
      const result = await fetchFileImageDiff(
        {
          repoRoot,
          ...(scope?.turnId && activeBranch ? { branch: activeBranch } : {}),
          conversationId,
          baseSha: batchBaseSha,
          headRef: 'HEAD',
          includeUncommitted: true,
          ...(scope?.turnId ? { turnId: scope.turnId, turnMode: scope.turnMode ?? 'turn' } : {}),
          file: item.file,
        },
        signal ? { signal } : undefined,
      );
      return { [item.patchKey]: result };
    },
    onEvict: revokeImageDiffUrls,
    formatError: (items, err) => {
      const path = items[0]?.file.path ?? 'image';
      return err instanceof Error
        ? `Failed to load image for ${path}: ${err.message}`
        : `Failed to load image for ${path}.`;
    },
    onError: setActionError,
    onUnauthorized: () => onUnauthorizedRef.current(),
    diffEpochRef,
    mountedRef,
    snapshotRef,
    selectedFileKeyRef,
    patchKeyScopeRef,
    activeFilesRef,
  });

  const {
    contextFilesByPath,
    request: requestContextFiles,
    requestOne: requestContextFile,
    cancel: cancelContextQueue,
    prune: pruneContextFiles,
  } = useContextFileQueue({
    maxConcurrent: MAX_CONCURRENT_CONTEXT_FILE_LOADS,
    maxCacheEntries: MAX_CONTEXT_FILE_CACHE_ENTRIES,
    mountedRef,
    snapshotRef,
    selectedFileKeyRef,
    onUnauthorized: () => onUnauthorizedRef.current(),
  });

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

  const streamSignature = `${conversationId ?? ''}|${streamRepoRoot ?? ''}`;
  const prevStreamSigRef = useRef<string>(streamSignature);

  const cancelAllDiffRequests = useCallback(
    (clearCache: boolean) => {
      diffEpochRef.current += 1;
      cancelPatchQueue(clearCache, { bumpEpoch: false });
      cancelImageQueue(clearCache, { bumpEpoch: false });
    },
    [cancelImageQueue, cancelPatchQueue],
  );

  onUnauthorizedRef.current = () => {
    cancelAllDiffRequests(true);
    cancelContextQueue(true);
    setAuthError(
      'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
    );
  };

  const applySnapshot = useCallback(
    (res: ReviewSnapshotDataResponse) => {
      if (!mountedRef.current) return;

      lastOkRef.current = Date.now();
      etagRef.current = res.etag;
      streamLoopRef.current?.resetBackoff();
      setLiveStatus('live');

      if (typeof res.uiBuildId === 'string' && res.uiBuildId.length > 0) {
        latestUiBuildIdRef.current = res.uiBuildId;
        if (initialUiBuildIdRef.current === null) {
          initialUiBuildIdRef.current = res.uiBuildId;
        }
        if (
          res.uiBuildId !== initialUiBuildIdRef.current &&
          res.uiBuildId !== dismissedUiBuildIdRef.current
        ) {
          setUiUpdateAvailable(true);
        }
      }

      const prevRepoRoot = snapshotRef.current?.activeRepo?.repoRoot ?? null;
      const prevBranch = snapshotRef.current?.activeRepo?.branch ?? null;
      const prevBaseSha = snapshotRef.current?.baseRefInfo.baseSha ?? null;
      const nextRepoRoot = res.activeRepo?.repoRoot ?? null;
      const nextBranch = res.activeRepo?.branch ?? null;
      const repoChanged = prevRepoRoot !== null && prevRepoRoot !== nextRepoRoot;
      const branchChanged = prevRepoRoot !== null && prevBranch !== nextBranch;
      const baseShaChanged = prevRepoRoot !== null && prevBaseSha !== res.baseRefInfo.baseSha;
      if (repoChanged || branchChanged || baseShaChanged) {
        if (repoChanged || branchChanged) {
          turnFilesAbortRef.current?.abort();
          turnFilesAbortRef.current = null;
          turnFilesReqGenRef.current += 1;
          setTurnFilesState({ key: null, data: null, loading: false, error: null });
          setTurnStatsById({});
        }
        cancelContextQueue(true);
        cancelAllDiffRequests(true);
      } else {
        prunePatches(res);
        pruneImages(res);
        pruneContextFiles(res);
      }

      snapshotRef.current = res;
      setSnapshot(res);
      setInitialLoading(false);

      if (res.activeRepo && (streamRepoRootRef.current === null || !selectedRepoRootRef.current)) {
        selectedRepoRootRef.current = res.activeRepo.repoRoot;
        setSelectedRepoRoot(res.activeRepo.repoRoot);
      }
    },
    [cancelAllDiffRequests, cancelContextQueue, pruneContextFiles, pruneImages, prunePatches],
  );

  // One-shot refresh used immediately after local mutations (base-ref, rounds).
  const refreshSnapshot = useCallback(async () => {
    if (authError || !mountedRef.current) return;
    const gen = requestGenRef.current + 1;
    requestGenRef.current = gen;
    snapshotAbortRef.current?.abort();
    const controller = new AbortController();
    snapshotAbortRef.current = controller;

    try {
      const res = await fetchSnapshot(
        {
          conversationId,
          repoRoot:
            streamRepoRootRef.current ??
            snapshotRef.current?.activeRepo?.repoRoot ??
            selectedRepoRoot,
        },
        { signal: controller.signal },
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
  }, [applySnapshot, authError, cancelAllDiffRequests, conversationId, selectedRepoRoot]);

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
      cancelAllDiffRequests(true);
    }

    let cancelled = false;

    const connectStream = async () => {
      if (cancelled || !mountedRef.current || document.hidden || authError) {
        return;
      }
      const controller = loop.beginAttempt();
      if (!snapshotRef.current) {
        setLiveStatus('syncing');
      }

      try {
        await openReviewStream(
          {
            conversationId,
            repoRoot: streamRepoRoot,
            lastEtag: etagRef.current,
          },
          {
            onSnapshot: (data) => {
              if (cancelled || !loop.isCurrent(controller)) return;
              applySnapshot(data);
            },
            onUnchanged: (etag) => {
              if (cancelled || !loop.isCurrent(controller)) return;
              lastOkRef.current = Date.now();
              etagRef.current = etag;
              loop.resetBackoff();
              setLiveStatus('live');
            },
            onKeepalive: () => {
              if (cancelled || !loop.isCurrent(controller)) return;
              lastOkRef.current = Date.now();
            },
          },
          controller ? { signal: controller.signal } : undefined,
        );

        if (cancelled || !loop.isCurrent(controller)) return;
        loop.finishAttempt(controller);
        loop.scheduleReconnect();
      } catch (err) {
        if (isAbortError(err)) return;
        if (cancelled || !loop.isCurrent(controller)) return;
        controller?.abort();
        loop.finishAttempt(controller);
        setInitialLoading(false);

        if (err instanceof ApiError && err.status === 401) {
          loop.clearTimer();
          cancelAllDiffRequests(true);
          setAuthError(
            'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
          );
          setLiveStatus('error');
          return;
        }

        if (!snapshotRef.current) {
          setActionError(
            err instanceof Error ? err.message : 'Failed to connect to review stream.',
          );
        }
        loop.scheduleReconnect();
      }
    };

    const loop = createSseReconnectLoop({
      baseMs: STREAM_RECONNECT_BASE_MS,
      maxMs: STREAM_RECONNECT_MAX_MS,
      isHidden: () => document.hidden,
      visibilityTarget: document,
      onConnect: () => {
        if (!cancelled && mountedRef.current && !authError) {
          void connectStream();
        }
      },
      onResume: () => {
        loop.resetBackoff();
        if (!cancelled && mountedRef.current && !authError) {
          void connectStream();
        }
      },
      onScheduleReconnect: () => {
        const isStale =
          lastOkRef.current > 0 && Date.now() - lastOkRef.current > STALE_THRESHOLD_MS;
        setLiveStatus(isStale ? 'stale' : 'syncing');
      },
    });
    streamLoopRef.current = loop;
    loop.start();

    if (!document.hidden) {
      void connectStream();
    }

    return () => {
      cancelled = true;
      loop.dispose();
      if (streamLoopRef.current === loop) {
        streamLoopRef.current = null;
      }
    };
  }, [
    applySnapshot,
    authError,
    cancelAllDiffRequests,
    conversationId,
    streamSignature,
    streamRepoRoot,
  ]);

  const availablePivots = useMemo(() => getAvailablePivots(snapshot), [snapshot]);

  const turnFilterResult = useMemo(
    () =>
      filterTurnsForScope(snapshot?.turns ?? [], {
        activeConversationId: conversationId,
        scopeAllChats,
        showNoEditTurns,
      }),
    [conversationId, scopeAllChats, showNoEditTurns, snapshot?.turns],
  );

  const baseSha = snapshot?.baseRefInfo.baseSha ?? null;
  const activeRepo = snapshot?.activeRepo ?? null;
  const activeRepoRoot = activeRepo?.repoRoot ?? null;
  const activeBranch = activeRepo?.branch ?? null;

  const activeTurnKey =
    pivot === 'turns' && selectedScope.kind === 'turn' && activeRepoRoot && activeBranch
      ? `${activeRepoRoot}|${activeBranch}|${selectedScope.turnId}|${selectedScope.mode}`
      : null;

  const activeTurnFiles = useMemo<DiffFileSummary[]>(() => {
    if (pivot !== 'turns') return [];
    if (selectedScope.kind !== 'turn' || !activeTurnKey) return [];
    if (turnFilesState.key !== activeTurnKey || !turnFilesState.data) return [];
    return turnFilesState.data.files;
  }, [activeTurnKey, pivot, selectedScope.kind, turnFilesState.data, turnFilesState.key]);

  const patchKeyScope = useMemo<PatchKeyScope | undefined>(() => {
    if (pivot === 'turns' && selectedScope.kind === 'turn') {
      return {
        turnId: selectedScope.turnId,
        turnMode: selectedScope.mode,
        branch: activeBranch,
      };
    }
    return undefined;
  }, [activeBranch, pivot, selectedScope]);

  // Scoped files, contributing commits, and active worker brief for current pivot.
  const scopedView = useMemo(
    () =>
      snapshot
        ? resolveScopedView(snapshot, pivot, selectedScope, activeTurnFiles)
        : { files: [], contributingCommits: [], activeBrief: null, isValid: true },
    [activeTurnFiles, pivot, selectedScope, snapshot],
  );

  const stableScopedFilesRef = useRef<DiffFileSummary[]>([]);
  const stableScopedFiles = useMemo(() => {
    if (areFileSummariesArrayEqual(stableScopedFilesRef.current, scopedView.files)) {
      return stableScopedFilesRef.current;
    }
    stableScopedFilesRef.current = scopedView.files;
    return scopedView.files;
  }, [scopedView.files]);

  // Synchronously update queue refs during render so render-driven effects and
  // SSE prunes always observe the active scope/files without stale frames.
  patchKeyScopeRef.current = patchKeyScope;
  activeFilesRef.current = pivot === 'turns' ? stableScopedFiles : null;

  // Auto-fallback to 'all' if the active pivot disappears on a pushed snapshot (e.g., Swarm ends).
  useEffect(() => {
    if (snapshot && !availablePivots.includes(pivot)) {
      cancelAllDiffRequests(false);
      setPivot('all');
      setSelectedScope({ kind: 'all' });
      setSelectedFileKey(null);
    }
  }, [availablePivots, cancelAllDiffRequests, pivot, snapshot]);

  // Reset scope cleanly if the selected wave/worker disappears on a pushed snapshot,
  // or re-select newest visible turn if the selected turnId disappears while in Turns pivot.
  useEffect(() => {
    if (!snapshot) return;
    if (pivot === 'turns') {
      if (selectedScope.kind === 'turn') {
        const stillExists = snapshot.turns.some((t) => t.turnId === selectedScope.turnId);
        if (!stillExists) {
          const fallback = turnFilterResult.visibleTurns[0] ?? null;
          cancelAllDiffRequests(false);
          setSelectedScope(
            fallback ? { kind: 'turn', turnId: fallback.turnId, mode: 'turn' } : { kind: 'all' },
          );
          setSelectedFileKey(null);
        }
      } else if (turnFilterResult.visibleTurns.length > 0) {
        const newest = turnFilterResult.visibleTurns[0];
        cancelAllDiffRequests(false);
        setSelectedScope({ kind: 'turn', turnId: newest.turnId, mode: 'turn' });
        setSelectedFileKey(null);
      }
      return;
    }
    if (!scopedView.isValid && selectedScope.kind !== 'all') {
      setSelectedScope({ kind: 'all' });
    }
  }, [
    cancelAllDiffRequests,
    pivot,
    scopedView.isValid,
    selectedScope,
    snapshot,
    turnFilterResult.visibleTurns,
  ]);

  const snapshotDiffToken = useMemo(() => {
    if (!snapshot) return null;
    if (snapshot.diffEtag !== undefined) return snapshot.diffEtag;
    if (!snapshot.activeRepo) return null;
    const filesSig = snapshot.files.map((f) => `${f.path}:${f.status}:${f.contentHash}`).join('|');
    return `${snapshot.activeRepo.repoRoot}:${snapshot.activeRepo.branch}:${snapshot.activeRepo.headSha ?? ''}:${filesSig}`;
  }, [snapshot]);
  const selectedTurnId =
    pivot === 'turns' && selectedScope.kind === 'turn' ? selectedScope.turnId : null;
  const selectedTurnMode =
    pivot === 'turns' && selectedScope.kind === 'turn' ? selectedScope.mode : null;
  const turnFilesRefreshToken = selectedTurnMode === 'since' ? snapshotDiffToken : null;

  // Fetch turn files for active turn/mode with AbortController + generation guard.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-fetch automatically in 'since' mode when snapshot diffEtag changes
  useEffect(() => {
    if (
      !activeTurnKey ||
      !activeRepoRoot ||
      !activeBranch ||
      !selectedTurnId ||
      !selectedTurnMode
    ) {
      turnFilesAbortRef.current?.abort();
      turnFilesAbortRef.current = null;
      setTurnFilesState({ key: null, data: null, loading: false, error: null });
      return;
    }

    const gen = turnFilesReqGenRef.current + 1;
    turnFilesReqGenRef.current = gen;
    turnFilesAbortRef.current?.abort();
    const controller = new AbortController();
    turnFilesAbortRef.current = controller;

    const requestKey = activeTurnKey;
    setTurnFilesState((prev) => ({
      key: requestKey,
      data: prev.key === requestKey ? prev.data : null,
      loading: true,
      error: null,
    }));

    void (async () => {
      try {
        const res = await fetchTurnFiles(
          {
            conversationId,
            repoRoot: activeRepoRoot,
            branch: activeBranch,
            turnId: selectedTurnId,
            mode: selectedTurnMode,
          },
          { signal: controller.signal },
        );
        if (!mountedRef.current || gen !== turnFilesReqGenRef.current) return;
        setTurnFilesState({ key: requestKey, data: res, loading: false, error: null });
        if (selectedTurnMode === 'turn') {
          setTurnStatsById((prev) => ({
            ...prev,
            [selectedTurnId]: {
              fileCount: res.files.length,
              totalAdditions: res.totalAdditions,
              totalDeletions: res.totalDeletions,
            },
          }));
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if (!mountedRef.current || gen !== turnFilesReqGenRef.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorizedRef.current();
          return;
        }
        setTurnFilesState({
          key: requestKey,
          data: null,
          loading: false,
          error: err instanceof Error ? err.message : 'Failed to load turn files.',
        });
      } finally {
        if (turnFilesAbortRef.current === controller) {
          turnFilesAbortRef.current = null;
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    activeBranch,
    activeRepoRoot,
    activeTurnKey,
    conversationId,
    selectedTurnId,
    selectedTurnMode,
    turnFilesRefreshToken,
  ]);

  const snapshotFiles = snapshot?.files;
  const snapshotWorktrees = snapshot?.worktrees;
  const allBranchFiles = useMemo(
    () =>
      snapshotFiles && snapshotWorktrees
        ? [...snapshotFiles, ...snapshotWorktrees.flatMap((w) => w.files)]
        : EMPTY_DIFF_FILES,
    [snapshotFiles, snapshotWorktrees],
  );

  // 2-stage batched eager load for visible non-collapsed diffs within MAX_EAGER_FILES.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-trigger eager patch/image loading when baseSha or activeTurnKey changes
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
    const ordered = selectedEligible ? [selectedEligible, ...eligibleAll] : eligibleAll;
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
  }, [activeRepoRoot, activeTurnKey, baseSha, requestImages, requestPatches, stableScopedFiles]);

  // Always ensure the explicitly selected file loads its patch, image, or context contents.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-trigger selected file loading when baseSha or activeTurnKey changes
  useEffect(() => {
    if (!selectedFileKey || !activeRepoRoot) return;
    if (selectedFileKey.startsWith('context:')) {
      const ctxPath = selectedFileKey.slice('context:'.length);
      if (
        (snapshot?.contextFiles ?? EMPTY_CONTEXT_FILES).some(
          (cf) => cf.path === ctxPath && cf.exists,
        )
      ) {
        requestContextFile(ctxPath, { prioritize: true });
      }
      return;
    }
    const file = stableScopedFiles.find((f) => getFileSelectionKey(f) === selectedFileKey);
    if (!file) return;
    if (isPreviewableImagePath(file.path)) {
      requestImage(file);
      return;
    }
    if (file.isBinary) return;
    requestPatch(file);
  }, [
    activeRepoRoot,
    activeTurnKey,
    baseSha,
    requestContextFile,
    requestImage,
    requestPatch,
    selectedFileKey,
    snapshot?.contextFiles,
    stableScopedFiles,
  ]);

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
      turnFilesAbortRef.current?.abort();
      turnFilesAbortRef.current = null;
      turnFilesReqGenRef.current += 1;
      setTurnFilesState({ key: null, data: null, loading: false, error: null });
      setTurnStatsById({});
      cancelContextQueue(true);
      cancelAllDiffRequests(true);
      setSelectedRepoRoot(repoRoot);
      setStreamRepoRoot(repoRoot);
      setSelectedScope({ kind: 'all' });
      setSelectedFileKey(null);
      setPivot('all');
    },
    [cancelAllDiffRequests, cancelContextQueue],
  );

  const handleChangePivot = useCallback(
    (nextPivot: PivotMode) => {
      if (nextPivot === pivot) return;
      cancelAllDiffRequests(false);
      setPivot(nextPivot);
      setSelectedFileKey(null);
      if (nextPivot === 'turns') {
        const newestTurn = turnFilterResult.visibleTurns[0] ?? null;
        setSelectedScope(
          newestTurn ? { kind: 'turn', turnId: newestTurn.turnId, mode: 'turn' } : { kind: 'all' },
        );
      } else {
        setSelectedScope({ kind: 'all' });
      }
    },
    [cancelAllDiffRequests, pivot, turnFilterResult.visibleTurns],
  );

  const handleSelectScope = useCallback(
    (scope: ScopeSelection) => {
      if (isSameScope(selectedScope, scope)) return;
      cancelAllDiffRequests(false);
      setSelectedScope(scope);
      if (scope.kind === 'turn') {
        setSelectedFileKey(null);
      }
    },
    [cancelAllDiffRequests, selectedScope],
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
      await refreshSnapshot();
    },
    [activeRepo, refreshSnapshot],
  );

  const handleToggleViewed = useCallback(async (file: DiffFileSummary, viewed: boolean) => {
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
      setActionError(err instanceof Error ? err.message : 'Failed to update viewed state.');
    }
  }, []);

  const handleAddComment = useCallback(async (input: AddCommentInput) => {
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
  }, []);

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

  const handleDeleteComment = useCallback(async (id: string) => {
    const repo = snapshotRef.current?.activeRepo;
    if (!repo) {
      throw new Error('No active repository selected.');
    }
    const prevComments = snapshotRef.current?.comments ?? [];
    const removed = prevComments.filter((c) => c.id === id || c.parentId === id);

    setSnapshot((prev) => {
      if (!prev) return prev;
      const next = {
        ...prev,
        comments: prev.comments.filter((c) => c.id !== id && c.parentId !== id),
      };
      snapshotRef.current = next;
      return next;
    });

    try {
      await deleteComment({
        repoRoot: repo.repoRoot,
        branch: repo.branch,
        id,
      });
    } catch (err) {
      if (removed.length > 0) {
        setSnapshot((prev) => {
          if (!prev || !isSameActiveRepoBranch(prev, repo)) return prev;
          const existingIds = new Set(prev.comments.map((c) => c.id));
          const toRestore = removed.filter((c) => !existingIds.has(c.id));
          if (toRestore.length === 0) return prev;
          const next = { ...prev, comments: [...prev.comments, ...toRestore] };
          snapshotRef.current = next;
          return next;
        });
      }
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorizedRef.current();
      } else {
        setActionError(getErrorMessage(err, 'Failed to delete comment.'));
      }
      throw err;
    }
  }, []);

  const jumpToComment = useCallback((commentId: string) => {
    setActiveCommentId(commentId);
    commentJumpSeqRef.current += 1;
    setCommentJumpRequest({ commentId, seq: commentJumpSeqRef.current });
    setHighlightedCommentId(commentId);
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedCommentId(null);
    }, HIGHLIGHT_DURATION_MS);
  }, []);

  const allNavItemsRef = useRef<ReturnType<typeof buildCommentNavList>>([]);

  const handleTriageComment = useCallback(
    async (id: string, action: TriageAction, body?: string) => {
      const repo = snapshotRef.current?.activeRepo;
      if (!repo) {
        throw new Error('No active repository selected.');
      }
      const prevComment = snapshotRef.current?.comments.find((c) => c.id === id) ?? null;
      const shouldAutoAdvance =
        preferencesRef.current.navigation.autoAdvanceTriage &&
        (action === 'approve' || action === 'dismiss') &&
        prevComment !== null &&
        isProposedComment(prevComment);
      const nextTarget = shouldAutoAdvance
        ? resolveAutoAdvanceTarget(allNavItemsRef.current, id)
        : null;
      const optimisticStatus: CommentTriageStatus =
        action === 'approve' ? 'approved' : action === 'dismiss' ? 'dismissed' : 'proposed';

      setSnapshot((prev) => {
        if (!prev) return prev;
        const next = {
          ...prev,
          comments: prev.comments.map((c) =>
            c.id === id
              ? {
                  ...c,
                  triageStatus: optimisticStatus,
                  ...(body !== undefined ? { body } : {}),
                }
              : c,
          ),
        };
        snapshotRef.current = next;
        return next;
      });

      let autoAdvanced = false;
      if (nextTarget) {
        jumpToComment(nextTarget.comment.id);
        autoAdvanced = true;
      }

      try {
        const res = await triageComment({
          repoRoot: repo.repoRoot,
          branch: repo.branch,
          id,
          action,
          ...(body !== undefined ? { body } : {}),
        });
        setSnapshot((prev) => {
          if (!prev || !isSameActiveRepoBranch(prev, repo)) return prev;
          const next = {
            ...prev,
            comments: prev.comments.map((c) => (c.id === id ? res.comment : c)),
          };
          snapshotRef.current = next;
          return next;
        });
      } catch (err) {
        if (prevComment) {
          setSnapshot((prev) => {
            if (!prev || !isSameActiveRepoBranch(prev, repo)) return prev;
            const next = {
              ...prev,
              comments: prev.comments.map((c) => (c.id === id ? prevComment : c)),
            };
            snapshotRef.current = next;
            return next;
          });
        }
        if (
          autoAdvanced &&
          mountedRef.current &&
          snapshotRef.current &&
          isSameActiveRepoBranch(snapshotRef.current, repo) &&
          !(err instanceof ApiError && err.status === 401)
        ) {
          jumpToComment(id);
        }
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorizedRef.current();
        } else {
          setActionError(getErrorMessage(err, 'Failed to update finding triage status.'));
        }
        throw err;
      }
    },
    [jumpToComment],
  );

  const handleBulkTriageComments = useCallback(
    async (action: 'approve' | 'dismiss', source?: string, severity?: CommentSeverity) => {
      const repo = snapshotRef.current?.activeRepo;
      if (!repo) {
        throw new Error('No active repository selected.');
      }
      const optimisticStatus: CommentTriageStatus = action === 'approve' ? 'approved' : 'dismissed';
      const prevById = new Map<string, ReviewComment>();
      for (const c of snapshotRef.current?.comments ?? []) {
        if (
          isProposedComment(c) &&
          (!source || c.source === source) &&
          (!severity || c.severity === severity)
        ) {
          prevById.set(c.id, c);
        }
      }

      if (prevById.size > 0) {
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next = {
            ...prev,
            comments: prev.comments.map((c) =>
              prevById.has(c.id) ? { ...c, triageStatus: optimisticStatus } : c,
            ),
          };
          snapshotRef.current = next;
          return next;
        });
      }

      try {
        const res = await bulkTriageComments({
          repoRoot: repo.repoRoot,
          branch: repo.branch,
          action,
          ...(source ? { source } : {}),
          ...(severity ? { severity } : {}),
        });
        const updatedById = new Map(res.comments.map((c) => [c.id, c]));
        setSnapshot((prev) => {
          if (!prev || !isSameActiveRepoBranch(prev, repo)) return prev;
          const next = {
            ...prev,
            comments: prev.comments.map((c) => {
              const updated = updatedById.get(c.id);
              if (updated) return updated;
              const previous = prevById.get(c.id);
              return previous ?? c;
            }),
          };
          snapshotRef.current = next;
          return next;
        });
      } catch (err) {
        if (prevById.size > 0) {
          setSnapshot((prev) => {
            if (!prev || !isSameActiveRepoBranch(prev, repo)) return prev;
            const next = {
              ...prev,
              comments: prev.comments.map((c) => prevById.get(c.id) ?? c),
            };
            snapshotRef.current = next;
            return next;
          });
        }
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorizedRef.current();
        } else {
          setActionError(getErrorMessage(err, 'Failed to bulk triage findings.'));
        }
        throw err;
      }
    },
    [],
  );

  const handleRequestContextFile = useCallback(
    (filePath: string) => {
      requestContextFile(filePath, { prioritize: true });
    },
    [requestContextFile],
  );

  const handleToggleShowDismissed = useCallback(() => {
    setShowDismissed((prev) => !prev);
  }, []);

  const handleToggleAgentResolvedOnly = useCallback(() => {
    setAgentResolvedOnly((prev) => !prev);
  }, []);

  const handleChangeNavScope = useCallback((nextScope: NavScope) => {
    navScopeUserOverriddenRef.current = true;
    setNavScope(nextScope);
  }, []);

  const handleUpdatePreferences = useCallback(async (patch: UpdatePreferencesRequest) => {
    prefsInFlightRef.current += 1;
    const gen = ++prefsReqGenRef.current;
    setPreferencesSaving(true);
    try {
      const updated = await updatePreferences(patch);
      if (mountedRef.current && gen === prefsReqGenRef.current) {
        setPreferences(updated);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorizedRef.current();
      }
      throw err;
    } finally {
      prefsInFlightRef.current = Math.max(0, prefsInFlightRef.current - 1);
      if (mountedRef.current && prefsInFlightRef.current === 0) {
        setPreferencesSaving(false);
      }
    }
  }, []);

  const handleSaveActionDefault = useCallback(
    async (action: 'plan' | 'quick-fix', pref: DispatchActionPreference) => {
      await handleUpdatePreferences(
        action === 'plan' ? { dispatch: { plan: pref } } : { dispatch: { quickFix: pref } },
      );
    },
    [handleUpdatePreferences],
  );

  const handleRefreshModels = useCallback(async () => {
    setModelsLoading(true);
    try {
      const res = await fetchModels({ refresh: true });
      if (mountedRef.current) {
        setModelsState(res);
      }
    } catch (err) {
      if (isAbortError(err) || !mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorizedRef.current();
        return;
      }
      setModelsState({
        models: [],
        tiers: [...DEFAULT_MODEL_TIERS],
        source: 'fallback',
        cachedAt: null,
        error: getErrorMessage(err, 'Failed to load models'),
      });
    } finally {
      if (mountedRef.current) {
        setModelsLoading(false);
      }
    }
  }, []);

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
      model?: string | null;
      target?: DispatchTarget;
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
        ...(payload.mode !== 'copy'
          ? {
              ...(payload.model !== undefined ? { model: payload.model } : {}),
              ...(payload.target !== undefined ? { target: payload.target } : {}),
            }
          : {}),
      });
      setActionError(null);
      if (payload.mode !== 'copy') {
        const actionLabel = payload.mode === 'plan' ? 'plan' : 'quick-fix';
        const modelLabel = payload.model ? ` · model: ${payload.model}` : '';
        const targetLabel =
          payload.target === 'new'
            ? res.targetConversationId
              ? ` · new chat (${res.targetConversationId.slice(0, 8)})`
              : ' · new chat'
            : ' · current chat';
        setActionNotice(
          res.dispatched
            ? `Sent ${res.round.roundId} (${actionLabel}${modelLabel}${targetLabel}) to agent.`
            : `Created ${res.round.roundId} (${actionLabel}${modelLabel}${targetLabel}).`,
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
      action: 'close';
      keepShas: string[];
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
        postReviewSha: payload.postReviewSha,
      });
      setActionError(null);
      setActionNotice(`Closed ${res.round.roundId}.`);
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

  const canComment =
    pivot !== 'turns' || (selectedScope.kind === 'turn' && selectedScope.mode === 'since');
  const canToggleViewed = canComment && pivot !== 'turns';
  const showMissingFileOrphans = pivot !== 'turns';
  const showContextFiles = pivot === 'all';
  const contextFiles = snapshot?.contextFiles ?? EMPTY_CONTEXT_FILES;

  const allBranchFilePathsRef = useRef<Set<string>>(new Set());
  const allBranchFilePaths = useMemo(() => {
    const next = new Set(allBranchFiles.map((f) => f.path));
    const prev = allBranchFilePathsRef.current;
    if (prev.size === next.size) {
      let identical = true;
      for (const path of next) {
        if (!prev.has(path)) {
          identical = false;
          break;
        }
      }
      if (identical) return prev;
    }
    allBranchFilePathsRef.current = next;
    return next;
  }, [allBranchFiles]);

  const snapshotComments = snapshot?.comments;
  const topLevelComments = useMemo(
    () => (snapshotComments ? snapshotComments.filter(isTopLevelComment) : EMPTY_REVIEW_COMMENTS),
    [snapshotComments],
  );

  const hasTriageable = useMemo(() => hasTriageableComments(topLevelComments), [topLevelComments]);

  const visibleTopLevelComments = useMemo(
    () =>
      filterVisibleTopLevelComments(
        topLevelComments,
        { activeSource, activeSeverity, agentResolvedOnly, showDismissed },
        hasTriageable,
      ),
    [
      activeSeverity,
      activeSource,
      agentResolvedOnly,
      hasTriageable,
      showDismissed,
      topLevelComments,
    ],
  );

  const allNavItems = useMemo(
    () =>
      buildCommentNavList({
        canComment,
        visibleComments: visibleTopLevelComments,
        files: stableScopedFiles,
        allBranchFilePaths,
        contextFiles,
        showMissingFileOrphans,
        showContextFiles,
        patchesByKey,
        contextFilesByPath,
        baseSha,
        patchKeyScope,
      }),
    [
      allBranchFilePaths,
      baseSha,
      canComment,
      contextFiles,
      contextFilesByPath,
      patchKeyScope,
      patchesByKey,
      showContextFiles,
      showMissingFileOrphans,
      stableScopedFiles,
      visibleTopLevelComments,
    ],
  );
  allNavItemsRef.current = allNavItems;

  const attentionNavCount = useMemo(
    () => filterNavListByScope(allNavItems, 'attention').length,
    [allNavItems],
  );

  useEffect(() => {
    if (navScopeUserOverriddenRef.current) return;
    const nextScope: NavScope = attentionNavCount > 0 ? 'attention' : 'all';
    setNavScope((prev) => (prev === nextScope ? prev : nextScope));
  }, [attentionNavCount]);

  const scopedNavItems = useMemo(
    () => filterNavListByScope(allNavItems, navScope),
    [allNavItems, navScope],
  );

  const handleStepComment = useCallback(
    (direction: 'next' | 'prev') => {
      const next = resolveNextNavComment(scopedNavItems, activeCommentId, direction);
      if (next) jumpToComment(next.comment.id);
    },
    [activeCommentId, jumpToComment, scopedNavItems],
  );

  const handlePrevComment = useCallback(() => handleStepComment('prev'), [handleStepComment]);
  const handleNextComment = useCallback(() => handleStepComment('next'), [handleStepComment]);

  // Global keyboard shortcuts: ] / [ next/prev file, n / N next/prev comment, v toggle viewed, p toggle plan drawer.
  const keydownStateRef = useRef({
    canComment,
    canToggleViewed,
    handleToggleViewed,
    modalOpen,
    planOpen,
    files: scopedView.files,
    selectedFileKey,
    snapshot,
    scopedNavItems,
    activeCommentId,
    jumpToComment,
  });
  keydownStateRef.current = {
    canComment,
    canToggleViewed,
    handleToggleViewed,
    modalOpen,
    planOpen,
    files: scopedView.files,
    selectedFileKey,
    snapshot,
    scopedNavItems,
    activeCommentId,
    jumpToComment,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const {
        canComment: allowComment,
        canToggleViewed: allowToggleViewed,
        handleToggleViewed: toggleViewed,
        modalOpen: isModalOpen,
        planOpen: isPlanOpen,
        files,
        selectedFileKey: activeKey,
        snapshot: snap,
        scopedNavItems: navItems,
        activeCommentId: activeComment,
        jumpToComment: jump,
      } = keydownStateRef.current;
      if (isModalOpen) return;
      if (isEditableElement(e.target)) return;
      if (document.querySelector('[data-combobox-open="true"]')) return;

      if (e.key === 'p') {
        e.preventDefault();
        setPlanTargetAnchor(null);
        setPlanOpen((prev) => !prev);
        return;
      }

      if (isPlanOpen) return;

      if (e.key === 'n' && !e.shiftKey) {
        if (!allowComment) return;
        const next = resolveNextNavComment(navItems, activeComment, 'next');
        if (!next) return;
        e.preventDefault();
        jump(next.comment.id);
        return;
      }

      if (e.shiftKey && e.key.toLowerCase() === 'n') {
        if (!allowComment) return;
        const prev = resolveNextNavComment(navItems, activeComment, 'prev');
        if (!prev) return;
        e.preventDefault();
        jump(prev.comment.id);
        return;
      }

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
        const prevIdx = curIdx >= files.length ? files.length - 1 : Math.max(curIdx - 1, 0);
        setSelectedFileKey(getFileSelectionKey(files[prevIdx]));
        return;
      }

      if (e.key === 'v') {
        if (!allowToggleViewed || !activeKey || !snap) return;
        const target = files.find((f) => getFileSelectionKey(f) === activeKey);
        if (!target) return;
        e.preventDefault();
        const isCurrentlyViewed = snap.viewed[target.path]?.shaOrHash === target.contentHash;
        void toggleViewed(target, !isCurrentlyViewed);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const unresolvedCount = useMemo(
    () => (snapshot ? snapshot.comments.filter(isSendableComment).length : 0),
    [snapshot],
  );

  const diffFilePaths = useMemo(
    () => (snapshot ? new Set(snapshot.files.map((f) => f.path)) : undefined),
    [snapshot],
  );

  const turnsFilter = useMemo(
    () => ({
      activeConversationId: conversationId,
      scopeAllChats,
      onToggleScopeAllChats: () => setScopeAllChats((prev) => !prev),
      showNoEditTurns,
      onToggleShowNoEditTurns: () => setShowNoEditTurns((prev) => !prev),
    }),
    [conversationId, scopeAllChats, showNoEditTurns],
  );

  const activeTurn = useMemo<ActiveTurnInfo | null>(() => {
    if (pivot !== 'turns' || selectedScope.kind !== 'turn' || !snapshot) return null;
    const turn = snapshot.turns.find((t) => t.turnId === selectedScope.turnId);
    if (!turn) return null;
    const linkedRound = turn.roundId
      ? (snapshot.rounds.find((r) => r.roundId === turn.roundId) ?? null)
      : null;
    const activeTurnData = turnFilesState.key === activeTurnKey ? turnFilesState.data : null;
    const cachedStats =
      activeTurnData !== null
        ? {
            fileCount: activeTurnData.files.length,
            totalAdditions: activeTurnData.totalAdditions,
            totalDeletions: activeTurnData.totalDeletions,
          }
        : selectedScope.mode === 'turn'
          ? turnStatsById[turn.turnId]
          : undefined;
    return {
      turn,
      mode: selectedScope.mode,
      onChangeMode: (nextMode) => {
        if (nextMode === selectedScope.mode) return;
        cancelAllDiffRequests(false);
        setSelectedScope({ kind: 'turn', turnId: turn.turnId, mode: nextMode });
      },
      onSwitchToAll: () => {
        cancelAllDiffRequests(false);
        setPivot('all');
        setSelectedScope({ kind: 'all' });
        setSelectedFileKey(null);
      },
      linkedRound,
      loading: turnFilesState.key !== activeTurnKey || turnFilesState.loading,
      error: turnFilesState.key === activeTurnKey ? turnFilesState.error : null,
      expiredHead:
        turnFilesState.key === activeTurnKey ? turnFilesState.data?.expiredHead : undefined,
      fileCount: cachedStats?.fileCount,
      totalAdditions: cachedStats?.totalAdditions,
      totalDeletions: cachedStats?.totalDeletions,
    };
  }, [
    activeTurnKey,
    cancelAllDiffRequests,
    pivot,
    selectedScope,
    snapshot,
    turnFilesState.data,
    turnFilesState.error,
    turnFilesState.key,
    turnFilesState.loading,
    turnStatsById,
  ]);

  // Auth error screen
  if (authError) {
    return (
      <div className="status-screen">
        <div className="status-card" role="alert">
          <h1 className="status-title">AGY Review Board</h1>
          <p className="status-text">{authError}</p>
          <p className="status-text">
            Open the plugin side pane via{' '}
            <code className="status-code">sidecar://agy-review-board/review/</code> and click{' '}
            <strong>Open Review in Browser</strong>.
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
            AGY Review Board could not find a Git repository in the active Antigravity workspace.
          </p>
          <p className="status-text">
            Open a workspace containing a Git repository, then reopen this view from the{' '}
            <code className="status-code">sidecar://agy-review-board/review/</code> launcher in the
            Antigravity <strong>AUX_PANE</strong>.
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
          availablePivots={availablePivots}
          onChangePivot={handleChangePivot}
          pivotTabIdPrefix={pivotTabIdPrefix}
          pivotPanelId={pivotPanelId}
          viewStyle={viewStyle}
          onChangeViewStyle={setViewStyle}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          settingsSlot={
            <SettingsPopover
              preferences={preferences}
              modelsState={modelsState}
              modelsLoading={modelsLoading}
              saving={preferencesSaving}
              onUpdatePreferences={handleUpdatePreferences}
              onRefreshModels={handleRefreshModels}
            />
          }
          openRound={snapshot.openRound}
          unresolvedCount={unresolvedCount}
          planOpen={planOpen}
          onOpenPlan={handleOpenPlan}
          onOpenCloseRound={handleOpenCloseRound}
          onOpenSendReview={handleOpenSendReview}
          liveStatus={liveStatus}
        />

        <div
          className="app-body"
          id={pivotPanelId}
          role="tabpanel"
          aria-labelledby={
            availablePivots.length > 0
              ? getRovingTabId(
                  pivotTabIdPrefix,
                  availablePivots.includes(pivot) ? pivot : availablePivots[0],
                )
              : undefined
          }
        >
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
            turnsFilter={turnsFilter}
            canToggleViewed={canToggleViewed}
            turnStatsById={turnStatsById}
            contextFiles={contextFiles}
            showDismissed={showDismissed}
            activeSource={activeSource}
            activeSeverity={activeSeverity}
            agentResolvedOnly={agentResolvedOnly}
            navComments={allNavItems}
            canComment={canComment}
            activeCommentId={activeCommentId}
            onSelectComment={jumpToComment}
          />

          <main className="app-main">
            {uiUpdateAvailable ? (
              <div className="banner-notice" role="status">
                <span>Review Board was updated. Reload to get the latest UI.</span>
                <div>
                  <button
                    type="button"
                    className="banner-dismiss"
                    onClick={() => window.location.reload()}
                  >
                    Reload
                  </button>
                  <button
                    type="button"
                    className="banner-dismiss"
                    aria-label="Dismiss update notice"
                    onClick={() => {
                      dismissedUiBuildIdRef.current = latestUiBuildIdRef.current;
                      setUiUpdateAvailable(false);
                    }}
                  >
                    ×
                  </button>
                </div>
              </div>
            ) : null}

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
              showMissingFileOrphans={showMissingFileOrphans}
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
              onTriageComment={handleTriageComment}
              onBulkTriageComments={handleBulkTriageComments}
              contextFiles={contextFiles}
              contextFilesByPath={contextFilesByPath}
              onRequestContextFile={handleRequestContextFile}
              onRequestContextFiles={requestContextFiles}
              showDismissed={showDismissed}
              onToggleShowDismissed={handleToggleShowDismissed}
              activeSource={activeSource}
              onChangeActiveSource={setActiveSource}
              activeSeverity={activeSeverity}
              onChangeActiveSeverity={setActiveSeverity}
              agentResolvedOnly={agentResolvedOnly}
              onToggleAgentResolvedOnly={handleToggleAgentResolvedOnly}
              allNavItems={allNavItems}
              scopedNavItems={scopedNavItems}
              navScope={navScope}
              onChangeNavScope={handleChangeNavScope}
              activeCommentId={activeCommentId}
              highlightedCommentId={highlightedCommentId}
              commentJumpRequest={commentJumpRequest}
              onPrevComment={handlePrevComment}
              onNextComment={handleNextComment}
              showContextFiles={showContextFiles}
              activeFileKey={selectedFileKey}
              activeBrief={scopedView.activeBrief}
              activeTurn={activeTurn}
              canComment={canComment}
              canToggleViewed={canToggleViewed}
              patchKeyScope={patchKeyScope}
              emptyMessage={
                pivot === 'turns' && selectedScope.kind !== 'turn'
                  ? snapshot.turns.length > 0 && turnFilterResult.visibleTurns.length === 0
                    ? 'Only no-edit turns recorded so far.'
                    : 'No turns recorded yet. Turns appear automatically after your next prompt modifies files.'
                  : undefined
              }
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
                diffFilePaths={diffFilePaths}
                preferences={preferences}
                preferencesLoaded={preferencesLoaded}
                modelsState={modelsState}
                onSaveActionDefault={handleSaveActionDefault}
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
