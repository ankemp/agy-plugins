import { useState, type KeyboardEvent, type ReactNode } from 'react';
import type { CommentSeverity, ReviewComment, TriageAction } from '../api/types';
import {
  formatShortTimestamp,
  getErrorMessage,
  isDismissedComment,
  isProposedComment,
} from '../lib/format';
import commentStyles from './commentPrimitives.module.css';
import threadStyles from './CommentThread.module.css';
import controls from './controls.module.css';
import workspaceStyles from './DiffWorkspace.module.css';

export type CommentItemVariant = 'thread' | 'card' | 'orphan';

export interface CommentItemProps {
  comment: ReviewComment;
  variant?: CommentItemVariant;
  isHighlighted?: boolean;
  meta?: ReactNode;
  beforeBody?: ReactNode;
  replies?: ReviewComment[];
  onUpdate: (id: string, patch: { body?: string; resolved?: boolean }) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
  onTriage?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
}

function severityBadgeClass(severity: CommentSeverity): string {
  switch (severity) {
    case 'critical':
      return commentStyles.severityCritical;
    case 'warning':
      return commentStyles.severityWarning;
    case 'suggestion':
      return commentStyles.severitySuggestion;
    case 'note':
      return commentStyles.severityNote;
  }
}

export function CommentItem({
  comment,
  variant = 'card',
  isHighlighted = false,
  meta,
  beforeBody,
  replies,
  onUpdate,
  onDelete,
  onTriage,
}: CommentItemProps) {
  const [editing, setEditing] = useState(false);
  const [editBody, setEditBody] = useState(comment.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isThread = variant === 'thread';
  const isProposed = isProposedComment(comment);
  const isDismissed = isDismissedComment(comment);
  const isAgentResolved = Boolean(comment.resolved && comment.resolvedBy === 'agent');

  const startEdit = () => {
    setError(null);
    setConfirmDelete(false);
    setEditBody(comment.body);
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setError(null);
  };

  const handleSave = async () => {
    const trimmed = editBody.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdate(comment.id, { body: trimmed });
      setEditing(false);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAndApprove = async () => {
    const trimmed = editBody.trim();
    if (!trimmed || !onTriage) return;
    setBusy(true);
    setError(null);
    try {
      await onTriage(comment.id, 'approve', trimmed);
      setEditing(false);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTriage = async (action: TriageAction) => {
    if (!onTriage) return;
    setBusy(true);
    setError(null);
    try {
      await onTriage(comment.id, action);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolveToggle = async () => {
    setBusy(true);
    setError(null);
    try {
      await onUpdate(comment.id, { resolved: !comment.resolved });
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    setBusy(true);
    setError(null);
    try {
      await onDelete(comment.id);
      setConfirmDelete(false);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleEditKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (isProposed && onTriage) {
        void handleSaveAndApprove();
      } else {
        void handleSave();
      }
    }
  };

  const stateModifier = isProposed
    ? commentStyles.commentProposed
    : isDismissed
      ? commentStyles.commentDismissed
      : comment.resolved
        ? commentStyles.commentResolved
        : '';

  const highlightModifier = isHighlighted ? commentStyles.commentHighlighted : '';

  const containerClass =
    variant === 'thread'
      ? `${threadStyles.commentItem} ${stateModifier} ${highlightModifier}`
      : variant === 'orphan'
        ? `${workspaceStyles.orphanedCard} ${stateModifier} ${highlightModifier}`
        : `${workspaceStyles.simpleCommentCard} ${stateModifier} ${highlightModifier}`;

  const actionsClass = isThread ? threadStyles.commentActions : workspaceStyles.panelActions;
  const editBoxClass = isThread ? threadStyles.editBox : workspaceStyles.composerCard;
  const textareaClass = isThread
    ? commentStyles.textarea
    : `${commentStyles.textarea} ${commentStyles.textareaComposer}`;
  const errorClass = isThread ? threadStyles.errorText : workspaceStyles.errorText;

  const editActionButtons = isProposed ? (
    <>
      <button
        type="button"
        className={`${controls.btn} ${controls.btnSm}`}
        disabled={busy}
        onClick={cancelEdit}
      >
        Cancel
      </button>
      <button
        type="button"
        className={`${controls.btn} ${controls.btnSm}`}
        disabled={busy || !editBody.trim()}
        onClick={() => void handleSave()}
      >
        {busy ? 'Saving\u2026' : 'Save Draft'}
      </button>
      <button
        type="button"
        className={`${controls.btn} ${controls.btnSm} ${controls.btnPrimary}`}
        disabled={busy || !editBody.trim() || !onTriage}
        onClick={() => void handleSaveAndApprove()}
      >
        {busy ? 'Saving\u2026' : 'Save & Approve'}
      </button>
    </>
  ) : (
    <>
      <button
        type="button"
        className={`${controls.btn} ${controls.btnSm}`}
        disabled={busy}
        onClick={cancelEdit}
      >
        Cancel
      </button>
      <button
        type="button"
        className={`${controls.btn} ${controls.btnSm} ${controls.btnPrimary}`}
        disabled={busy || !editBody.trim()}
        onClick={() => void handleSave()}
      >
        {busy ? 'Saving\u2026' : 'Save'}
      </button>
    </>
  );

  const showDeleteControls = confirmDelete ? (
    <>
      <button
        type="button"
        className={`${commentStyles.actionBtn} ${commentStyles.actionBtnDanger}`}
        disabled={busy}
        onClick={() => void handleDelete()}
      >
        Confirm
      </button>
      <button
        type="button"
        className={commentStyles.actionBtn}
        disabled={busy}
        onClick={() => setConfirmDelete(false)}
      >
        Cancel
      </button>
    </>
  ) : (
    <button
      type="button"
      className={`${commentStyles.actionBtn} ${commentStyles.actionBtnDanger}`}
      disabled={busy}
      onClick={() => setConfirmDelete(true)}
    >
      Delete
    </button>
  );

  return (
    <div
      className={containerClass}
      tabIndex={-1}
      data-comment-id={comment.id}
      data-highlighted={isHighlighted ? 'true' : undefined}
      data-triage-status={comment.triageStatus ?? undefined}
      data-resolved-by={comment.resolvedBy ?? undefined}
    >
      <div className={commentStyles.commentMetaRow}>
        <div className={commentStyles.commentMetaLeft}>
          {isProposed ? (
            <span className={`${commentStyles.badge} ${commentStyles.proposedBadge}`}>
              Proposed
            </span>
          ) : null}
          {isDismissed ? (
            <span className={`${commentStyles.badge} ${commentStyles.dismissedBadge}`}>
              Dismissed
            </span>
          ) : null}
          {comment.source ? (
            <span className={`${commentStyles.badge} ${commentStyles.sourceBadge}`}>
              {comment.source}
            </span>
          ) : null}
          {comment.severity ? (
            <span className={`${commentStyles.badge} ${severityBadgeClass(comment.severity)}`}>
              {comment.severity}
            </span>
          ) : null}
          {comment.category ? (
            <span className={`${commentStyles.badge} ${commentStyles.categoryBadge}`}>
              {comment.category}
            </span>
          ) : null}
          {isAgentResolved ? (
            <span className={`${commentStyles.badge} ${commentStyles.agentResolvedBadge}`}>
              Agent resolved
            </span>
          ) : null}
          {meta}
        </div>

        {!editing ? (
          <div className={actionsClass}>
            {isProposed ? (
              <>
                <button
                  type="button"
                  className={`${commentStyles.actionBtn} ${commentStyles.actionBtnPrimary}`}
                  disabled={busy || !onTriage}
                  onClick={() => void handleTriage('approve')}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className={commentStyles.actionBtn}
                  disabled={busy}
                  onClick={startEdit}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className={`${commentStyles.actionBtn} ${commentStyles.actionBtnDanger}`}
                  disabled={busy || !onTriage}
                  onClick={() => void handleTriage('dismiss')}
                >
                  Dismiss
                </button>
              </>
            ) : isDismissed ? (
              <>
                <button
                  type="button"
                  className={commentStyles.actionBtn}
                  disabled={busy || !onTriage}
                  onClick={() => void handleTriage('reopen_proposed')}
                >
                  Restore
                </button>
                {showDeleteControls}
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={commentStyles.actionBtn}
                  disabled={busy}
                  onClick={() => void handleResolveToggle()}
                >
                  {comment.resolved ? 'Reopen' : 'Resolve'}
                </button>
                <button
                  type="button"
                  className={commentStyles.actionBtn}
                  disabled={busy}
                  onClick={startEdit}
                >
                  Edit
                </button>
                {showDeleteControls}
              </>
            )}
          </div>
        ) : null}
      </div>

      {beforeBody}

      {editing ? (
        <div className={editBoxClass}>
          <textarea
            className={textareaClass}
            value={editBody}
            aria-label="Edit comment"
            disabled={busy}
            // biome-ignore lint/a11y/noAutofocus: focuses inline comment editor immediately after user clicks Edit
            autoFocus
            onChange={(e) => setEditBody(e.target.value)}
            onKeyDown={handleEditKeyDown}
          />
          {isThread ? (
            <div className={threadStyles.editActions}>{editActionButtons}</div>
          ) : (
            <div className={workspaceStyles.composerFooter}>
              <span className={workspaceStyles.composerHint}>
                {isProposed ? 'Cmd/Ctrl+Enter to save & approve' : 'Cmd/Ctrl+Enter to save'}
              </span>
              <div className={workspaceStyles.composerActions}>{editActionButtons}</div>
            </div>
          )}
        </div>
      ) : (
        <p className={commentStyles.commentBody}>{comment.body}</p>
      )}

      {replies && replies.length > 0 ? (
        <div className={commentStyles.replyList}>
          {replies.map((reply) => {
            const isAgent = reply.author === 'agent';
            const replyTime = formatShortTimestamp(reply.createdAt);
            return (
              <div key={reply.id} className={commentStyles.replyItem} data-reply-id={reply.id}>
                <div className={commentStyles.replyMeta}>
                  <span
                    className={`${commentStyles.badge} ${
                      isAgent ? commentStyles.replyAuthorAgent : commentStyles.replyAuthorHuman
                    }`}
                  >
                    {isAgent ? 'Agent' : 'You'}
                  </span>
                  {replyTime ? <span>{replyTime}</span> : null}
                </div>
                <p className={commentStyles.replyBody}>{reply.body}</p>
              </div>
            );
          })}
        </div>
      ) : null}

      {error ? (
        <div className={errorClass} role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
