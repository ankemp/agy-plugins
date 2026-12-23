import { useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ReviewComment } from '../api/types';
import { getErrorMessage } from '../lib/format';
import threadStyles from './CommentThread.module.css';
import workspaceStyles from './DiffWorkspace.module.css';

export type CommentItemVariant = 'thread' | 'card' | 'orphan';

export interface CommentItemProps {
  comment: ReviewComment;
  variant?: CommentItemVariant;
  meta?: ReactNode;
  beforeBody?: ReactNode;
  onUpdate: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
}

export function CommentItem({
  comment,
  variant = 'card',
  meta,
  beforeBody,
  onUpdate,
  onDelete,
}: CommentItemProps) {
  const [editing, setEditing] = useState(false);
  const [editBody, setEditBody] = useState(comment.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isThread = variant === 'thread';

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
      void handleSave();
    }
  };

  const containerClass =
    variant === 'thread'
      ? `${threadStyles.commentItem} ${
          comment.resolved ? threadStyles.commentItemResolved : ''
        }`
      : variant === 'orphan'
        ? workspaceStyles.orphanedCard
        : `${workspaceStyles.simpleCommentCard} ${
            comment.resolved ? workspaceStyles.simpleCommentCardResolved : ''
          }`;

  const metaRowClass = isThread
    ? threadStyles.commentMetaRow
    : workspaceStyles.simpleCommentMeta;
  const metaLeftClass = isThread
    ? threadStyles.commentMetaLeft
    : workspaceStyles.metaLeft;
  const actionsClass = isThread
    ? threadStyles.commentActions
    : workspaceStyles.panelActions;
  const actionBtnClass = isThread
    ? threadStyles.actionBtn
    : workspaceStyles.actionBtn;
  const actionBtnDangerClass = isThread
    ? threadStyles.actionBtnDanger
    : workspaceStyles.actionBtnDanger;
  const bodyClass = isThread
    ? threadStyles.commentBody
    : workspaceStyles.commentBody;
  const editBoxClass = isThread
    ? threadStyles.editBox
    : workspaceStyles.composerCard;
  const textareaClass = isThread
    ? threadStyles.textarea
    : workspaceStyles.composerTextarea;
  const btnClass = isThread ? threadStyles.btn : workspaceStyles.btn;
  const btnPrimaryClass = isThread
    ? threadStyles.btnPrimary
    : workspaceStyles.btnPrimary;
  const errorClass = isThread
    ? threadStyles.errorText
    : workspaceStyles.errorText;

  return (
    <div className={containerClass}>
      <div className={metaRowClass}>
        <div className={metaLeftClass}>{meta}</div>

        {!editing ? (
          <div className={actionsClass}>
            <button
              type="button"
              className={actionBtnClass}
              disabled={busy}
              onClick={() => void handleResolveToggle()}
            >
              {comment.resolved ? 'Reopen' : 'Resolve'}
            </button>
            <button
              type="button"
              className={actionBtnClass}
              disabled={busy}
              onClick={startEdit}
            >
              Edit
            </button>
            {confirmDelete ? (
              <>
                <button
                  type="button"
                  className={`${actionBtnClass} ${actionBtnDangerClass}`}
                  disabled={busy}
                  onClick={() => void handleDelete()}
                >
                  Confirm
                </button>
                <button
                  type="button"
                  className={actionBtnClass}
                  disabled={busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className={`${actionBtnClass} ${actionBtnDangerClass}`}
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </button>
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
            autoFocus
            onChange={(e) => setEditBody(e.target.value)}
            onKeyDown={handleEditKeyDown}
          />
          {isThread ? (
            <div className={threadStyles.editActions}>
              <button
                type="button"
                className={btnClass}
                disabled={busy}
                onClick={cancelEdit}
              >
                Cancel
              </button>
              <button
                type="button"
                className={`${btnClass} ${btnPrimaryClass}`}
                disabled={busy || !editBody.trim()}
                onClick={() => void handleSave()}
              >
                {busy ? 'Saving\u2026' : 'Save'}
              </button>
            </div>
          ) : (
            <div className={workspaceStyles.composerFooter}>
              <span className={workspaceStyles.composerHint}>
                Cmd/Ctrl+Enter to save
              </span>
              <div className={workspaceStyles.composerActions}>
                <button
                  type="button"
                  className={btnClass}
                  disabled={busy}
                  onClick={cancelEdit}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className={`${btnClass} ${btnPrimaryClass}`}
                  disabled={busy || !editBody.trim()}
                  onClick={() => void handleSave()}
                >
                  {busy ? 'Saving\u2026' : 'Save'}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <p className={bodyClass}>{comment.body}</p>
      )}

      {error ? (
        <div className={errorClass} role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
