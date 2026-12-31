import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  DEFAULT_MODEL_TIERS,
  isValidModelId,
} from '../../../sidecars/review/shared/preferences-schema';
import type {
  DispatchTarget,
  ModelOption,
  ModelsResponse,
  ReviewPreferences,
  UpdatePreferencesRequest,
} from '../api/types';
import { getErrorMessage } from '../lib/format';
import controls from './controls.module.css';
import styles from './SettingsPopover.module.css';

const CUSTOM_MODEL_SENTINEL = '__custom__';

type ActionKey = 'quickFix' | 'plan';

const ACTION_CONFIG: ReadonlyArray<{ key: ActionKey; label: string }> = [
  { key: 'quickFix', label: 'Quick Fix' },
  { key: 'plan', label: 'Plan Follow-up (/plan)' },
];

export interface SettingsPopoverProps {
  preferences: ReviewPreferences;
  modelsState: ModelsResponse | null;
  modelsLoading: boolean;
  saving: boolean;
  error?: string | null;
  onUpdatePreferences: (patch: UpdatePreferencesRequest) => Promise<void>;
  onRefreshModels: () => Promise<void>;
}

function isModelKnown(
  modelId: string,
  tiers: readonly ModelOption[],
  models: readonly ModelOption[],
): boolean {
  return tiers.some((t) => t.id === modelId) || models.some((m) => m.id === modelId);
}

export function SettingsPopover({
  preferences,
  modelsState,
  modelsLoading,
  saving,
  error,
  onUpdatePreferences,
  onRefreshModels,
}: SettingsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [alignStart, setAlignStart] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [customDrafts, setCustomDrafts] = useState<
    Record<ActionKey, { active: boolean; value: string }>
  >({
    quickFix: { active: false, value: '' },
    plan: { active: false, value: '' },
  });

  const mountedRef = useRef(true);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const displayError = saveError ?? error ?? null;
  const tiers = modelsState?.tiers ?? DEFAULT_MODEL_TIERS;
  const models = modelsState?.models ?? [];

  // Clamp popover horizontally inside viewport when opened.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) {
      setAlignStart(false);
      return;
    }
    const rect = triggerRef.current.getBoundingClientRect();
    setAlignStart(rect.right - 340 < 16);
  }, [open]);

  // Reset save error when open changes and draft custom inputs when popover closes.
  useEffect(() => {
    setSaveError(null);
    if (!open) {
      setCustomDrafts({
        quickFix: { active: false, value: '' },
        plan: { active: false, value: '' },
      });
    }
  }, [open]);

  // Close on click outside or Escape (capture phase handles focus lost to document.body).
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      const active = document.activeElement;
      const shouldRestoreFocus =
        active === document.body || Boolean(rootRef.current?.contains(active));
      setOpen(false);
      if (shouldRestoreFocus) {
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const commitPatch = async (patch: UpdatePreferencesRequest): Promise<boolean> => {
    setSaveError(null);
    try {
      await onUpdatePreferences(patch);
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setSaveError(getErrorMessage(err, 'Failed to save preferences.'));
      }
      return false;
    }
  };

  const handleModelSelectChange = (actionKey: ActionKey, nextValue: string) => {
    if (nextValue === CUSTOM_MODEL_SENTINEL) {
      setCustomDrafts((prev) => ({
        ...prev,
        [actionKey]: {
          active: true,
          value: preferences.dispatch[actionKey].model ?? '',
        },
      }));
      return;
    }
    setCustomDrafts((prev) => ({
      ...prev,
      [actionKey]: { active: false, value: '' },
    }));
    const model = nextValue === '' ? null : nextValue;
    void commitPatch({ dispatch: { [actionKey]: { model } } });
  };

  const handleApplyCustomModel = async (actionKey: ActionKey) => {
    const trimmed = customDrafts[actionKey].value.trim();
    if (!isValidModelId(trimmed)) return;
    const ok = await commitPatch({ dispatch: { [actionKey]: { model: trimmed } } });
    if (ok && mountedRef.current) {
      setCustomDrafts((prev) => ({
        ...prev,
        [actionKey]: { active: false, value: '' },
      }));
    }
  };

  const handleTargetChange = (actionKey: ActionKey, target: DispatchTarget) => {
    void commitPatch({ dispatch: { [actionKey]: { target } } });
  };

  return (
    <div ref={rootRef} className={styles.root} data-combobox-open={open ? 'true' : undefined}>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${open ? styles.triggerOpen : ''}`}
        aria-label="Dispatch settings"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        title="Dispatch & navigation settings"
        onClick={() => setOpen((prev) => !prev)}
      >
        <span aria-hidden="true">⚙</span>
      </button>

      {open ? (
        <div
          id={dialogId}
          role="dialog"
          aria-label="Dispatch & navigation settings"
          className={`${styles.popover} ${alignStart ? styles.popoverAlignStart : ''}`}
        >
          <div className={styles.header}>
            <span className={styles.title}>Dispatch &amp; navigation</span>
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm}`}
              disabled={modelsLoading}
              onClick={() => void onRefreshModels().catch(() => {})}
            >
              {modelsLoading ? 'Refreshing…' : 'Refresh models'}
            </button>
          </div>

          {displayError ? (
            <div className={styles.errorBanner} role="alert">
              {displayError}
            </div>
          ) : null}

          {modelsState?.source === 'fallback' ? (
            <div className={styles.noticeBanner} role="note">
              {modelsState.error
                ? `Model list unavailable (${modelsState.error}). Tier aliases remain available.`
                : 'Using fallback tier aliases because live models could not be loaded.'}
            </div>
          ) : null}

          {ACTION_CONFIG.map(({ key, label }) => {
            const pref = preferences.dispatch[key];
            const draft = customDrafts[key];
            const savedModel = pref.model;
            const showSavedSynthetic =
              savedModel !== null && !isModelKnown(savedModel, tiers, models);
            const trimmedCustom = draft.value.trim();
            const isCustomInvalid = trimmedCustom.length > 0 && !isValidModelId(trimmedCustom);
            const canApplyCustom = trimmedCustom.length > 0 && isValidModelId(trimmedCustom);
            const selectValue = draft.active ? CUSTOM_MODEL_SENTINEL : (savedModel ?? '');

            return (
              <div key={key} className={styles.section}>
                <div className={styles.sectionTitle}>{label}</div>
                <div className={styles.fieldRow}>
                  <label className={styles.fieldLabel} htmlFor={`${dialogId}-${key}-model`}>
                    Default model
                  </label>
                  <select
                    id={`${dialogId}-${key}-model`}
                    className={styles.select}
                    aria-label={`${label} default model`}
                    value={selectValue}
                    disabled={saving}
                    onChange={(e) => handleModelSelectChange(key, e.target.value)}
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
                      <option value={savedModel}>{savedModel} (saved)</option>
                    ) : null}
                    <option value={CUSTOM_MODEL_SENTINEL}>Custom model ID…</option>
                  </select>
                </div>

                {draft.active ? (
                  <div className={styles.fieldRow}>
                    <div className={styles.customRow}>
                      <input
                        type="text"
                        className={styles.customInput}
                        aria-label={`${label} custom model ID`}
                        placeholder="e.g. gemini-4-neon-high"
                        value={draft.value}
                        disabled={saving}
                        onChange={(e) =>
                          setCustomDrafts((prev) => ({
                            ...prev,
                            [key]: { active: true, value: e.target.value },
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleApplyCustomModel(key);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className={`${controls.btn} ${controls.btnSm}`}
                        disabled={saving || !canApplyCustom}
                        onClick={() => void handleApplyCustomModel(key)}
                      >
                        Apply
                      </button>
                    </div>
                    {isCustomInvalid ? (
                      <div className={styles.validationError} role="alert">
                        Invalid model ID (use alphanumeric characters, `.`, `_`, `:`, `@`, `/`, or
                        `-`; max 128 chars).
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className={styles.fieldRow}>
                  <span className={styles.fieldLabel}>Default chat target</span>
                  {/* biome-ignore lint/a11y/useSemanticElements: segmented control group styled with flexbox div */}
                  <div
                    className={controls.segmented}
                    role="group"
                    aria-label={`${label} default chat target`}
                  >
                    <button
                      type="button"
                      className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${
                        pref.target === 'current' ? controls.segmentBtnActive : ''
                      }`}
                      aria-pressed={pref.target === 'current'}
                      disabled={saving}
                      onClick={() => handleTargetChange(key, 'current')}
                    >
                      Current chat
                    </button>
                    <button
                      type="button"
                      className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${
                        pref.target === 'new' ? controls.segmentBtnActive : ''
                      }`}
                      aria-pressed={pref.target === 'new'}
                      disabled={saving}
                      onClick={() => handleTargetChange(key, 'new')}
                    >
                      New chat
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          <div className={styles.divider} />

          <label className={styles.checkboxLabel}>
            <input
              type="checkbox"
              className={styles.checkbox}
              aria-label="Auto-advance on Approve/Dismiss"
              checked={preferences.navigation.autoAdvanceTriage}
              disabled={saving}
              onChange={(e) =>
                void commitPatch({ navigation: { autoAdvanceTriage: e.target.checked } })
              }
            />
            <span>Auto-advance on Approve/Dismiss</span>
          </label>
        </div>
      ) : null}
    </div>
  );
}
