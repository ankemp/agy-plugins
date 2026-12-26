import { useEffect, useMemo, useRef, useState } from 'react';
import type { CommitInfo, ReviewRound } from '../api/types';
import { formatRoundStatus, getErrorMessage } from '../lib/format';
import styles from './SendReviewModal.module.css';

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
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const completedRounds = useMemo(() => rounds.filter((r) => r.status === 'completed'), [rounds]);
  const [reclassifyTab, setReclassifyTab] = useState<'close' | 'reclassify'>('close');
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

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingRef.current) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  const toggleSha = (sha: string) => {
    setKeptShas((prev) => {
      const next = new Set(prev);
      if (next.has(sha)) next.delete(sha);
      else next.add(sha);
      return next;
    });
  };

  const handleSubmit = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setError(null);
    setSubmitting(true);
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
        const keepShas = completedRoundCommits.filter((c) => keptShas.has(c.sha)).map((c) => c.sha);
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
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click dismisses modal; Escape key handled at window level
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key dismisses modal at window level
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submittingRef.current) onClose();
      }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Close or reclassify review round"
      >
        <div className={styles.header}>
          <h2 className={styles.title}>Close / Reclassify Round</h2>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            disabled={submitting}
            aria-label="Close modal"
          >
            ×
          </button>
        </div>

        {isActiveOpenRound && openRound && completedRounds.length > 0 ? (
          <div className={styles.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={reclassifyTab === 'close'}
              className={`${styles.tab} ${reclassifyTab === 'close' ? styles.tabActive : ''}`}
              onClick={() => setReclassifyTab('close')}
            >
              Close {openRound.roundId} ({formatRoundStatus(openRound.status)})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={reclassifyTab === 'reclassify'}
              className={`${styles.tab} ${reclassifyTab === 'reclassify' ? styles.tabActive : ''}`}
              onClick={() => setReclassifyTab('reclassify')}
            >
              Reclassify completed round
            </button>
          </div>
        ) : null}

        <div className={styles.body}>
          {error ? <div className={styles.errorBox}>{error}</div> : null}

          {reclassifyTab === 'close' && isActiveOpenRound && openRound ? (
            <>
              <div className={styles.section}>
                <span className={styles.label}>
                  Closing {openRound.roundId} ({formatRoundStatus(openRound.status)}) — pre-review
                  SHA: <code>{openRound.preReviewSha?.slice(0, 7) ?? 'none'}</code>
                </span>
                <span className={styles.hint}>
                  Select commits (oldest-first) that belong to this review round. Unchecked commits
                  remain outside this round.
                </span>
              </div>

              {openRoundCandidates.length === 0 ? (
                <div className={styles.emptyState}>
                  No new commits after <code>{openRound.preReviewSha?.slice(0, 7) ?? 'HEAD'}</code>.
                  Closing will set post-review SHA to pre-review SHA.
                </div>
              ) : (
                <div className={styles.commentList}>
                  {openRoundCandidates.map((commit) => (
                    <label key={commit.sha} className={styles.commentItem}>
                      <input
                        type="checkbox"
                        className={styles.checkbox}
                        checked={keptShas.has(commit.sha)}
                        onChange={() => toggleSha(commit.sha)}
                      />
                      <div className={styles.itemContent}>
                        <div className={styles.itemMeta}>
                          <code>{commit.shortSha}</code>
                          <span>{commit.author}</span>
                        </div>
                        <div className={styles.itemBody}>{commit.subject}</div>
                      </div>
                    </label>
                  ))}
                </div>
              )}
            </>
          ) : activeCompletedRound ? (
            <>
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span className={styles.label}>Completed round</span>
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
                  Uncheck any commits that should be reclassified out of{' '}
                  {activeCompletedRound.roundId}.
                </span>
              </div>

              {completedRoundCommits.length === 0 ? (
                <div className={styles.emptyState}>
                  No commits are currently attributed to {activeCompletedRound.roundId}.
                </div>
              ) : (
                <div className={styles.commentList}>
                  {completedRoundCommits.map((commit) => {
                    const meta = commitsBySha.get(commit.sha) ?? commit;
                    return (
                      <label key={commit.sha} className={styles.commentItem}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={keptShas.has(commit.sha)}
                          onChange={() => toggleSha(commit.sha)}
                        />
                        <div className={styles.itemContent}>
                          <div className={styles.itemMeta}>
                            <code>{meta.shortSha}</code>
                            {meta.author ? <span>{meta.author}</span> : null}
                          </div>
                          <div className={styles.itemBody}>{meta.subject}</div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              <div className={styles.section}>
                <span className={styles.label}>Reclassify unchecked commits as</span>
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
            <div className={styles.emptyState}>
              No open or completed review rounds available to manage.
            </div>
          )}
        </div>

        <div className={styles.footer}>
          <button type="button" className={styles.btn} disabled={submitting} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={
              submitting || (reclassifyTab === 'close' ? !isActiveOpenRound : !activeCompletedRound)
            }
            onClick={() => void handleSubmit()}
          >
            {reclassifyTab === 'close' ? 'Close Round' : 'Apply Reclassification'}
          </button>
        </div>
      </div>
    </div>
  );
}
