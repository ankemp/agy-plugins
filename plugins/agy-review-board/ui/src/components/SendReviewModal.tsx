import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_MODEL_TIERS,
  DEFAULT_PREFERENCES,
  isValidModelId,
} from '../../../sidecars/review/shared/preferences-schema';
import type {
  DispatchActionPreference,
  DispatchTarget,
  ModelOption,
  ModelsResponse,
  ReviewComment,
  ReviewPreferences,
  ReviewRound,
  RoundMode,
  SendReviewRoundResponse,
} from '../api/types';
import {
  buildRoundMarkdownPreview,
  formatCommentLocation,
  getErrorMessage,
  isProposedComment,
  isRoundEligibleComment,
  isSendableComment,
} from '../lib/format';
import { useSubmitGuard } from '../lib/useSubmitGuard';
import controls from './controls.module.css';
import { ModalDialog } from './ModalDialog';
import modalStyles from './ModalDialog.module.css';
import styles from './SendReviewModal.module.css';

const CUSTOM_MODEL_SENTINEL = '__custom__';

type DispatchAction = 'quick-fix' | 'plan';

interface ActionDraft {
  model: string | null;
  target: DispatchTarget;
  customMode: boolean;
  customInput: string;
}

export interface SendReviewModalProps {
  open: boolean;
  onClose: () => void;
  conversationId: string | null;
  comments: ReviewComment[];
  openRound: ReviewRound | null;
  diffFilePaths?: ReadonlySet<string>;
  preferences?: ReviewPreferences;
  preferencesLoaded?: boolean;
  modelsState?: ModelsResponse | null;
  onSaveActionDefault?: (action: DispatchAction, pref: DispatchActionPreference) => Promise<void>;
  onSubmitReview: (payload: {
    mode: RoundMode;
    commentIds: string[];
    generalNote: string;
    model?: string | null;
    target?: DispatchTarget;
  }) => Promise<SendReviewRoundResponse | null>;
}

function makeDraftFromPref(pref: DispatchActionPreference): ActionDraft {
  return {
    model: pref.model,
    target: pref.target,
    customMode: false,
    customInput: '',
  };
}

function isModelKnown(
  modelId: string,
  tiers: readonly ModelOption[],
  models: readonly ModelOption[],
): boolean {
  return tiers.some((t) => t.id === modelId) || models.some((m) => m.id === modelId);
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function SendReviewModal({
  open,
  onClose,
  conversationId,
  comments,
  diffFilePaths,
  preferences,
  preferencesLoaded = true,
  modelsState = null,
  onSaveActionDefault,
  onSubmitReview,
}: SendReviewModalProps) {
  const effectivePrefs = preferences ?? DEFAULT_PREFERENCES;
  const preferencesLoadedRef = useRef(preferencesLoaded);
  preferencesLoadedRef.current = preferencesLoaded;
  const dirtyActionsRef = useRef<Set<DispatchAction>>(new Set());
  const hydratedWhileOpenRef = useRef(false);
  const [selectedAction, setSelectedAction] = useState<DispatchAction>('quick-fix');
  const [drafts, setDrafts] = useState<Record<DispatchAction, ActionDraft>>(() => ({
    'quick-fix': makeDraftFromPref(effectivePrefs.dispatch.quickFix),
    plan: makeDraftFromPref(effectivePrefs.dispatch.plan),
  }));
  const [saveDefaultError, setSaveDefaultError] = useState<string | null>(null);
  const [selectedCommentIds, setSelectedCommentIds] = useState<Set<string>>(() => new Set());
  const [showOtherComments, setShowOtherComments] = useState(false);
  const [generalNote, setGeneralNote] = useState('');
  const { submitting, submittingRef, run: runSubmit } = useSubmitGuard();
  const {
    submitting: savingDefault,
    submittingRef: savingDefaultRef,
    run: runSaveDefault,
  } = useSubmitGuard();
  const busy = submitting || savingDefault;
  const busyRef = useRef(false);
  busyRef.current = submittingRef.current || savingDefaultRef.current;
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Initialize draft state only when the modal opens (never reset on background openRound/preferences updates).
  // biome-ignore lint/correctness/useExhaustiveDependencies: initialize draft state only when modal opens (never reset on background updates)
  useEffect(() => {
    if (!open) return;
    dirtyActionsRef.current.clear();
    hydratedWhileOpenRef.current = preferencesLoadedRef.current;
    setError(null);
    setToast(null);
    setSaveDefaultError(null);
    setSelectedAction('quick-fix');
    setDrafts({
      'quick-fix': makeDraftFromPref(effectivePrefs.dispatch.quickFix),
      plan: makeDraftFromPref(effectivePrefs.dispatch.plan),
    });
    const defaults = comments.filter(isSendableComment).map((c) => c.id);
    setSelectedCommentIds(new Set(defaults));
    setGeneralNote('');
    setShowOtherComments(false);
  }, [open]);

  // Sync untouched action drafts once initial preferences hydration completes while modal is open.
  useEffect(() => {
    if (!open || !preferencesLoaded || hydratedWhileOpenRef.current) return;
    hydratedWhileOpenRef.current = true;
    const nextPrefs = preferences ?? DEFAULT_PREFERENCES;
    setDrafts((prev) => ({
      'quick-fix': dirtyActionsRef.current.has('quick-fix')
        ? prev['quick-fix']
        : makeDraftFromPref(nextPrefs.dispatch.quickFix),
      plan: dirtyActionsRef.current.has('plan')
        ? prev.plan
        : makeDraftFromPref(nextPrefs.dispatch.plan),
    }));
  }, [open, preferencesLoaded, preferences]);

  // Prune deleted, missing, or ineligible comment IDs when comments list changes.
  useEffect(() => {
    if (!open) return;
    const validIds = new Set(comments.filter(isRoundEligibleComment).map((c) => c.id));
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

  if (!open) return null;

  const tiers = modelsState?.tiers ?? DEFAULT_MODEL_TIERS;
  const models = modelsState?.models ?? [];
  const activeDraft = drafts[selectedAction];
  const trimmedCustom = activeDraft.customInput.trim();
  const isCustomValid =
    !activeDraft.customMode || (trimmedCustom.length > 0 && isValidModelId(trimmedCustom));
  const isCustomInvalid =
    activeDraft.customMode && trimmedCustom.length > 0 && !isValidModelId(trimmedCustom);
  const effectiveModel = activeDraft.customMode
    ? isCustomValid
      ? trimmedCustom
      : null
    : activeDraft.model;
  const showSavedSynthetic =
    !activeDraft.customMode &&
    activeDraft.model !== null &&
    !isModelKnown(activeDraft.model, tiers, models);

  const unsentUnresolved = comments.filter(isSendableComment);
  const otherComments = comments.filter(
    (c) => isRoundEligibleComment(c) && (c.resolved || c.roundId !== null),
  );
  const proposedCount = comments.filter(isProposedComment).length;
  const selectedComments = comments.filter(
    (c) => isRoundEligibleComment(c) && selectedCommentIds.has(c.id),
  );
  const markdownPreview = buildRoundMarkdownPreview({
    comments: selectedComments,
    generalNote,
    diffFilePaths,
  });

  const needsConversationForCurrent = activeDraft.target === 'current' && conversationId === null;
  const noConversationTooltip =
    'No active conversation ID is attached to this review session. Switch target to New chat or use Copy Markdown.';
  const primaryLabel = selectedAction === 'plan' ? 'Send Plan Follow-up (/plan)' : 'Send Quick Fix';
  const sendDisabled = busy || needsConversationForCurrent || !isCustomValid;
  const saveDefaultDisabled = busy || !isCustomValid;

  const updateActiveDraft = (patch: Partial<ActionDraft>) => {
    dirtyActionsRef.current.add(selectedAction);
    setSaveDefaultError(null);
    setDrafts((prev) => ({
      ...prev,
      [selectedAction]: { ...prev[selectedAction], ...patch },
    }));
  };

  const handleSelectAction = (action: DispatchAction) => {
    if (action === selectedAction) return;
    setSaveDefaultError(null);
    setSelectedAction(action);
  };

  const handleModelSelectChange = (value: string) => {
    if (value === CUSTOM_MODEL_SENTINEL) {
      updateActiveDraft({
        customMode: true,
        customInput: activeDraft.model ?? '',
      });
      return;
    }
    updateActiveDraft({
      model: value === '' ? null : value,
      customMode: false,
      customInput: '',
    });
  };

  const handleSaveDefault = () => {
    if (!onSaveActionDefault || saveDefaultDisabled || submittingRef.current) return;
    return runSaveDefault(async () => {
      busyRef.current = true;
      setSaveDefaultError(null);
      try {
        await onSaveActionDefault(selectedAction, {
          model: effectiveModel,
          target: activeDraft.target,
        });
      } catch (err) {
        setSaveDefaultError(getErrorMessage(err, 'Failed to save default.'));
      } finally {
        busyRef.current = submittingRef.current;
      }
    });
  };

  const toggleComment = (id: string) => {
    setSelectedCommentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSend = (submitMode: RoundMode) => {
    if (savingDefaultRef.current) return;
    return runSubmit(async () => {
      busyRef.current = true;
      setError(null);
      setToast(null);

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
          model: effectiveModel,
          target: activeDraft.target,
        });
        onClose();
      } catch (err) {
        setError(getErrorMessage(err, 'Failed to submit review round.'));
      } finally {
        busyRef.current = savingDefaultRef.current;
      }
    });
  };

  const renderCommentRow = (comment: ReviewComment) => {
    const isOutsideDiff = Boolean(
      diffFilePaths && comment.filePath && !diffFilePaths.has(comment.filePath),
    );
    return (
      <label key={comment.id} className={modalStyles.commentItem}>
        <input
          type="checkbox"
          className={modalStyles.checkbox}
          checked={selectedCommentIds.has(comment.id)}
          onChange={() => toggleComment(comment.id)}
        />
        <div className={modalStyles.itemContent}>
          <div className={modalStyles.itemMeta}>
            <span>{formatCommentLocation(comment, { isOutsideDiff })}</span>
            {comment.resolved ? (
              <span>{comment.resolvedBy === 'agent' ? '[agent resolved]' : '[resolved]'}</span>
            ) : null}
            {comment.roundId ? <span>[{comment.roundId}]</span> : null}
          </div>
          <div className={modalStyles.itemBody}>{comment.body}</div>
        </div>
      </label>
    );
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      title="Send Review Round"
      ariaLabel="Send review"
      dismissDisabled={busy}
      dismissDisabledRef={busyRef}
      footer={
        <>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnLg}`}
            disabled={busy}
            onClick={() => void handleSend('copy')}
          >
            Copy Markdown
          </button>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnLg} ${controls.btnPrimary}`}
            disabled={sendDisabled}
            title={needsConversationForCurrent ? noConversationTooltip : undefined}
            onClick={() => void handleSend(selectedAction)}
          >
            {primaryLabel}
          </button>
        </>
      }
    >
      {error ? (
        <div className={modalStyles.errorBox} role="alert">
          {error}
        </div>
      ) : null}
      {saveDefaultError ? (
        <div className={modalStyles.errorBox} role="alert">
          {saveDefaultError}
        </div>
      ) : null}
      {toast ? (
        <div className={styles.toastBox} role="status">
          {toast}
        </div>
      ) : null}

      <div className={styles.dispatchPanel}>
        <div className={styles.actionRow}>
          {/* biome-ignore lint/a11y/useSemanticElements: segmented control group styled with flexbox div */}
          <div className={controls.segmented} role="group" aria-label="Dispatch action">
            <button
              type="button"
              className={`${controls.segmentBtn} ${
                selectedAction === 'quick-fix' ? controls.segmentBtnActive : ''
              }`}
              aria-pressed={selectedAction === 'quick-fix'}
              disabled={busy}
              onClick={() => handleSelectAction('quick-fix')}
            >
              Quick Fix
            </button>
            <button
              type="button"
              className={`${controls.segmentBtn} ${
                selectedAction === 'plan' ? controls.segmentBtnActive : ''
              }`}
              aria-pressed={selectedAction === 'plan'}
              disabled={busy}
              onClick={() => handleSelectAction('plan')}
            >
              Plan Follow-up (/plan)
            </button>
          </div>
          {onSaveActionDefault ? (
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm}`}
              disabled={saveDefaultDisabled}
              onClick={() => void handleSaveDefault()}
            >
              {savingDefault ? 'Saving…' : 'Save as default'}
            </button>
          ) : null}
        </div>

        <div className={styles.dispatchGrid}>
          <div className={styles.fieldGroup}>
            <label className={modalStyles.label} htmlFor="dispatch-model-select">
              Model
            </label>
            <select
              id="dispatch-model-select"
              className={styles.select}
              aria-label="Model"
              value={activeDraft.customMode ? CUSTOM_MODEL_SENTINEL : (activeDraft.model ?? '')}
              disabled={busy}
              onChange={(e) => handleModelSelectChange(e.target.value)}
            >
              <option value="">Active conversation model</option>
              <optgroup label="Tiers">
                {tiers.map((tier) => (
                  <option key={tier.id} value={tier.id}>
                    {tier.label}
                  </option>
                ))}
              </optgroup>
              {models.length > 0 ? (
                <optgroup label="Available Models">
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {showSavedSynthetic ? (
                <option value={activeDraft.model ?? ''}>{activeDraft.model} (saved)</option>
              ) : null}
              <option value={CUSTOM_MODEL_SENTINEL}>Custom model ID…</option>
            </select>
          </div>

          <div className={styles.fieldGroup}>
            <span className={modalStyles.label}>Chat target</span>
            {/* biome-ignore lint/a11y/useSemanticElements: segmented control group styled with flexbox div */}
            <div className={controls.segmented} role="group" aria-label="Chat target">
              <button
                type="button"
                className={`${controls.segmentBtn} ${
                  activeDraft.target === 'current' ? controls.segmentBtnActive : ''
                }`}
                aria-pressed={activeDraft.target === 'current'}
                disabled={busy}
                onClick={() => updateActiveDraft({ target: 'current' })}
              >
                Current chat
              </button>
              <button
                type="button"
                className={`${controls.segmentBtn} ${
                  activeDraft.target === 'new' ? controls.segmentBtnActive : ''
                }`}
                aria-pressed={activeDraft.target === 'new'}
                disabled={busy}
                onClick={() => updateActiveDraft({ target: 'new' })}
              >
                New chat
              </button>
            </div>
          </div>
        </div>

        {activeDraft.customMode ? (
          <div className={styles.fieldGroup}>
            <input
              type="text"
              className={styles.customInput}
              aria-label="Custom model ID"
              placeholder="e.g. gemini-4-neon-high"
              value={activeDraft.customInput}
              disabled={busy}
              onChange={(e) => updateActiveDraft({ customInput: e.target.value })}
            />
            {isCustomInvalid ? (
              <div className={styles.validationError} role="alert">
                Invalid model ID (use alphanumeric characters, `.`, `_`, `:`, `@`, `/`, or `-`; max
                128 chars).
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {needsConversationForCurrent ? (
        <div className={styles.noticeBox}>{noConversationTooltip}</div>
      ) : null}

      {proposedCount > 0 ? (
        <div className={styles.noticeBox} role="note">
          {proposedCount === 1
            ? '1 proposed finding not yet reviewed (excluded from Send Review)'
            : `${proposedCount} proposed findings not yet reviewed (excluded from Send Review)`}
        </div>
      ) : null}

      <div className={modalStyles.section}>
        <div className={modalStyles.sectionHeader}>
          <span className={modalStyles.label}>
            Comments included ({selectedComments.length} selected)
          </span>
          {otherComments.length > 0 ? (
            <button
              type="button"
              className={styles.linkBtn}
              aria-expanded={showOtherComments}
              onClick={() => setShowOtherComments((v) => !v)}
            >
              {showOtherComments
                ? 'Hide resolved / sent'
                : `Show ${otherComments.length} resolved / sent`}
            </button>
          ) : null}
        </div>

        {unsentUnresolved.length === 0 && !showOtherComments ? (
          <div className={modalStyles.emptyState}>
            No unsent unresolved comments. Add a general note below or include previous comments.
          </div>
        ) : (
          <div className={modalStyles.commentList}>
            {unsentUnresolved.map(renderCommentRow)}
            {showOtherComments ? otherComments.map(renderCommentRow) : null}
          </div>
        )}
      </div>

      <div className={modalStyles.section}>
        <label className={modalStyles.label} htmlFor="general-review-note">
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

      <div className={modalStyles.section}>
        <span className={modalStyles.label}>Markdown preview</span>
        <pre className={styles.preview}>{markdownPreview}</pre>
      </div>
    </ModalDialog>
  );
}
