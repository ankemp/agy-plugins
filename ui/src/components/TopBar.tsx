import { memo } from 'react';
import type {
  BaseRefInfo,
  DiffTheme,
  DiffViewStyle,
  PivotMode,
  RepoInfo,
  ReviewRound,
  RoundPoint,
} from '../api/types';
import { formatRoundStatus } from '../lib/format';
import styles from './TopBar.module.css';

export interface TopBarProps {
  repos: RepoInfo[];
  activeRepoRoot: string | null;
  onSelectRepo: (repoRoot: string) => void;
  branch: string;
  baseRefInfo: BaseRefInfo | null;
  onChangeBaseRef: (baseRef: string | null) => void;
  pivot: PivotMode;
  onChangePivot: (pivot: PivotMode) => void;
  viewStyle: DiffViewStyle;
  onChangeViewStyle: (viewStyle: DiffViewStyle) => void;
  theme: DiffTheme;
  onToggleTheme: () => void;
  rounds: ReviewRound[];
  compareRoundId: string | null;
  compareRoundPoint: RoundPoint;
  onSelectCompareRound: (roundId: string | null) => void;
  onChangeCompareRoundPoint: (point: RoundPoint) => void;
  openRound: ReviewRound | null;
  unresolvedCount: number;
  onOpenPlan: () => void;
  onOpenCloseRound: () => void;
  onOpenSendReview: () => void;
  liveStatus: 'live' | 'syncing' | 'stale' | 'error';
}

const PIVOT_OPTIONS: Array<{ id: PivotMode; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'wave', label: 'Wave' },
  { id: 'worker', label: 'Worker' },
  { id: 'provenance', label: 'Provenance' },
  { id: 'round', label: 'Round' },
];

const LIVE_LABELS: Record<TopBarProps['liveStatus'], string> = {
  live: 'Live sync active',
  syncing: 'Syncing snapshot',
  stale: 'Connection stale',
  error: 'Sync error',
};

export const TopBar = memo(function TopBar({
  repos,
  activeRepoRoot,
  onSelectRepo,
  branch,
  baseRefInfo,
  onChangeBaseRef,
  pivot,
  onChangePivot,
  viewStyle,
  onChangeViewStyle,
  theme,
  onToggleTheme,
  rounds,
  compareRoundId,
  compareRoundPoint,
  onSelectCompareRound,
  onChangeCompareRoundPoint,
  openRound,
  unresolvedCount,
  onOpenPlan,
  onOpenCloseRound,
  onOpenSendReview,
  liveStatus,
}: TopBarProps) {
  const activeRepo = repos.find((r) => r.repoRoot === activeRepoRoot) ?? repos[0] ?? null;
  const hasCompletedRounds = rounds.some((r) => r.status === 'completed');
  const showCloseOrReclassify = Boolean(openRound || hasCompletedRounds);

  const availableRefs = Array.from(
    new Set([
      ...(baseRefInfo?.availableRefs ?? []),
      ...(baseRefInfo && baseRefInfo.source !== 'round' && baseRefInfo.baseRef
        ? [baseRefInfo.baseRef]
        : []),
    ]),
  );

  const selectedBaseValue =
    baseRefInfo?.source === 'override' ? baseRefInfo.baseRef : '';

  const liveDotClass = [
    styles.liveDot,
    liveStatus === 'live'
      ? styles.liveDotLive
      : liveStatus === 'syncing'
        ? styles.liveDotSyncing
        : liveStatus === 'stale'
          ? styles.liveDotStale
          : styles.liveDotError,
  ].join(' ');

  const selectedRound = rounds.find((r) => r.roundId === compareRoundId) ?? null;

  return (
    <header className={styles.topBar}>
      <div className={styles.group}>
        <div className={styles.brand}>
          <span
            className={liveDotClass}
            title={LIVE_LABELS[liveStatus]}
            aria-label={LIVE_LABELS[liveStatus]}
          />
          <span>Review Board</span>
        </div>

        <span className={styles.divider} aria-hidden="true" />

        {repos.length > 1 ? (
          <select
            className={styles.select}
            aria-label="Repository"
            value={activeRepoRoot ?? activeRepo?.repoRoot ?? ''}
            onChange={(e) => onSelectRepo(e.target.value)}
          >
            {repos.map((repo) => (
              <option key={repo.repoRoot} value={repo.repoRoot}>
                {repo.name}
              </option>
            ))}
          </select>
        ) : activeRepo ? (
          <span className={styles.repoName} title={activeRepo.repoRoot}>
            {activeRepo.name}
          </span>
        ) : null}

        {branch ? (
          <span className={styles.branchBadge} title={branch}>
            {branch}
          </span>
        ) : null}

        {baseRefInfo ? (
          <label className={styles.baseControl}>
            <span>vs</span>
            <select
              className={styles.select}
              aria-label="Base ref"
              value={selectedBaseValue}
              onChange={(e) => onChangeBaseRef(e.target.value || null)}
            >
              <option value="">
                Auto ({baseRefInfo.baseRef || 'merge-base'})
              </option>
              {availableRefs.map((ref) => (
                <option key={ref} value={ref}>
                  {ref}
                </option>
              ))}
            </select>
            <span className={styles.sourceTag} title={`Base ref source: ${baseRefInfo.source}`}>
              {baseRefInfo.source}
            </span>
          </label>
        ) : null}
      </div>

      <div className={styles.group}>
        <div className={styles.pivotTabs} role="tablist" aria-label="Review scope pivot">
          {PIVOT_OPTIONS.map((opt) => {
            const active = pivot === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`${styles.pivotTab} ${active ? styles.pivotTabActive : ''}`}
                onClick={() => onChangePivot(opt.id)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {pivot === 'round' && rounds.length > 0 ? (
          <div className={styles.roundControls}>
            <select
              className={styles.select}
              aria-label="Compare against round"
              value={compareRoundId ?? ''}
              onChange={(e) => onSelectCompareRound(e.target.value || null)}
            >
              <option value="">Select round…</option>
              {rounds.map((r) => (
                <option key={r.roundId} value={r.roundId}>
                  {r.roundId} ({formatRoundStatus(r.status)})
                </option>
              ))}
            </select>
            {selectedRound ? (
              <div className={styles.segmented} role="group" aria-label="Round comparison point">
                <button
                  type="button"
                  className={`${styles.segmentBtn} ${
                    compareRoundPoint === 'post' ? styles.segmentBtnActive : ''
                  }`}
                  disabled={!selectedRound.postReviewSha}
                  onClick={() => onChangeCompareRoundPoint('post')}
                >
                  post
                </button>
                <button
                  type="button"
                  className={`${styles.segmentBtn} ${
                    compareRoundPoint === 'pre' ? styles.segmentBtnActive : ''
                  }`}
                  disabled={!selectedRound.preReviewSha}
                  onClick={() => onChangeCompareRoundPoint('pre')}
                >
                  pre
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className={styles.group}>
        <div className={styles.segmented} role="group" aria-label="Diff layout">
          <button
            type="button"
            className={`${styles.segmentBtn} ${
              viewStyle === 'split' ? styles.segmentBtnActive : ''
            }`}
            aria-pressed={viewStyle === 'split'}
            onClick={() => onChangeViewStyle('split')}
          >
            Split
          </button>
          <button
            type="button"
            className={`${styles.segmentBtn} ${
              viewStyle === 'unified' ? styles.segmentBtnActive : ''
            }`}
            aria-pressed={viewStyle === 'unified'}
            onClick={() => onChangeViewStyle('unified')}
          >
            Unified
          </button>
        </div>

        <button
          type="button"
          className={styles.iconBtn}
          onClick={onToggleTheme}
          title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          {theme === 'dark' ? '☀' : '☾'}
        </button>

        <button type="button" className={styles.btn} onClick={onOpenPlan}>
          Plan
        </button>

        {showCloseOrReclassify ? (
          <button
            type="button"
            className={`${styles.btn} ${openRound ? styles.btnWarning : ''}`}
            onClick={onOpenCloseRound}
          >
            {openRound ? <span className={styles.openDot} aria-hidden="true" /> : null}
            <span>
              {openRound
                ? openRound.status === 'awaiting_reply'
                  ? 'Close Round (Awaiting Reply)'
                  : 'Close Round'
                : 'Reclassify Round'}
            </span>
          </button>
        ) : null}

        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          onClick={onOpenSendReview}
        >
          <span>Send Review</span>
          {unresolvedCount > 0 ? (
            <span className={styles.countBadge}>{unresolvedCount}</span>
          ) : null}
        </button>
      </div>
    </header>
  );
});
