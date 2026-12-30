import { useState, type KeyboardEvent } from 'react';
import { getErrorMessage } from '../lib/format';
import commentStyles from './commentPrimitives.module.css';
import controls from './controls.module.css';
import workspaceStyles from './DiffWorkspace.module.css';

export interface CommentComposerProps {
  label: string;
  placeholder: string;
  submitLabel?: string;
  onSubmit: (body: string) => Promise<void> | void;
  onCancel: () => void;
  className?: string;
}

export function CommentComposer({
  label,
  placeholder,
  submitLabel = 'Add comment',
  onSubmit,
  onCancel,
  className,
}: CommentComposerProps) {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    const trimmed = body.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      setBody('');
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div className={`${workspaceStyles.composerCard} ${className ?? ''}`}>
      <div className={workspaceStyles.composerHeader}>{label}</div>
      <textarea
        className={`${commentStyles.textarea} ${commentStyles.textareaComposer}`}
        placeholder={placeholder}
        aria-label={label}
        value={body}
        disabled={busy}
        // biome-ignore lint/a11y/noAutofocus: focuses inline comment composer immediately after user selects lines
        autoFocus
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={handleKeyDown}
      />
      {error ? (
        <div className={workspaceStyles.errorText} role="alert">
          {error}
        </div>
      ) : null}
      <div className={workspaceStyles.composerFooter}>
        <span className={workspaceStyles.composerHint}>
          Cmd/Ctrl+Enter to submit &middot; Esc to cancel
        </span>
        <div className={workspaceStyles.composerActions}>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnSm}`}
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnSm} ${controls.btnPrimary}`}
            disabled={busy || !body.trim()}
            onClick={() => void handleSubmit()}
          >
            {busy ? 'Saving\u2026' : submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
