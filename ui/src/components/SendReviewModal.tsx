import { useEffect, useRef, useState } from 'react';
import type {
  CommitInfo,
  ReviewComment,
  ReviewRound,
  RoundMode,
  SendReviewRoundResponse,
} from '../api/types';
import {
  buildRoundMarkdownPreview,
  formatCommentLocation,
  getErrorMessage,
} from '../lib/format';
import { ReclassifyRoundModal } from './ReclassifyRoundModal';
import styles from './SendReviewModal.module.css';

export interface SendReviewModalProps {
  open: boolean;
  onClose: () => void;
  conversationId: string | null;
  comments: ReviewComment[];
  openRound: ReviewRound | null;
  onSubmitReview: (payload: {
    mode: RoundMode;
    commentIds: string[];
    generalNote: string;
  }) => Promise<SendReviewRoundResponse | void | null>;
  // Temporary legacy bridge for App.tsx during Wave 2; removed in Task 8.
  mode?: 'send' | 'reclassify';
  rounds?: ReviewRound[];
  commits?: CommitInfo[];
  onCloseOrReclassify?: (payload: {
    roundId: string;
    action: 'close' | 'reclassify';
    keepShas: string[];
    reclassifyKind?: 'one-off' | 'plan';
    postReviewSha?: string | null;
  }) => Promise<void>;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

export function SendReviewModal(props: SendReviewModalProps) {
  if (props.mode === 'reclassify') {
    return (
      <ReclassifyRoundModal
        open={props.open}
        onClose={props.onClose}
        openRound={props.openRound}
        rounds={props.rounds ?? []}
        commits={props.commits ?? []}
        onCloseOrReclassify={props.onCloseOrReclassify ?? (async () => {})}
      />
    );
  }

  return (
    <SendReviewDialog
      open={props.open}
      onClose={props.onClose}
      conversationId={props.conversationId}
      comments={props.comments}
      onSubmitReview={props.onSubmitReview}
    />
  );
}

interface SendReviewDialogProps {
  open: boolean;
  onClose: () => void;
  conversationId: string | null;
  comments: ReviewComment[];
  onSubmitReview: SendReviewModalProps['onSubmitReview'];
}

function SendReviewDialog({
  open,
  onClose,
  conversationId,
  comments,
  onSubmitReview,
}: SendReviewDialogProps) {
  const [selectedCommentIds, setSelectedCommentIds] = useState<Set<string>>(() => new Set());
  const [showOtherComments, setShowOtherComments] = useState(false);
  const [generalNote, setGeneralNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Initialize draft state only when the modal opens (never reset on background openRound updates).
  useEffect(() => {
    if (!open) return;
    setError(null);
    setToast(null);
    const defaults = comments
      .filter((c) => !c.resolved && c.roundId === null)
      .map((c) => c.id);
    setSelectedCommentIds(new Set(defaults));
    setGeneralNote('');
    setShowOtherComments(false);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Prune deleted/missing comment IDs when comments list changes.
  useEffect(() => {
    if (!open) return;
    const validIds = new Set(comments.map((c) => c.id));
    setSelectedCommentIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [comments, open]);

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

  const unsentUnresolved = comments.filter((c) => !c.resolved && c.roundId === null);
  const otherComments = comments.filter((c) => c.resolved || c.roundId !== null);
  const selectedComments = comments.filter((c) => selectedCommentIds.has(c.id));
  const markdownPreview = buildRoundMarkdownPreview({
    comments: selectedComments,
    generalNote,
  });
  const noConversationTooltip =
    'No active conversation ID is attached to this review session. Open from the AGY Review Board launcher or use Copy Markdown.';

  const toggleComment = (id: string) => {
    setSelectedCommentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSend = async (submitMode: RoundMode) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setError(null);
    setToast(null);
    setSubmitting(true);

    try {
      const orderedIds = selectedComments.map((c) => c.id);
      if (submitMode === 'copy') {
        const res = await onSubmitReview({
          mode: 'copy',
          commentIds: orderedIds,
          generalNote,
        });
        const textToCopy =
          res && typeof res === 'object' && 'markdown' in res && res.markdown
            ? res.markdown
            : markdownPreview;
        const copied = await copyToClipboard(textToCopy);
        const exportedSet = new Set(orderedIds);
        setSelectedCommentIds((prev) => {
          const next = new Set<string>();
          for (const id of prev) {
            if (!exportedSet.has(id)) next.add(id);
          }
          return next;
        });
        setToast(
          copied
            ? 'Copied Markdown to clipboard and exported round.'
            : 'Exported round (clipboard copy unavailable in this browser context).',
        );
        return;
      }

      await onSubmitReview({
        mode: submitMode,
        commentIds: orderedIds,
        generalNote,
      });
      onClose();
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to submit review round.'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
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
        aria-label="Send review"
      >
        <div className={styles.header}>
          <h2 className={styles.title}>Send Review Round</h2>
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

        <div className={styles.body}>
          {error ? <div className={styles.errorBox}>{error}</div> : null}
          {toast ? <div className={styles.toastBox}>{toast}</div> : null}

          {conversationId === null ? (
            <div className={styles.noticeBox}>{noConversationTooltip}</div>
          ) : null}

          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <span className={styles.label}>
                Comments included ({selectedComments.length} selected)
              </span>
              {otherComments.length > 0 ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => setShowOtherComments((v) => !v)}
                >
                  {showOtherComments
                    ? 'Hide resolved / sent'
                    : `Show ${otherComments.length} resolved / sent`}
                </button>
              ) : null}
            </div>

            {unsentUnresolved.length === 0 && !showOtherComments ? (
              <div className={styles.emptyState}>
                No unsent unresolved comments. Add a general note below or include previous
                comments.
              </div>
            ) : (
              <div className={styles.commentList}>
                {unsentUnresolved.map((comment) => (
                  <label key={comment.id} className={styles.commentItem}>
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={selectedCommentIds.has(comment.id)}
                      onChange={() => toggleComment(comment.id)}
                    />
                    <div className={styles.itemContent}>
                      <div className={styles.itemMeta}>
                        <span>{formatCommentLocation(comment)}</span>
                      </div>
                      <div className={styles.itemBody}>{comment.body}</div>
                    </div>
                  </label>
                ))}
                {showOtherComments
                  ? otherComments.map((comment) => (
                      <label key={comment.id} className={styles.commentItem}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={selectedCommentIds.has(comment.id)}
                          onChange={() => toggleComment(comment.id)}
                        />
                        <div className={styles.itemContent}>
                          <div className={styles.itemMeta}>
                            <span>{formatCommentLocation(comment)}</span>
                            {comment.resolved ? <span>[resolved]</span> : null}
                            {comment.roundId ? <span>[{comment.roundId}]</span> : null}
                          </div>
                          <div className={styles.itemBody}>{comment.body}</div>
                        </div>
                      </label>
                    ))
                  : null}
              </div>
            )}
          </div>

          <div className={styles.section}>
            <label className={styles.label} htmlFor="general-review-note">
              General note (optional)
            </label>
            <textarea
              id="general-review-note"
              className={styles.textarea}
              placeholder="Optional overall instructions or summary for this round…"
              value={generalNote}
              onChange={(e) => setGeneralNote(e.target.value)}
            />
          </div>

          <div className={styles.section}>
            <span className={styles.label}>Markdown preview</span>
            <pre className={styles.preview}>{markdownPreview}</pre>
          </div>
        </div>

        <div className={styles.footer}>
          <button
            type="button"
            className={styles.btn}
            disabled={submitting}
            onClick={() => void handleSend('copy')}
          >
            Copy Markdown
          </button>
          <div className={styles.footerGroup}>
            <button
              type="button"
              className={styles.btn}
              disabled={submitting || conversationId === null}
              title={conversationId === null ? noConversationTooltip : undefined}
              onClick={() => void handleSend('plan')}
            >
              Plan Follow-up (/plan)
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={submitting || conversationId === null}
              title={conversationId === null ? noConversationTooltip : undefined}
              onClick={() => void handleSend('quick-fix')}
            >
              Quick Fix (Send to Agent)
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
