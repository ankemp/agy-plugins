import { memo, type ReactNode } from 'react';
import type {
  BaseRefInfo,
  DiffTheme,
  DiffViewStyle,
  PivotMode,
  RepoInfo,
  ReviewRound,
} from '../api/types';
import { useRovingTablist } from '../lib/useRovingTablist';
import { BaseRefCombobox } from './BaseRefCombobox';
import controls from './controls.module.css';
import styles from './TopBar.module.css';

export interface TopBarProps {
  repos: RepoInfo[];
  activeRepoRoot: string | null;
  onSelectRepo: (repoRoot: string) => void;
  branch: string;
  baseRefInfo: BaseRefInfo | null;
  onChangeBaseRef: (baseRef: string | null) => void | Promise<void>;
  pivot: PivotMode;
  availablePivots: PivotMode[];
  onChangePivot: (pivot: PivotMode) => void;
  pivotTabIdPrefix?: string;
  pivotPanelId?: string;
  viewStyle: DiffViewStyle;
  onChangeViewStyle: (viewStyle: DiffViewStyle) => void;
  theme: DiffTheme;
  onToggleTheme: () => void;
  settingsSlot?: ReactNode;
  openRound: ReviewRound | null;
  unresolvedCount: number;
  planOpen?: boolean;
  onOpenPlan: () => void;
  onOpenCloseRound: () => void;
  onOpenSendReview: () => void;
  liveStatus: 'live' | 'syncing' | 'stale' | 'error';
}

const PIVOT_LABELS: Record<PivotMode, string> = {
  all: 'All',
  turns: 'Turns',
  wave: 'Wave',
  worker: 'Worker',
};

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
  availablePivots,
  onChangePivot,
  pivotTabIdPrefix,
  pivotPanelId,
  viewStyle,
  onChangeViewStyle,
  theme,
  onToggleTheme,
  settingsSlot,
  openRound,
  unresolvedCount,
  planOpen = false,
  onOpenPlan,
  onOpenCloseRound,
  onOpenSendReview,
  liveStatus,
}: TopBarProps) {
  const { getTabProps } = useRovingTablist({
    ids: availablePivots,
    activeId: pivot,
    onSelect: onChangePivot,
    idPrefix: pivotTabIdPrefix,
    panelId: pivotPanelId,
  });
  const activeRepo = repos.find((r) => r.repoRoot === activeRepoRoot) ?? repos[0] ?? null;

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

  return (
    <header className={styles.topBar}>
      <div className={styles.group}>
        <div className={styles.brand}>
          <span
            role="img"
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
          <BaseRefCombobox
            baseRefInfo={baseRefInfo}
            currentBranch={branch}
            onChangeBaseRef={onChangeBaseRef}
          />
        ) : null}
      </div>

      <div className={styles.group}>
        <div className={styles.pivotTabs} role="tablist" aria-label="Review scope pivot">
          {availablePivots.map((id) => {
            const active = pivot === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`${styles.pivotTab} ${active ? styles.pivotTabActive : ''}`}
                onClick={() => onChangePivot(id)}
                {...getTabProps(id)}
              >
                {PIVOT_LABELS[id]}
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.group}>
        {/* biome-ignore lint/a11y/useSemanticElements: segmented control group styled with flexbox div */}
        <div className={controls.segmented} role="group" aria-label="Diff layout">
          <button
            type="button"
            className={`${controls.segmentBtn} ${
              viewStyle === 'split' ? controls.segmentBtnActive : ''
            }`}
            aria-pressed={viewStyle === 'split'}
            onClick={() => onChangeViewStyle('split')}
          >
            Split
          </button>
          <button
            type="button"
            className={`${controls.segmentBtn} ${
              viewStyle === 'unified' ? controls.segmentBtnActive : ''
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

        {settingsSlot}

        <button
          type="button"
          className={`${controls.btn} ${controls.btnMd}`}
          aria-expanded={planOpen}
          onClick={onOpenPlan}
        >
          Plan
        </button>

        {openRound ? (
          <button
            type="button"
            className={`${controls.btn} ${controls.btnMd} ${controls.btnWarning}`}
            onClick={onOpenCloseRound}
          >
            <span className={styles.openDot} aria-hidden="true" />
            <span>
              {openRound.status === 'awaiting_reply'
                ? 'Close Round (Awaiting Reply)'
                : 'Close Round'}
            </span>
          </button>
        ) : null}

        <button
          type="button"
          className={`${controls.btn} ${controls.btnMd} ${controls.btnPrimary}`}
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
