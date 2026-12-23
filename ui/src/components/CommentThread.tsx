import { useState, type KeyboardEvent } from 'react';
import type { AnchoredComment, CommentSide } from '../api/types';
import styles from './CommentThread.module.css';

export interface CommentThreadData {
  side: CommentSide;
  lineNumber: number;
  comments: AnchoredComment[];
}

export interface CommentThreadProps {
  thread: CommentThreadData;
  onReply: (body: string) => Promise<void> | void;
  onResolveToggle: (id: string, resolved: boolean) => Promise<void> | void;
  onEdit: (id: string, body: string) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
}

function formatRangeBadge(comment: AnchoredComment): string {
  const start = comment.resolvedLineNumber || comment.lineNumber;
  const end =
    comment.resolvedEndLineNumber || comment.endLineNumber || start;
  return end > start ? `L${start}\u2013L${end}` : `L${start}`;
}

function formatOrigRange(comment: AnchoredComment): string {
  const start = comment.lineNumber;
  const end = comment.endLineNumber ?? start;
  return end > start ? `L${start}\u2013L${end}` : `L${start}`;
}

function formatTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  return new Date(ms).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Action failed. Please try again.';
}

export function CommentThread({
  thread,
  onReply,
  onResolveToggle,
  onEdit,
  onDelete,
}: CommentThreadProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [replyExpanded, setReplyExpanded] = useState(false);
  const [replyBusy, setReplyBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allResolved =
    thread.comments.length > 0 && thread.comments.every((c) => c.resolved);

  const startEdit = (comment: AnchoredComment) => {
    setError(null);
    setConfirmDeleteId(null);
    setEditingId(comment.id);
    setEditBody(comment.body);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditBody('');
    setError(null);
  };

  const saveEdit = async (id: string) => {
    const trimmed = editBody.trim();
    if (!trimmed) return;
    setBusyId(id);
    setError(null);
    try {
      await onEdit(id, trimmed);
      setEditingId(null);
      setEditBody('');
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleResolveToggle = async (comment: AnchoredComment) => {
    setBusyId(comment.id);
    setError(null);
    try {
      await onResolveToggle(comment.id, !comment.resolved);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await onDelete(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const submitReply = async () => {
    const trimmed = replyBody.trim();
    if (!trimmed) return;
    setReplyBusy(true);
    setError(null);
    try {
      await onReply(trimmed);
      setReplyBody('');
      setReplyExpanded(false);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setReplyBusy(false);
    }
  };

  const handleEditKeyDown = (
    e: KeyboardEvent<HTMLTextAreaElement>,
    id: string,
  ) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void saveEdit(id);
    }
  };

  const handleReplyKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape' && !replyBody) {
      setReplyExpanded(false);
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submitReply();
    }
  };

  return (
    <div
      className={`${styles.thread} ${allResolved ? styles.threadResolved : ''}`}
      data-thread-side={thread.side}
      data-thread-line={thread.lineNumber}
    >
      <div className={styles.header}>
        <div className={styles.headerMeta}>
          <span
            className={`${styles.sideBadge} ${
              thread.side === 'additions'
                ? styles.sideAdditions
                : styles.sideDeletions
            }`}
          >
            {thread.side === 'additions' ? '+' : '\u2212'}
          </span>
          <span className={styles.lineBadge}>L{thread.lineNumber}</span>
          <span>
            {thread.comments.length === 1
              ? '1 comment'
              : `${thread.comments.length} comments`}
          </span>
          {allResolved ? (
            <span className={styles.resolvedBadge}>Resolved</span>
          ) : null}
        </div>
      </div>

      <div className={styles.commentList}>
        {thread.comments.map((comment) => {
          const isEditing = editingId === comment.id;
          const isBusy = busyId === comment.id;
          const isConfirmingDelete = confirmDeleteId === comment.id;
          const startLine = comment.resolvedLineNumber || comment.lineNumber;
          const endLine =
            comment.resolvedEndLineNumber ||
            comment.endLineNumber ||
            startLine;
          const isRange = endLine > startLine;
          const timeLabel = formatTimestamp(comment.createdAt);

          return (
            <div
              key={comment.id}
              className={`${styles.commentItem} ${
                comment.resolved ? styles.commentItemResolved : ''
              }`}
            >
              <div className={styles.commentMetaRow}>
                <div className={styles.commentMetaLeft}>
                  {isRange || thread.comments.length > 1 ? (
                    <span className={styles.lineBadge}>
                      {formatRangeBadge(comment)}
                    </span>
                  ) : null}
                  {comment.shifted ? (
                    <span
                      className={styles.shiftedBadge}
                      title={`Re-anchored from ${formatOrigRange(comment)}`}
                    >
                      shifted
                    </span>
                  ) : null}
                  {comment.roundId ? (
                    <span className={styles.roundBadge}>{comment.roundId}</span>
                  ) : null}
                  {comment.resolved ? (
                    <span className={styles.resolvedBadge}>Resolved</span>
                  ) : null}
                  {timeLabel ? <span>{timeLabel}</span> : null}
                </div>

                {!isEditing ? (
                  <div className={styles.commentActions}>
                    <button
                      type="button"
                      className={styles.actionBtn}
                      disabled={isBusy}
                      onClick={() => void handleResolveToggle(comment)}
                    >
                      {comment.resolved ? 'Reopen' : 'Resolve'}
                    </button>
                    <button
                      type="button"
                      className={styles.actionBtn}
                      disabled={isBusy}
                      onClick={() => startEdit(comment)}
                    >
                      Edit
                    </button>
                    {isConfirmingDelete ? (
                      <>
                        <button
                          type="button"
                          className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                          disabled={isBusy}
                          onClick={() => void handleDelete(comment.id)}
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          className={styles.actionBtn}
                          disabled={isBusy}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(comment.id)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                ) : null}
              </div>

              {isEditing ? (
                <div className={styles.editBox}>
                  <textarea
                    className={styles.textarea}
                    value={editBody}
                    aria-label="Edit comment"
                    disabled={isBusy}
                    autoFocus
                    onChange={(e) => setEditBody(e.target.value)}
                    onKeyDown={(e) => handleEditKeyDown(e, comment.id)}
                  />
                  <div className={styles.editActions}>
                    <button
                      type="button"
                      className={styles.btn}
                      disabled={isBusy}
                      onClick={cancelEdit}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      disabled={isBusy || !editBody.trim()}
                      onClick={() => void saveEdit(comment.id)}
                    >
                      {isBusy ? 'Saving\u2026' : 'Save'}
                    </button>
                  </div>
                </div>
              ) : (
                <p className={styles.commentBody}>{comment.body}</p>
              )}
            </div>
          );
        })}
      </div>

      <div className={styles.replyBar}>
        {error ? (
          <div className={styles.errorText} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.replyRow}>
          <textarea
            className={styles.replyInput}
            rows={replyExpanded || replyBody.includes('\n') ? 2 : 1}
            placeholder="Reply\u2026"
            aria-label={`Reply on line ${thread.lineNumber}`}
            value={replyBody}
            disabled={replyBusy}
            onFocus={() => setReplyExpanded(true)}
            onChange={(e) => setReplyBody(e.target.value)}
            onKeyDown={handleReplyKeyDown}
          />
          {replyExpanded || replyBody.trim() ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={replyBusy || !replyBody.trim()}
              onClick={() => void submitReply()}
            >
              {replyBusy ? 'Sending\u2026' : 'Reply'}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
