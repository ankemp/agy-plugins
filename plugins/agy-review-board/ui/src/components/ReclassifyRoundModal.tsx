import { useEffect, useMemo, useState } from 'react';
import type { CommitInfo, ReviewRound } from '../api/types';
import { formatRoundStatus, getErrorMessage } from '../lib/format';
import { useSubmitGuard } from '../lib/useSubmitGuard';
import controls from './controls.module.css';
import { ModalDialog } from './ModalDialog';
import modalStyles from './ModalDialog.module.css';
import styles from './ReclassifyRoundModal.module.css';

export interface ReclassifyRoundModalProps {
  open: boolean;
  onClose: () => void;
  openRound: ReviewRound | null;
  commits: CommitInfo[];
  onCloseOrReclassify: (payload: {
    roundId: string;
    action: 'close';
    keepShas: string[];
    postReviewSha?: string | null;
  }) => Promise<void>;
}

export function ReclassifyRoundModal({
  open,
  onClose,
  openRound,
  commits,
  onCloseOrReclassify,
}: ReclassifyRoundModalProps) {
  const { submitting, submittingRef, run: runSubmit } = useSubmitGuard();
  const [error, setError] = useState<string | null>(null);
  const [keptShas, setKeptShas] = useState<Set<string>>(() => new Set());

  const isActiveOpenRound = openRound?.status === 'open' || openRound?.status === 'awaiting_reply';

  const openRoundCandidates = useMemo(() => {
    if (!openRound || !isActiveOpenRound) return [];
    if (!openRound.preReviewSha) return commits;
    const preIdx = commits.findIndex((c) => c.sha === openRound.preReviewSha);
    if (preIdx === -1) return commits;
    return commits.slice(preIdx + 1);
  }, [commits, isActiveOpenRound, openRound]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: initialize modal state only when modal opens or open round changes
  useEffect(() => {
    if (!open) return;
    setError(null);
    setKeptShas(new Set(openRoundCandidates.map((c) => c.sha)));
  }, [open, openRound?.roundId]);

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
      if (!openRound || !isActiveOpenRound) return;
      try {
        const keepShas = openRoundCandidates.filter((c) => keptShas.has(c.sha)).map((c) => c.sha);
        await onCloseOrReclassify({
          roundId: openRound.roundId,
          action: 'close',
          keepShas,
          postReviewSha: keepShas.at(-1) ?? openRound.preReviewSha,
        });
        onClose();
      } catch (err) {
        setError(getErrorMessage(err, 'Failed to close review round.'));
      }
    });

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      title="Close Open Round"
      ariaLabel="Close open review round"
      dismissDisabled={submitting}
      dismissDisabledRef={submittingRef}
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
            disabled={submitting || !isActiveOpenRound}
            onClick={() => void handleSubmit()}
          >
            Close Round
          </button>
        </>
      }
    >
      {error ? (
        <div className={modalStyles.errorBox} role="alert">
          {error}
        </div>
      ) : null}

      {isActiveOpenRound && openRound ? (
        <>
          <div className={modalStyles.section}>
            <span className={modalStyles.label}>
              Closing {openRound.roundId} ({formatRoundStatus(openRound.status)}) — pre-review SHA:{' '}
              <code>{openRound.preReviewSha?.slice(0, 7) ?? 'none'}</code>
            </span>
            <span className={styles.hint}>
              Select commits (oldest-first) that belong to this review round. Unchecked commits
              remain outside this round. Closing with 0 commits dismisses the open round.
            </span>
          </div>

          {openRoundCandidates.length === 0 ? (
            <div className={modalStyles.emptyState}>
              No new commits after <code>{openRound.preReviewSha?.slice(0, 7) ?? 'HEAD'}</code>.
              Closing will set post-review SHA to pre-review SHA and clear the open round.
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
                      {commit.author ? <span>{commit.author}</span> : null}
                    </div>
                    <div className={modalStyles.itemBody}>{commit.subject}</div>
                  </div>
                </label>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className={modalStyles.emptyState}>No open review round to close.</div>
      )}
    </ModalDialog>
  );
}
