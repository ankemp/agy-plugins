import { useEffect, useMemo, useState } from 'react';
import type { CommitInfo, ReviewRound } from '../api/types';
import { formatRoundStatus, getErrorMessage } from '../lib/format';
import { useRovingTablist } from '../lib/useRovingTablist';
import { useSubmitGuard } from '../lib/useSubmitGuard';
import controls from './controls.module.css';
import { ModalDialog } from './ModalDialog';
import modalStyles from './ModalDialog.module.css';
import styles from './ReclassifyRoundModal.module.css';

const RECLASSIFY_TABS = ['close', 'reclassify'] as const;

export interface ReclassifyRoundModalProps {
  open: boolean;
  onClose: () => void;
  openRound: ReviewRound | null;
  rounds: ReviewRound[];
  commits: CommitInfo[];
  onCloseOrReclassify: (payload: {
    roundId: string;
    action: 'close' | 'reclassify';
    keepShas: string[];
    reclassifyKind?: 'one-off' | 'plan';
    postReviewSha?: string | null;
  }) => Promise<void>;
}

export function ReclassifyRoundModal({
  open,
  onClose,
  openRound,
  rounds,
  commits,
  onCloseOrReclassify,
}: ReclassifyRoundModalProps) {
  const { submitting, submittingRef, run: runSubmit } = useSubmitGuard();
  const [error, setError] = useState<string | null>(null);

  const completedRounds = useMemo(() => rounds.filter((r) => r.status === 'completed'), [rounds]);
  const [reclassifyTab, setReclassifyTab] = useState<'close' | 'reclassify'>('close');
  const { getTabProps } = useRovingTablist({
    ids: RECLASSIFY_TABS,
    activeId: reclassifyTab,
    onSelect: setReclassifyTab,
  });
  const [selectedRoundId, setSelectedRoundId] = useState<string>('');
  const [keptShas, setKeptShas] = useState<Set<string>>(() => new Set());
  const [reclassifyKind, setReclassifyKind] = useState<'one-off' | 'plan'>('one-off');

  const isActiveOpenRound = openRound?.status === 'open' || openRound?.status === 'awaiting_reply';

  const commitsBySha = useMemo(() => {
    const map = new Map<string, CommitInfo>();
    for (const c of commits) {
      map.set(c.sha, c);
    }
    return map;
  }, [commits]);

  const openRoundCandidates = useMemo(() => {
    if (!openRound || !isActiveOpenRound) return [];
    if (!openRound.preReviewSha) return commits;
    const preIdx = commits.findIndex((c) => c.sha === openRound.preReviewSha);
    if (preIdx === -1) return commits;
    return commits.slice(preIdx + 1);
  }, [commits, isActiveOpenRound, openRound]);

  const activeCompletedRound = useMemo(
    () =>
      completedRounds.find((r) => r.roundId === selectedRoundId) ?? completedRounds.at(-1) ?? null,
    [completedRounds, selectedRoundId],
  );

  const completedRoundCommits = useMemo(() => {
    if (!activeCompletedRound) return [];
    const reportedSet = new Set(activeCompletedRound.reportedShas);
    const orderedFromLog = commits.filter((c) => reportedSet.has(c.sha));
    const foundShas = new Set(orderedFromLog.map((c) => c.sha));
    const extras: CommitInfo[] = activeCompletedRound.reportedShas
      .filter((sha) => !foundShas.has(sha))
      .map((sha) => ({
        sha,
        shortSha: sha.slice(0, 7),
        subject: '(commit outside current base range)',
        author: '',
        committedAt: '',
        files: [],
        provenance: {
          kind: 'review-followup',
          task: null,
          wave: null,
          roundId: activeCompletedRound.roundId,
        },
      }));
    return [...orderedFromLog, ...extras];
  }, [activeCompletedRound, commits]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: initialize modal state only when modal opens or open round changes
  useEffect(() => {
    if (!open) return;
    setError(null);
    const initialTab = isActiveOpenRound ? 'close' : 'reclassify';
    setReclassifyTab(initialTab);
    const lastCompleted = completedRounds.at(-1);
    setSelectedRoundId(lastCompleted?.roundId ?? '');
    if (initialTab === 'close') {
      setKeptShas(new Set(openRoundCandidates.map((c) => c.sha)));
    } else if (lastCompleted) {
      setKeptShas(new Set(lastCompleted.reportedShas));
    } else {
      setKeptShas(new Set());
    }
    setReclassifyKind('one-off');
  }, [open, openRound?.roundId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset kept SHAs only when tab, active completed round, or open state changes
  useEffect(() => {
    if (!open) return;
    if (reclassifyTab === 'close') {
      setKeptShas(new Set(openRoundCandidates.map((c) => c.sha)));
    } else if (activeCompletedRound) {
      setKeptShas(new Set(activeCompletedRound.reportedShas));
    }
  }, [reclassifyTab, activeCompletedRound?.roundId, open]);

  if (!open) return null;

  const toggleSha = (sha: string) => {
    setKeptShas((prev) => {
      const next = new Set(prev);
      if (next.has(sha)) next.delete(sha);
      else next.add(sha);
      return next;
    });
  };

  const handleSubmit = () =>
    runSubmit(async () => {
      setError(null);
      try {
        if (reclassifyTab === 'close' && openRound && isActiveOpenRound) {
          const keepShas = openRoundCandidates.filter((c) => keptShas.has(c.sha)).map((c) => c.sha);
          await onCloseOrReclassify({
            roundId: openRound.roundId,
            action: 'close',
            keepShas,
            postReviewSha: keepShas.at(-1) ?? openRound.preReviewSha,
          });
          onClose();
          return;
        }

        if (reclassifyTab === 'reclassify' && activeCompletedRound) {
          const keepShas = completedRoundCommits
            .filter((c) => keptShas.has(c.sha))
            .map((c) => c.sha);
          await onCloseOrReclassify({
            roundId: activeCompletedRound.roundId,
            action: 'reclassify',
            keepShas,
            reclassifyKind,
            postReviewSha: keepShas.at(-1) ?? activeCompletedRound.preReviewSha,
          });
          onClose();
        }
      } catch (err) {
        setError(getErrorMessage(err, 'Failed to update review round.'));
      }
    });

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      title="Close / Reclassify Round"
      ariaLabel="Close or reclassify review round"
      dismissDisabled={submitting}
      dismissDisabledRef={submittingRef}
      subheader={
        isActiveOpenRound && openRound && completedRounds.length > 0 ? (
          <div className={styles.tabs} role="tablist" aria-label="Round action">
            <button
              type="button"
              role="tab"
              aria-selected={reclassifyTab === 'close'}
              className={`${styles.tab} ${reclassifyTab === 'close' ? styles.tabActive : ''}`}
              onClick={() => setReclassifyTab('close')}
              {...getTabProps('close')}
            >
              Close {openRound.roundId} ({formatRoundStatus(openRound.status)})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={reclassifyTab === 'reclassify'}
              className={`${styles.tab} ${reclassifyTab === 'reclassify' ? styles.tabActive : ''}`}
              onClick={() => setReclassifyTab('reclassify')}
              {...getTabProps('reclassify')}
            >
              Reclassify completed round
            </button>
          </div>
        ) : null
      }
      footer={
        <>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnLg}`}
            disabled={submitting}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnLg} ${controls.btnPrimary}`}
            disabled={
              submitting || (reclassifyTab === 'close' ? !isActiveOpenRound : !activeCompletedRound)
            }
            onClick={() => void handleSubmit()}
          >
            {reclassifyTab === 'close' ? 'Close Round' : 'Apply Reclassification'}
          </button>
        </>
      }
    >
      {error ? (
        <div className={modalStyles.errorBox} role="alert">
          {error}
        </div>
      ) : null}

      {reclassifyTab === 'close' && isActiveOpenRound && openRound ? (
        <>
          <div className={modalStyles.section}>
            <span className={modalStyles.label}>
              Closing {openRound.roundId} ({formatRoundStatus(openRound.status)}) — pre-review SHA:{' '}
              <code>{openRound.preReviewSha?.slice(0, 7) ?? 'none'}</code>
            </span>
            <span className={styles.hint}>
              Select commits (oldest-first) that belong to this review round. Unchecked commits
              remain outside this round.
            </span>
          </div>

          {openRoundCandidates.length === 0 ? (
            <div className={modalStyles.emptyState}>
              No new commits after <code>{openRound.preReviewSha?.slice(0, 7) ?? 'HEAD'}</code>.
              Closing will set post-review SHA to pre-review SHA.
            </div>
          ) : (
            <div className={modalStyles.commentList}>
              {openRoundCandidates.map((commit) => (
                <label key={commit.sha} className={modalStyles.commentItem}>
                  <input
                    type="checkbox"
                    className={modalStyles.checkbox}
                    checked={keptShas.has(commit.sha)}
                    onChange={() => toggleSha(commit.sha)}
                  />
                  <div className={modalStyles.itemContent}>
                    <div className={modalStyles.itemMeta}>
                      <code>{commit.shortSha}</code>
                      <span>{commit.author}</span>
                    </div>
                    <div className={modalStyles.itemBody}>{commit.subject}</div>
                  </div>
                </label>
              ))}
            </div>
          )}
        </>
      ) : activeCompletedRound ? (
        <>
          <div className={modalStyles.section}>
            <div className={modalStyles.sectionHeader}>
              <span className={modalStyles.label}>Completed round</span>
              <select
                className={styles.select}
                aria-label="Completed round"
                value={activeCompletedRound.roundId}
                onChange={(e) => setSelectedRoundId(e.target.value)}
              >
                {completedRounds.map((r) => (
                  <option key={r.roundId} value={r.roundId}>
                    {r.roundId} ({r.reportedShas.length} commits)
                  </option>
                ))}
              </select>
            </div>
            <span className={styles.hint}>
              Uncheck any commits that should be reclassified out of {activeCompletedRound.roundId}.
            </span>
          </div>

          {completedRoundCommits.length === 0 ? (
            <div className={modalStyles.emptyState}>
              No commits are currently attributed to {activeCompletedRound.roundId}.
            </div>
          ) : (
            <div className={modalStyles.commentList}>
              {completedRoundCommits.map((commit) => {
                const meta = commitsBySha.get(commit.sha) ?? commit;
                return (
                  <label key={commit.sha} className={modalStyles.commentItem}>
                    <input
                      type="checkbox"
                      className={modalStyles.checkbox}
                      checked={keptShas.has(commit.sha)}
                      onChange={() => toggleSha(commit.sha)}
                    />
                    <div className={modalStyles.itemContent}>
                      <div className={modalStyles.itemMeta}>
                        <code>{meta.shortSha}</code>
                        {meta.author ? <span>{meta.author}</span> : null}
                      </div>
                      <div className={modalStyles.itemBody}>{meta.subject}</div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}

          <div className={modalStyles.section}>
            <span className={modalStyles.label}>Reclassify unchecked commits as</span>
            <div className={styles.radioRow}>
              <label className={styles.radioLabel}>
                <input
                  type="radio"
                  name="reclassifyKind"
                  checked={reclassifyKind === 'one-off'}
                  onChange={() => setReclassifyKind('one-off')}
                />
                <span>One-off / Unplanned</span>
              </label>
              <label className={styles.radioLabel}>
                <input
                  type="radio"
                  name="reclassifyKind"
                  checked={reclassifyKind === 'plan'}
                  onChange={() => setReclassifyKind('plan')}
                />
                <span>Plan</span>
              </label>
            </div>
          </div>
        </>
      ) : (
        <div className={modalStyles.emptyState}>
          No open or completed review rounds available to manage.
        </div>
      )}
    </ModalDialog>
  );
}
