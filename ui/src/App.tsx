import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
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
  type BoardEntry,
  type CommitInfo,
  type DiffFileSummary,
  type DiffTheme,
  type DiffViewStyle,
  type FileDiffResponse,
  type PivotMode,
  type PlanArtifactName,
  type ReviewSnapshotDataResponse,
  type RoundMode,
  type RoundPoint,
} from './api/types';
import {
  DiffWorkspace,
  type ActiveBriefInfo,
  type AddCommentInput,
} from './components/DiffWorkspace';
import { PlanDrawer } from './components/PlanDrawer';
import {
  ScopeSidebar,
  formatRoundScopeId,
  parseRoundScopeId,
} from './components/ScopeSidebar';
import { SendReviewModal } from './components/SendReviewModal';
import { TopBar } from './components/TopBar';
import {
  MAX_EAGER_FILES,
  shouldAutoCollapse,
  shouldUseLazyLoading,
} from './lib/autoCollapse';

const POLL_INTERVAL_MS = 3000;
const STALE_THRESHOLD_MS = 10000;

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

function filterFilesByCommits(
  allFiles: DiffFileSummary[],
  commits: CommitInfo[],
): DiffFileSummary[] {
  const pathSet = new Set<string>();
  for (const commit of commits) {
    for (const filePath of commit.files) {
      pathSet.add(filePath);
    }
  }
  return allFiles.filter((file) => pathSet.has(file.path));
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

const statusScreenStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flex: '1 1 auto',
  minHeight: '100vh',
  padding: 'var(--space-6)',
  background: 'var(--ui-bg)',
};

const statusCardStyle: CSSProperties = {
  width: '100%',
  maxWidth: '520px',
  padding: 'var(--space-6)',
  borderRadius: 'var(--r-xl)',
  border: '1px solid var(--ui-border)',
  background: 'var(--ui-surface)',
  boxShadow: 'var(--shadow-md)',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--space-3)',
};

const statusTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--text-lg)',
  fontWeight: 600,
  color: 'var(--ui-fg)',
};

const statusTextStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--text-sm)',
  color: 'var(--ui-fg-2)',
  lineHeight: 1.55,
};

const statusCodeStyle: CSSProperties = {
  fontFamily: 'var(--ui-mono)',
  fontSize: 'var(--text-xs)',
  background: 'var(--ui-surface-alt)',
  border: '1px solid var(--ui-border-subtle)',
  borderRadius: 'var(--r-sm)',
  padding: '2px 6px',
};

const bannerErrorStyle: CSSProperties = {
  marginBottom: 'var(--space-3)',
  padding: 'var(--space-2) var(--space-3)',
  borderRadius: 'var(--r-md)',
  border: '1px solid var(--ui-danger)',
  background: 'var(--ui-danger-soft)',
  color: 'var(--ui-danger)',
  fontSize: 'var(--text-xs)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 'var(--space-3)',
};

const bannerNoticeStyle: CSSProperties = {
  marginBottom: 'var(--space-3)',
  padding: 'var(--space-2) var(--space-3)',
  borderRadius: 'var(--r-md)',
  border: '1px solid var(--ui-success)',
  background: 'var(--ui-success-soft)',
  color: 'var(--ui-success)',
  fontSize: 'var(--text-xs)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 'var(--space-3)',
};

const bannerDismissStyle: CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: 'inherit',
  fontWeight: 600,
  padding: '0 4px',
};

export function App() {
  const [initialAuth] = useState(() => initAuthFromUrl());
  const conversationId = initialAuth.conversationId;

  const [selectedRepoRoot, setSelectedRepoRoot] = useState<string | null>(
    initialAuth.repoRoot,
  );
  const [authError, setAuthError] = useState<string | null>(() =>
    initialAuth.hasToken
      ? null
      : 'Missing session token. Reopen Review Board from the Antigravity AUX_PANE launcher.',
  );

  const [theme, setTheme] = useState<DiffTheme>(detectInitialTheme);
  const [viewStyle, setViewStyle] = useState<DiffViewStyle>('split');
  const [pivot, setPivot] = useState<PivotMode>('all');
  const [selectedScopeId, setSelectedScopeId] = useState<string | null>(null);
  const [compareRoundId, setCompareRoundId] = useState<string | null>(null);
  const [compareRoundPoint, setCompareRoundPoint] = useState<RoundPoint>('post');

  const [snapshot, setSnapshot] = useState<ReviewSnapshotDataResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState<boolean>(
    initialAuth.hasToken,
  );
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
  const [planLoading, setPlanLoading] = useState(false);
  const [planTargetAnchor, setPlanTargetAnchor] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'send' | 'reclassify'>('send');

  // Refs for polling stability and avoiding stale closures / race conditions.
  const etagRef = useRef<string | undefined>(undefined);
  const sinceSeqRef = useRef<number>(0);
  const boardEntriesRef = useRef<Map<number, BoardEntry>>(new Map());
  const lastOkRef = useRef<number>(0);
  const requestGenRef = useRef<number>(0);
  const inFlightPollRef = useRef<boolean>(false);
  const patchesByKeyRef = useRef<Record<string, FileDiffResponse | undefined>>({});
  const loadingKeysRef = useRef<Set<string>>(new Set());
  const snapshotRef = useRef<ReviewSnapshotDataResponse | null>(null);

  useEffect(() => {
    patchesByKeyRef.current = patchesByKey;
  }, [patchesByKey]);

  useEffect(() => {
    loadingKeysRef.current = loadingKeys;
  }, [loadingKeys]);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const querySignature = `${conversationId ?? ''}|${selectedRepoRoot ?? ''}|${compareRoundId ?? ''}|${compareRoundPoint}`;
  const prevQuerySigRef = useRef<string>(querySignature);

  const loadSnapshot = useCallback(
    async (opts?: { force?: boolean }) => {
      if (authError) return;
      if (opts?.force !== true && inFlightPollRef.current) return;

      const gen = opts?.force ? requestGenRef.current + 1 : requestGenRef.current;
      if (opts?.force) {
        requestGenRef.current = gen;
        etagRef.current = undefined;
      }

      inFlightPollRef.current = true;
      if (!snapshotRef.current) {
        setLiveStatus('syncing');
      }

      try {
        const res = await fetchSnapshot({
          conversationId,
          repoRoot: selectedRepoRoot,
          compareRoundId,
          compareRoundPoint: compareRoundId ? compareRoundPoint : undefined,
          sinceSeq: sinceSeqRef.current > 0 ? sinceSeqRef.current : undefined,
          etag: opts?.force ? undefined : etagRef.current,
        });

        if (gen !== requestGenRef.current) return;

        lastOkRef.current = Date.now();
        etagRef.current = res.etag;
        setLiveStatus('live');

        if (res.unchanged) {
          return;
        }

        if (res.latestSeq > sinceSeqRef.current) {
          sinceSeqRef.current = res.latestSeq;
        }
        if (res.deltaEntries.length > 0) {
          for (const entry of res.deltaEntries) {
            boardEntriesRef.current.set(entry.seq, entry);
          }
        }

        setSnapshot(res);
        setInitialLoading(false);

        if (res.activeRepo && !selectedRepoRoot) {
          setSelectedRepoRoot(res.activeRepo.repoRoot);
        }
      } catch (err) {
        if (gen !== requestGenRef.current) return;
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
        if (gen === requestGenRef.current) {
          inFlightPollRef.current = false;
        }
      }
    },
    [authError, compareRoundId, compareRoundPoint, conversationId, selectedRepoRoot],
  );

  // Trigger immediate fresh snapshot when query parameters change, and run 3s polling.
  useEffect(() => {
    if (authError) return;

    const queryChanged = prevQuerySigRef.current !== querySignature;
    prevQuerySigRef.current = querySignature;

    void loadSnapshot({ force: queryChanged || !snapshotRef.current });

    const intervalId = window.setInterval(() => {
      if (document.hidden) return;
      if (
        lastOkRef.current > 0 &&
        Date.now() - lastOkRef.current > STALE_THRESHOLD_MS
      ) {
        setLiveStatus('stale');
      }
      void loadSnapshot();
    }, POLL_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (!document.hidden) {
        void loadSnapshot();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [authError, loadSnapshot, querySignature]);

  // Scoped files, contributing commits, and active worker brief for current pivot.
  const scopedView = useMemo((): {
    files: DiffFileSummary[];
    contributingCommits: CommitInfo[];
    activeBrief: ActiveBriefInfo | null;
  } => {
    if (!snapshot) {
      return { files: [], contributingCommits: [], activeBrief: null };
    }

    if (pivot === 'all' || pivot === 'round' || !selectedScopeId) {
      return {
        files: snapshot.files,
        contributingCommits: [],
        activeBrief: null,
      };
    }

    if (pivot === 'wave') {
      const commits =
        selectedScopeId === '__unassigned__'
          ? snapshot.commits.filter((c) => !c.provenance.wave)
          : snapshot.commits.filter((c) => c.provenance.wave === selectedScopeId);
      return {
        files: filterFilesByCommits(snapshot.files, commits),
        contributingCommits: commits,
        activeBrief: null,
      };
    }

    if (pivot === 'worker') {
      const commits = snapshot.commits.filter(
        (c) => c.provenance.task === selectedScopeId,
      );
      const wt = snapshot.worktrees.find(
        (w) => w.workerName === selectedScopeId,
      );
      let files: DiffFileSummary[];
      if (wt && wt.files.length > 0 && commits.length === 0) {
        files = wt.files;
      } else {
        const landed = filterFilesByCommits(snapshot.files, commits);
        files = wt && wt.files.length > 0 ? [...wt.files, ...landed] : landed;
      }
      const brief = snapshot.swarm?.briefs?.[selectedScopeId];
      return {
        files,
        contributingCommits: commits,
        activeBrief: brief
          ? {
              workerName: selectedScopeId,
              text: brief.text,
              seq: brief.seq,
              time: brief.time,
            }
          : null,
      };
    }

    // pivot === 'provenance'
    if (selectedScopeId === 'uncommitted') {
      return {
        files: snapshot.files.filter((f) => f.hasUncommitted),
        contributingCommits: [],
        activeBrief: null,
      };
    }
    const commits = snapshot.commits.filter(
      (c) => c.provenance.kind === selectedScopeId,
    );
    return {
      files: filterFilesByCommits(snapshot.files, commits),
      contributingCommits: commits,
      activeBrief: null,
    };
  }, [pivot, selectedScopeId, snapshot]);

  const baseSha = snapshot?.baseRefInfo.baseSha ?? null;
  const activeRepo = snapshot?.activeRepo ?? null;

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

      setLoadingKeys((prev) => {
        if (prev.has(patchKey)) return prev;
        const next = new Set(prev);
        next.add(patchKey);
        return next;
      });

      fetchFileDiff({
        conversationId,
        repoRoot: repo.repoRoot,
        filePath: file.path,
        baseSha: currentBaseSha,
        headRef: 'HEAD',
        includeUncommitted: true,
        worktreePath: file.worktreePath ?? null,
      })
        .then((res) => {
          setPatchesByKey((prev) => ({ ...prev, [patchKey]: res }));
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 401) {
            setAuthError(
              'Session expired or unauthorized (401). Reopen Review Board from the Antigravity AUX_PANE launcher.',
            );
            return;
          }
          setActionError(
            err instanceof Error
              ? `Failed to load diff for ${file.path}: ${err.message}`
              : `Failed to load diff for ${file.path}.`,
          );
        })
        .finally(() => {
          setLoadingKeys((prev) => {
            if (!prev.has(patchKey)) return prev;
            const next = new Set(prev);
            next.delete(patchKey);
            return next;
          });
        });
    },
    [conversationId],
  );

  // Eagerly fetch visible non-collapsed diffs when below the lazy-loading threshold.
  useEffect(() => {
    if (!snapshot?.activeRepo) return;
    const files = scopedView.files;
    if (files.length === 0) return;

    if (!shouldUseLazyLoading(files)) {
      let requested = 0;
      for (const file of files) {
        if (requested >= MAX_EAGER_FILES) break;
        if (file.isBinary || shouldAutoCollapse(file).collapsed) continue;
        const patchKey = getFilePatchKey(baseSha, file);
        if (patchesByKeyRef.current[patchKey] || loadingKeysRef.current.has(patchKey)) {
          continue;
        }
        requestPatch(file);
        requested += 1;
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
    async (name: PlanArtifactName) => {
      if (!conversationId) return;
      setPlanLoading(true);
      try {
        const res = await fetchPlanArtifact({ conversationId, name });
        setPlanContentByName((prev) => ({
          ...prev,
          [name]: { content: res.content, mtimeMs: res.mtimeMs },
        }));
      } catch (err) {
        setActionError(
          err instanceof Error
            ? `Failed to load ${name}: ${err.message}`
            : `Failed to load ${name}.`,
        );
      } finally {
        setPlanLoading(false);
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
    if (planContentByName[targetName]) return;
    void loadPlanArtifact(targetName);
  }, [activeArtifact, conversationId, loadPlanArtifact, planContentByName, planOpen, snapshot]);

  // Handlers
  const handleSelectRepo = useCallback((repoRoot: string) => {
    setSelectedRepoRoot(repoRoot);
    setSelectedScopeId(null);
    setSelectedFileKey(null);
    setCompareRoundId(null);
    setPivot('all');
  }, []);

  const handleChangePivot = useCallback((nextPivot: PivotMode) => {
    setPivot(nextPivot);
    if (nextPivot !== 'round') {
      setCompareRoundId(null);
      setSelectedScopeId(null);
    } else if (compareRoundId) {
      setSelectedScopeId(formatRoundScopeId(compareRoundId, compareRoundPoint));
    } else {
      setSelectedScopeId(null);
    }
  }, [compareRoundId, compareRoundPoint]);

  const handleSelectScope = useCallback(
    (scopeId: string | null) => {
      if (pivot === 'round') {
        const parsed = parseRoundScopeId(scopeId);
        if (!parsed) {
          setCompareRoundId(null);
          setSelectedScopeId(null);
          return;
        }
        const round = snapshotRef.current?.rounds.find(
          (r) => r.roundId === parsed.roundId,
        );
        const point: RoundPoint =
          parsed.point ?? (round?.postReviewSha ? 'post' : 'pre');
        setCompareRoundId(parsed.roundId);
        setCompareRoundPoint(point);
        setSelectedScopeId(formatRoundScopeId(parsed.roundId, point));
        return;
      }
      setSelectedScopeId(scopeId);
    },
    [pivot],
  );

  const handleSelectCompareRound = useCallback((roundId: string | null) => {
    if (!roundId) {
      setCompareRoundId(null);
      setSelectedScopeId(null);
      return;
    }
    const round = snapshotRef.current?.rounds.find((r) => r.roundId === roundId);
    const point: RoundPoint = round?.postReviewSha ? 'post' : 'pre';
    setCompareRoundId(roundId);
    setCompareRoundPoint(point);
    setSelectedScopeId(formatRoundScopeId(roundId, point));
  }, []);

  const handleChangeCompareRoundPoint = useCallback(
    (point: RoundPoint) => {
      setCompareRoundPoint(point);
      if (compareRoundId) {
        setSelectedScopeId(formatRoundScopeId(compareRoundId, point));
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
          setSelectedScopeId(null);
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
    }) => {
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

  // Global keyboard shortcuts: ] / [ next/prev file, v toggle viewed, p toggle plan drawer.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (modalOpen) return;
      if (isEditableElement(e.target)) return;

      const files = scopedView.files;

      if (e.key === ']') {
        if (files.length === 0) return;
        e.preventDefault();
        const curIdx = selectedFileKey
          ? files.findIndex((f) => getFileSelectionKey(f) === selectedFileKey)
          : -1;
        const nextIdx = curIdx < 0 ? 0 : Math.min(curIdx + 1, files.length - 1);
        setSelectedFileKey(getFileSelectionKey(files[nextIdx]));
        return;
      }

      if (e.key === '[') {
        if (files.length === 0) return;
        e.preventDefault();
        const curIdx = selectedFileKey
          ? files.findIndex((f) => getFileSelectionKey(f) === selectedFileKey)
          : files.length;
        const prevIdx =
          curIdx >= files.length ? files.length - 1 : Math.max(curIdx - 1, 0);
        setSelectedFileKey(getFileSelectionKey(files[prevIdx]));
        return;
      }

      if (e.key === 'v') {
        if (!selectedFileKey || !snapshot) return;
        const target = files.find(
          (f) => getFileSelectionKey(f) === selectedFileKey,
        );
        if (!target) return;
        e.preventDefault();
        const isCurrentlyViewed =
          snapshot.viewed[target.path]?.shaOrHash === target.contentHash;
        void handleToggleViewed(target, !isCurrentlyViewed);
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
  }, [handleToggleViewed, modalOpen, scopedView.files, selectedFileKey, snapshot]);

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
      <div style={statusScreenStyle}>
        <div style={statusCardStyle} role="alert">
          <h1 style={statusTitleStyle}>AGY Review Board</h1>
          <p style={statusTextStyle}>{authError}</p>
          <p style={statusTextStyle}>
            Open the plugin side pane via{' '}
            <code style={statusCodeStyle}>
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
      <div style={statusScreenStyle}>
        <div style={statusCardStyle} aria-live="polite" aria-busy="true">
          <h1 style={statusTitleStyle}>Loading Review Board…</h1>
          <p style={statusTextStyle}>
            {actionError ?? 'Fetching repository snapshot and Swarm context.'}
          </p>
        </div>
      </div>
    );
  }

  // No Git repo detected
  if (!snapshot.activeRepo) {
    return (
      <div style={statusScreenStyle}>
        <div style={statusCardStyle}>
          <h1 style={statusTitleStyle}>No Git Repository Detected</h1>
          <p style={statusTextStyle}>
            AGY Review Board could not find a Git repository in the active
            Antigravity workspace.
          </p>
          <p style={statusTextStyle}>
            Open a workspace containing a Git repository, then reopen this view
            from the{' '}
            <code style={statusCodeStyle}>
              sidecar://agy-review-board/review/
            </code>{' '}
            launcher in the Antigravity <strong>AUX_PANE</strong>.
          </p>
        </div>
      </div>
    );
  }

  const activeArtifactEntry = planContentByName[activeArtifact];

  return (
    <div className="app-shell">
      <TopBar
        repos={snapshot.repos}
        activeRepoRoot={snapshot.activeRepo.repoRoot}
        onSelectRepo={handleSelectRepo}
        branch={snapshot.activeRepo.branch}
        baseRefInfo={snapshot.baseRefInfo}
        onChangeBaseRef={(ref) => void handleChangeBaseRef(ref)}
        pivot={pivot}
        onChangePivot={handleChangePivot}
        viewStyle={viewStyle}
        onChangeViewStyle={setViewStyle}
        theme={theme}
        onToggleTheme={() =>
          setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))
        }
        rounds={snapshot.rounds}
        compareRoundId={compareRoundId}
        compareRoundPoint={compareRoundPoint}
        onSelectCompareRound={handleSelectCompareRound}
        onChangeCompareRoundPoint={handleChangeCompareRoundPoint}
        openRound={snapshot.openRound}
        unresolvedCount={unresolvedCount}
        onOpenPlan={() => {
          setPlanTargetAnchor(null);
          setPlanOpen(true);
        }}
        onOpenCloseRound={() => {
          setModalMode('reclassify');
          setModalOpen(true);
        }}
        onOpenSendReview={() => {
          setModalMode('send');
          setModalOpen(true);
        }}
        liveStatus={liveStatus}
      />

      <div className="app-body">
        <ScopeSidebar
          pivot={pivot}
          snapshot={snapshot}
          selectedScopeId={selectedScopeId}
          onSelectScope={handleSelectScope}
          selectedFileKey={selectedFileKey}
          onSelectFile={setSelectedFileKey}
          onToggleViewed={(file, viewed) => void handleToggleViewed(file, viewed)}
          onJumpToPlanSection={handleJumpToPlan}
        />

        <main className="app-main">
          {actionError ? (
            <div style={bannerErrorStyle} role="alert">
              <span>{actionError}</span>
              <button
                type="button"
                style={bannerDismissStyle}
                aria-label="Dismiss error"
                onClick={() => setActionError(null)}
              >
                ×
              </button>
            </div>
          ) : null}

          {actionNotice ? (
            <div style={bannerNoticeStyle} role="status">
              <span>{actionNotice}</span>
              <button
                type="button"
                style={bannerDismissStyle}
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
            patchesByKey={patchesByKey}
            loadingKeys={loadingKeys}
            onRequestPatch={requestPatch}
            viewStyle={viewStyle}
            theme={theme}
            comments={snapshot.comments}
            viewedMap={snapshot.viewed}
            onToggleViewed={(file, viewed) =>
              void handleToggleViewed(file, viewed)
            }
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
        targetAnchor={planTargetAnchor}
        swarm={snapshot.swarm}
        onSelectArtifact={(name) => {
          setPlanTargetAnchor(null);
          setActiveArtifact(name);
        }}
      />

      <SendReviewModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        mode={modalMode}
        conversationId={conversationId}
        comments={snapshot.comments}
        openRound={snapshot.openRound}
        rounds={snapshot.rounds}
        commits={snapshot.commits}
        onSubmitReview={handleSubmitReview}
        onCloseOrReclassify={handleCloseOrReclassify}
      />
    </div>
  );
}

export default App;
