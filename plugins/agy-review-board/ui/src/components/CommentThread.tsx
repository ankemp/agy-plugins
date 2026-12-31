import { useState, type KeyboardEvent } from 'react';
import type { AnchoredComment, CommentSide, ReviewComment, TriageAction } from '../api/types';
import {
  formatShortTimestamp,
  getErrorMessage,
  isProposedComment,
  isRoundEligibleComment,
} from '../lib/format';
import { CommentItem } from './CommentItem';
import commentStyles from './commentPrimitives.module.css';
import styles from './CommentThread.module.css';
import controls from './controls.module.css';

export interface CommentThreadData {
  side: CommentSide;
  lineNumber: number;
  comments: AnchoredComment[];
}

export interface CommentThreadProps {
  thread: CommentThreadData;
  repliesByParentId?: ReadonlyMap<string, ReviewComment[]>;
  hideSideBadge?: boolean;
  highlightedCommentId?: string | null;
  onReply: (body: string) => Promise<void> | void;
  onResolveToggle: (id: string, resolved: boolean) => Promise<void> | void;
  onEdit: (id: string, body: string) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
  onTriage?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
}

function formatRangeBadge(comment: AnchoredComment): string {
  const start = comment.resolvedLineNumber || comment.lineNumber;
  const end = comment.resolvedEndLineNumber || comment.endLineNumber || start;
  return end > start ? `L${start}\u2013L${end}` : `L${start}`;
}

function formatOrigRange(comment: AnchoredComment): string {
  const start = comment.lineNumber;
  const end = comment.endLineNumber ?? start;
  return end > start ? `L${start}\u2013L${end}` : `L${start}`;
}

export function CommentThread({
  thread,
  repliesByParentId,
  hideSideBadge = false,
  highlightedCommentId = null,
  onReply,
  onResolveToggle,
  onEdit,
  onDelete,
  onTriage,
}: CommentThreadProps) {
  const [replyBody, setReplyBody] = useState('');
  const [replyExpanded, setReplyExpanded] = useState(false);
  const [replyBusy, setReplyBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const eligible = thread.comments.filter(isRoundEligibleComment);
  const allResolved =
    eligible.length > 0 &&
    !thread.comments.some(isProposedComment) &&
    eligible.every((c) => c.resolved);
  const allAgentResolved = allResolved && eligible.every((c) => c.resolvedBy === 'agent');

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
          {!hideSideBadge ? (
            <span
              className={`${styles.sideBadge} ${
                thread.side === 'additions' ? styles.sideAdditions : styles.sideDeletions
              }`}
            >
              {thread.side === 'additions' ? '+' : '\u2212'}
            </span>
          ) : null}
          <span className={styles.lineBadge}>L{thread.lineNumber}</span>
          <span>
            {thread.comments.length === 1 ? '1 comment' : `${thread.comments.length} comments`}
          </span>
          {allResolved ? (
            allAgentResolved ? (
              <span className={`${commentStyles.badge} ${commentStyles.agentResolvedBadge}`}>
                Agent resolved
              </span>
            ) : (
              <span className={styles.resolvedBadge}>Resolved</span>
            )
          ) : null}
        </div>
      </div>

      <div className={styles.commentList}>
        {thread.comments.map((comment) => {
          const startLine = comment.resolvedLineNumber || comment.lineNumber;
          const endLine = comment.resolvedEndLineNumber || comment.endLineNumber || startLine;
          const isRange = endLine > startLine;
          const timeLabel = formatShortTimestamp(comment.createdAt);

          return (
            <CommentItem
              key={comment.id}
              comment={comment}
              variant="thread"
              isHighlighted={highlightedCommentId === comment.id}
              replies={repliesByParentId?.get(comment.id)}
              onTriage={onTriage}
              meta={
                <>
                  {isRange || thread.comments.length > 1 ? (
                    <span className={styles.lineBadge}>{formatRangeBadge(comment)}</span>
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
                  {comment.resolved && comment.resolvedBy !== 'agent' ? (
                    <span className={styles.resolvedBadge}>Resolved</span>
                  ) : null}
                  {timeLabel ? <span>{timeLabel}</span> : null}
                </>
              }
              onUpdate={async (id, patch) => {
                if (patch.body !== undefined) {
                  await onEdit(id, patch.body);
                }
                if (patch.resolved !== undefined) {
                  await onResolveToggle(id, patch.resolved);
                }
              }}
              onDelete={onDelete}
            />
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
              className={`${controls.btn} ${controls.btnSm} ${controls.btnPrimary}`}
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
