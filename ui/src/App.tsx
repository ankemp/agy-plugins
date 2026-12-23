import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ApiError,
  addComment,
  deleteComment,
  fetchFileDiff,
  fetchPlanArtifact,
  fetchSnapshot,
  initAuthFromUrl,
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
  type FileDiffResponse,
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
import { PlanDrawer } from './components/PlanDrawer';
import { ReclassifyRoundModal } from './components/ReclassifyRoundModal';
import { ScopeSidebar } from './components/ScopeSidebar';
import { SendReviewModal } from './components/SendReviewModal';
import { TopBar } from './components/TopBar';
import {
  MAX_EAGER_FILES,
  shouldAutoCollapse,
  shouldUseLazyLoading,
} from './lib/autoCollapse';
import { DiffWorkerProvider } from './lib/pierreConfig';
import { resolveScopedView } from './lib/scope';

const POLL_INTERVAL_MS = 3000;
const IDLE_POLL_STEP1_MS = 6000;
const IDLE_POLL_STEP2_MS = 10000;
const UNFOCUSED_POLL_MS = 12000;
const MAX_ERROR_BACKOFF_MS = 30000;
const STALE_THRESHOLD_MS = 10000;
const MAX_CONCURRENT_DIFFS = 4;
const MAX_PATCH_CACHE_ENTRIES = 50;

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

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

function prunePatchesByKey(
  prev: Record<string, FileDiffResponse | undefined>,
  res: ReviewSnapshotDataResponse,
  selectedFileKey: string | null,
): Record<string, FileDiffResponse | undefined> {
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
    keptKeys.length <= MAX_PATCH_CACHE_ENTRIES
      ? keptKeys
      : (() => {
          const toKeep = new Set<string>();
          if (selectedPatchKey && keptKeys.includes(selectedPatchKey)) {
            toKeep.add(selectedPatchKey);
          }
          for (let i = keptKeys.length - 1; i >= 0; i -= 1) {
            if (toKeep.size >= MAX_PATCH_CACHE_ENTRIES) break;
            toKeep.add(keptKeys[i]);
          }
          return keptKeys.filter((k) => toKeep.has(k));
        })();

  if (finalKeys.length === prevKeys.length) {
    return prev;
  }

  const next: Record<string, FileDiffResponse | undefined> = {};
  for (const key of finalKeys) {
    next[key] = prev[key];
  }
  return next;
}

interface QueuedDiffTask {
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
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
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

export function App() {
  const [initialAuth] = useState(() => initAuthFromUrl());
  const conversationId = initialAuth.conversationId;

  const [selectedRepoRoot, setSelectedRepoRoot] = useState<string | null>(
    initialAuth.repoRoot,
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

  // Refs for polling stability and avoiding stale closures / race conditions.
  const etagRef = useRef<string | undefined>(undefined);
  const sinceSeqRef = useRef<number>(0);
  const lastOkRef = useRef<number>(0);
  const requestGenRef = useRef<number>(0);
  const snapshotAbortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const unchangedStreakRef = useRef<number>(0);
  const errorStreakRef = useRef<number>(0);
  const windowFocusedRef = useRef<boolean>(true);
  const mountedRef = useRef<boolean>(true);

  const planReqGenRef = useRef<number>(0);
  const planInFlightNameRef = useRef<PlanArtifactName | null>(null);
  const inFlightPollRef = useRef<boolean>(false);
  const patchesByKeyRef = useRef<Record<string, FileDiffResponse | undefined>>({});
  const loadingKeysRef = useRef<Set<string>>(new Set());
  const snapshotRef = useRef<ReviewSnapshotDataResponse | null>(null);
  const selectedFileKeyRef = useRef<string | null>(null);

  const diffQueueRef = useRef<QueuedDiffTask[]>([]);
  const diffActiveCountRef = useRef<number>(0);
  const diffAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const diffEpochRef = useRef<number>(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      snapshotAbortRef.current?.abort();
      snapshotAbortRef.current = null;
      for (const controller of diffAbortControllersRef.current.values()) {
        controller.abort();
      }
      diffAbortControllersRef.current.clear();
      diffQueueRef.current = [];
    };
  }, []);

  useEffect(() => {
    patchesByKeyRef.current = patchesByKey;
  }, [patchesByKey]);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    selectedFileKeyRef.current = selectedFileKey;
  }, [selectedFileKey]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const querySignature = `${conversationId ?? ''}|${selectedRepoRoot ?? ''}|${compareRoundId ?? ''}|${compareRoundPoint}`;
  const prevQuerySigRef = useRef<string>(querySignature);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const computePollDelay = useCallback((): number => {
    if (errorStreakRef.current > 0) {
      return Math.min(
        MAX_ERROR_BACKOFF_MS,
        POLL_INTERVAL_MS * 2 ** errorStreakRef.current,
      );
    }
    if (!windowFocusedRef.current) {
      return UNFOCUSED_POLL_MS;
    }
    if (unchangedStreakRef.current < 3) {
      return POLL_INTERVAL_MS;
    }
    if (unchangedStreakRef.current < 6) {
      return IDLE_POLL_STEP1_MS;
    }
    return IDLE_POLL_STEP2_MS;
  }, []);

  const cancelAllDiffRequests = useCallback(
    (clearCache: boolean) => {
      diffEpochRef.current += 1;
      diffQueueRef.current = [];
      for (const controller of diffAbortControllersRef.current.values()) {
        controller.abort();
      }
      diffAbortControllersRef.current.clear();
      loadingKeysRef.current.clear();
      setLoadingKeys(new Set());
      if (clearCache) {
        patchesByKeyRef.current = {};
        setPatchesByKey({});
      }
    },
    [],
  );

  const scheduleNextPollRef = useRef<() => void>(() => {});

  const loadSnapshot = useCallback(
    async (opts?: { force?: boolean }) => {
      if (authError || !mountedRef.current) return;
      if (opts?.force !== true && inFlightPollRef.current) return;

      clearPollTimer();

      const gen = opts?.force ? requestGenRef.current + 1 : requestGenRef.current;
      if (opts?.force) {
        requestGenRef.current = gen;
        etagRef.current = undefined;
        snapshotAbortRef.current?.abort();
      }

      const controller =
        typeof AbortController === 'function' ? new AbortController() : null;
      snapshotAbortRef.current = controller;

      inFlightPollRef.current = true;
      if (!snapshotRef.current) {
        setLiveStatus('syncing');
      }

      try {
        const res = await fetchSnapshot(
          {
            conversationId,
            repoRoot: selectedRepoRoot,
            compareRoundId,
            compareRoundPoint: compareRoundId ? compareRoundPoint : undefined,
            sinceSeq: sinceSeqRef.current > 0 ? sinceSeqRef.current : undefined,
            etag: opts?.force ? undefined : etagRef.current,
          },
          controller ? { signal: controller.signal } : undefined,
        );

        if (!mountedRef.current || gen !== requestGenRef.current) return;
        if (controller && snapshotAbortRef.current !== controller) return;

        lastOkRef.current = Date.now();
        etagRef.current = res.etag;
        errorStreakRef.current = 0;
        setLiveStatus('live');

        if (res.unchanged) {
          unchangedStreakRef.current += 1;
          return;
        }

        unchangedStreakRef.current = 0;

        if (res.latestSeq > sinceSeqRef.current) {
          sinceSeqRef.current = res.latestSeq;
        }

        const prevRepoRoot = snapshotRef.current?.activeRepo?.repoRoot ?? null;
        const nextRepoRoot = res.activeRepo?.repoRoot ?? null;
        if (prevRepoRoot && nextRepoRoot && prevRepoRoot !== nextRepoRoot) {
          cancelAllDiffRequests(true);
        } else {
          const pruned = prunePatchesByKey(
            patchesByKeyRef.current,
            res,
            selectedFileKeyRef.current,
          );
          if (pruned !== patchesByKeyRef.current) {
            patchesByKeyRef.current = pruned;
            setPatchesByKey(pruned);
          }
        }

        snapshotRef.current = res;
        setSnapshot(res);
        setInitialLoading(false);

        if (res.activeRepo && !selectedRepoRoot) {
          prevQuerySigRef.current = `${conversationId ?? ''}|${res.activeRepo.repoRoot}|${compareRoundId ?? ''}|${compareRoundPoint}`;
          setSelectedRepoRoot(res.activeRepo.repoRoot);
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if (!mountedRef.current || gen !== requestGenRef.current) return;
        if (controller && snapshotAbortRef.current !== controller) return;

        errorStreakRef.current += 1;
        setInitialLoading(false);

        if (err instanceof ApiError && err.status === 401) {
          setAuthError(
            'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
          );
          setLiveStatus('error');
          return;
        }

        const isStale =
          lastOkRef.current > 0 &&
          Date.now() - lastOkRef.current > STALE_THRESHOLD_MS;
        setLiveStatus(isStale ? 'stale' : 'error');
        if (!snapshotRef.current) {
          setActionError(
            err instanceof Error ? err.message : 'Failed to load review snapshot.',
          );
        }
      } finally {
        if (snapshotAbortRef.current === controller) {
          snapshotAbortRef.current = null;
        }
        if (gen === requestGenRef.current) {
          inFlightPollRef.current = false;
          if (mountedRef.current && !authError && !document.hidden) {
            scheduleNextPollRef.current();
          }
        }
      }
    },
    [
      authError,
      cancelAllDiffRequests,
      clearPollTimer,
      compareRoundId,
      compareRoundPoint,
      conversationId,
      selectedRepoRoot,
    ],
  );

  const scheduleNextPoll = useCallback(() => {
    clearPollTimer();
    if (!mountedRef.current || authError || document.hidden) return;
    const delay = computePollDelay();
    pollTimerRef.current = window.setTimeout(() => {
      pollTimerRef.current = null;
      if (!mountedRef.current || document.hidden) return;
      if (
        lastOkRef.current > 0 &&
        Date.now() - lastOkRef.current > STALE_THRESHOLD_MS
      ) {
        setLiveStatus('stale');
      }
      void loadSnapshot();
    }, delay);
  }, [authError, clearPollTimer, computePollDelay, loadSnapshot]);

  useEffect(() => {
    scheduleNextPollRef.current = scheduleNextPoll;
  }, [scheduleNextPoll]);

  // Trigger immediate fresh snapshot when query parameters change, and run adaptive polling.
  useEffect(() => {
    if (authError) return;

    const queryChanged = prevQuerySigRef.current !== querySignature;
    prevQuerySigRef.current = querySignature;

    if (queryChanged || !snapshotRef.current) {
      if (queryChanged) {
        cancelAllDiffRequests(true);
      }
      unchangedStreakRef.current = 0;
      void loadSnapshot({ force: true });
    } else {
      scheduleNextPoll();
    }

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearPollTimer();
      } else {
        unchangedStreakRef.current = 0;
        void loadSnapshot();
      }
    };

    const onWindowBlur = () => {
      windowFocusedRef.current = false;
      if (!inFlightPollRef.current) {
        scheduleNextPoll();
      }
    };

    const onWindowFocus = () => {
      windowFocusedRef.current = true;
      unchangedStreakRef.current = 0;
      void loadSnapshot();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);

    return () => {
      clearPollTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
    };
  }, [
    authError,
    cancelAllDiffRequests,
    clearPollTimer,
    loadSnapshot,
    querySignature,
    scheduleNextPoll,
  ]);

  // Scoped files, contributing commits, and active worker brief for current pivot.
  const scopedView = useMemo(
    () =>
      snapshot
        ? resolveScopedView(snapshot, pivot, selectedScope)
        : { files: [], contributingCommits: [], activeBrief: null, isValid: true },
    [pivot, selectedScope, snapshot],
  );

  // Reset scope cleanly if the selected wave/worker/round disappears on a poll.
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

  const drainDiffQueue = useCallback(() => {
    while (
      diffActiveCountRef.current < MAX_CONCURRENT_DIFFS &&
      diffQueueRef.current.length > 0
    ) {
      const activeSelectedKey = selectedFileKeyRef.current;
      let nextIdx = 0;
      if (activeSelectedKey) {
        const prioritized = diffQueueRef.current.findIndex(
          (item) => item.selectionKey === activeSelectedKey,
        );
        if (prioritized >= 0) {
          nextIdx = prioritized;
        }
      }
      const [task] = diffQueueRef.current.splice(nextIdx, 1);
      if (!task || task.epoch !== diffEpochRef.current) {
        loadingKeysRef.current.delete(task?.patchKey ?? '');
        continue;
      }

      const controller =
        typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) {
        diffAbortControllersRef.current.set(task.patchKey, controller);
      }

      diffActiveCountRef.current += 1;

      fetchFileDiff(
        {
          conversationId,
          repoRoot: task.repoRoot,
          filePath: task.file.path,
          oldPath: task.file.status === 'R' ? task.file.oldPath : undefined,
          status: task.file.status,
          baseSha: task.baseSha,
          headRef: 'HEAD',
          includeUncommitted: true,
          worktreePath: task.file.worktreePath ?? null,
        },
        controller ? { signal: controller.signal } : undefined,
      )
        .then((res) => {
          if (!mountedRef.current || task.epoch !== diffEpochRef.current) {
            return;
          }
          setPatchesByKey((prev) => {
            const next: Record<string, FileDiffResponse | undefined> = {
              ...prev,
              [task.patchKey]: res,
            };
            const keys = Object.keys(next);
            if (keys.length > MAX_PATCH_CACHE_ENTRIES) {
              const currentSnap = snapshotRef.current;
              const selectedKey = selectedFileKeyRef.current;
              let selectedPatchKey: string | null = null;
              if (currentSnap && selectedKey) {
                for (const f of getAllSnapshotFiles(currentSnap)) {
                  if (getFileSelectionKey(f) === selectedKey) {
                    selectedPatchKey = getFilePatchKey(
                      currentSnap.baseRefInfo.baseSha,
                      f,
                    );
                    break;
                  }
                }
              }
              let removed = 0;
              const toRemove = keys.length - MAX_PATCH_CACHE_ENTRIES;
              for (const k of keys) {
                if (removed >= toRemove) break;
                if (k === task.patchKey || k === selectedPatchKey) continue;
                delete next[k];
                removed += 1;
              }
            }
            patchesByKeyRef.current = next;
            return next;
          });
        })
        .catch((err) => {
          if (isAbortError(err)) return;
          if (!mountedRef.current || task.epoch !== diffEpochRef.current) {
            return;
          }
          if (err instanceof ApiError && err.status === 401) {
            setAuthError(
              'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
            );
            return;
          }
          setActionError(
            err instanceof Error
              ? `Failed to load diff for ${task.file.path}: ${err.message}`
              : `Failed to load diff for ${task.file.path}.`,
          );
        })
        .finally(() => {
          diffActiveCountRef.current -= 1;
          if (
            controller &&
            diffAbortControllersRef.current.get(task.patchKey) === controller
          ) {
            diffAbortControllersRef.current.delete(task.patchKey);
          }
          if (task.epoch === diffEpochRef.current) {
            loadingKeysRef.current.delete(task.patchKey);
            if (mountedRef.current) {
              setLoadingKeys((prev) => {
                if (!prev.has(task.patchKey)) return prev;
                const next = new Set(prev);
                next.delete(task.patchKey);
                return next;
              });
            }
          }
          if (mountedRef.current) {
            drainDiffQueue();
          }
        });
    }
  }, [conversationId]);

  const requestPatch = useCallback(
    (file: DiffFileSummary) => {
      const currentSnapshot = snapshotRef.current;
      const repo = currentSnapshot?.activeRepo;
      if (!repo) return;

      const currentBaseSha = currentSnapshot.baseRefInfo.baseSha;
      const patchKey = getFilePatchKey(currentBaseSha, file);
      if (
        patchesByKeyRef.current[patchKey] ||
        loadingKeysRef.current.has(patchKey)
      ) {
        return;
      }

      loadingKeysRef.current.add(patchKey);
      setLoadingKeys((prev) => {
        if (prev.has(patchKey)) return prev;
        const next = new Set(prev);
        next.add(patchKey);
        return next;
      });

      const task: QueuedDiffTask = {
        patchKey,
        selectionKey: getFileSelectionKey(file),
        file,
        repoRoot: repo.repoRoot,
        baseSha: currentBaseSha,
        epoch: diffEpochRef.current,
      };

      if (selectedFileKeyRef.current === task.selectionKey) {
        diffQueueRef.current.unshift(task);
      } else {
        diffQueueRef.current.push(task);
      }
      drainDiffQueue();
    },
    [drainDiffQueue],
  );

  // Eagerly fetch visible non-collapsed diffs strictly within the first MAX_EAGER_FILES.
  useEffect(() => {
    if (!snapshot?.activeRepo) return;
    const files = scopedView.files;
    if (files.length === 0) return;

    if (!shouldUseLazyLoading(files)) {
      for (const file of files.slice(0, MAX_EAGER_FILES)) {
        if (file.isBinary || shouldAutoCollapse(file).collapsed) continue;
        const patchKey = getFilePatchKey(baseSha, file);
        if (patchesByKeyRef.current[patchKey] || loadingKeysRef.current.has(patchKey)) {
          continue;
        }
        requestPatch(file);
      }
    }
  }, [baseSha, requestPatch, scopedView.files, snapshot?.activeRepo]);

  // Always ensure the explicitly selected file loads its patch.
  useEffect(() => {
    if (!selectedFileKey || !snapshot?.activeRepo) return;
    const file = scopedView.files.find(
      (f) => getFileSelectionKey(f) === selectedFileKey,
    );
    if (!file || file.isBinary) return;
    requestPatch(file);
  }, [baseSha, requestPatch, scopedView.files, selectedFileKey, snapshot?.activeRepo]);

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
    async (baseRef: string | null) => {
      if (!activeRepo) return;
      setActionError(null);
      try {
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
        await loadSnapshot({ force: true });
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : 'Failed to update base ref.',
        );
      }
    },
    [activeRepo, loadSnapshot, pivot],
  );

  const handleToggleViewed = useCallback(
    async (file: DiffFileSummary, viewed: boolean) => {
      if (!activeRepo) return;
      setActionError(null);
      try {
        const res = await setFileViewed({
          repoRoot: activeRepo.repoRoot,
          branch: activeRepo.branch,
          filePath: file.path,
          shaOrHash: file.contentHash,
          viewed,
        });
        setSnapshot((prev) =>
          prev ? { ...prev, viewed: res.viewed } : prev,
        );
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : 'Failed to update viewed state.',
        );
      }
    },
    [activeRepo],
  );

  const handleAddComment = useCallback(
    async (input: AddCommentInput) => {
      if (!activeRepo) {
        throw new Error('No active repository selected.');
      }
      const res = await addComment({
        repoRoot: activeRepo.repoRoot,
        branch: activeRepo.branch,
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
        return { ...prev, comments: [...prev.comments, res.comment] };
      });
    },
    [activeRepo],
  );

  const handleUpdateComment = useCallback(
    async (id: string, patch: { body?: string; resolved?: boolean }) => {
      if (!activeRepo) {
        throw new Error('No active repository selected.');
      }
      const res = await updateComment({
        repoRoot: activeRepo.repoRoot,
        branch: activeRepo.branch,
        id,
        ...patch,
      });
      setSnapshot((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          comments: prev.comments.map((c) => (c.id === id ? res.comment : c)),
        };
      });
    },
    [activeRepo],
  );

  const handleDeleteComment = useCallback(
    async (id: string) => {
      if (!activeRepo) {
        throw new Error('No active repository selected.');
      }
      await deleteComment({
        repoRoot: activeRepo.repoRoot,
        branch: activeRepo.branch,
        id,
      });
      setSnapshot((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          comments: prev.comments.filter((c) => c.id !== id),
        };
      });
    },
    [activeRepo],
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
      await loadSnapshot({ force: true });
      return res;
    },
    [activeRepo, conversationId, loadSnapshot],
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
      await loadSnapshot({ force: true });
    },
    [activeRepo, loadSnapshot],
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

  const handleChangeBaseRefCb = useCallback(
    (ref: string | null) => {
      void handleChangeBaseRef(ref);
    },
    [handleChangeBaseRef],
  );

  const handleOpenPlan = useCallback(() => {
    setPlanTargetAnchor(null);
    setPlanOpen(true);
  }, []);

  const handleOpenCloseRound = useCallback(() => {
    setModalMode('reclassify');
    setModalOpen(true);
  }, []);

  const handleOpenSendReview = useCallback(() => {
    setModalMode('send');
    setModalOpen(true);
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
          onChangeBaseRef={handleChangeBaseRefCb}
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
              files={scopedView.files}
              allBranchFiles={allBranchFiles}
              showMissingFileOrphans={snapshot.baseRefInfo.source !== 'round'}
              patchesByKey={patchesByKey}
              loadingKeys={loadingKeys}
              onRequestPatch={requestPatch}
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

        <PlanDrawer
          open={planOpen}
          onClose={() => setPlanOpen(false)}
          artifacts={snapshot.artifacts}
          activeArtifact={activeArtifact}
          content={activeArtifactEntry?.content ?? ''}
          loading={planLoading}
          error={activeArtifactError}
          onRetry={() => void loadPlanArtifact(activeArtifact, true)}
          targetAnchor={planTargetAnchor}
          swarm={snapshot.swarm}
          onSelectArtifact={(name) => {
            setPlanTargetAnchor(null);
            planReqGenRef.current += 1;
            planInFlightNameRef.current = null;
            setActiveArtifact(name);
          }}
        />

        <SendReviewModal
          open={modalOpen && modalMode === 'send'}
          onClose={() => setModalOpen(false)}
          conversationId={conversationId}
          comments={snapshot.comments}
          openRound={snapshot.openRound}
          onSubmitReview={handleSubmitReview}
        />

        <ReclassifyRoundModal
          open={modalOpen && modalMode === 'reclassify'}
          onClose={() => setModalOpen(false)}
          openRound={snapshot.openRound}
          rounds={snapshot.rounds}
          commits={snapshot.commits}
          onCloseOrReclassify={handleCloseOrReclassify}
        />
      </div>
    </DiffWorkerProvider>
  );
}

export default App;
