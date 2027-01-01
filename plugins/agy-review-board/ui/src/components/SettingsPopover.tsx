import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  DEFAULT_MODEL_TIERS,
  isValidModelId,
} from '../../../sidecars/review/shared/preferences-schema';
import type {
  DispatchTarget,
  ModelsResponse,
  ReviewPreferences,
  UpdatePreferencesRequest,
} from '../api/types';
import { getErrorMessage } from '../lib/format';
import controls from './controls.module.css';
import {
  ChatTargetToggle,
  CUSTOM_MODEL_SENTINEL,
  CustomModelInput,
  ModelSelect,
} from './DispatchControls';
import styles from './SettingsPopover.module.css';

type ActionKey = 'quickFix' | 'plan';

const ACTION_CONFIG: ReadonlyArray<{ key: ActionKey; label: string }> = [
  { key: 'quickFix', label: 'Quick Fix' },
  { key: 'plan', label: 'Plan Follow-up (/plan)' },
];

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFirstFocusableElement(container: HTMLElement): HTMLElement | null {
  for (const el of container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)) {
    if (el.hidden || el.closest('[hidden]')) continue;
    if (el.getAttribute('aria-hidden') === 'true') continue;
    if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) continue;
    if (el.tabIndex < 0) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    return el;
  }
  return null;
}

export interface SettingsPopoverProps {
  preferences: ReviewPreferences;
  modelsState: ModelsResponse | null;
  modelsLoading: boolean;
  saving: boolean;
  error?: string | null;
  onUpdatePreferences: (patch: UpdatePreferencesRequest) => Promise<void>;
  onRefreshModels: () => Promise<void>;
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
  const dialogRef = useRef<HTMLDivElement | null>(null);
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

  // Move initial focus into the dialog when opened (fallback to dialog container).
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog || dialog.contains(document.activeElement)) return;
    const firstFocusable = getFirstFocusableElement(dialog);
    if (firstFocusable) {
      firstFocusable.focus();
    } else {
      dialog.focus();
    }
  }, [open]);

  // Close on click outside, focus leaving rootRef, or Escape (capture phase handles focus lost to document.body).
  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      const nextTarget = e.relatedTarget;
      if (nextTarget instanceof Node && rootRef.current && !rootRef.current.contains(nextTarget)) {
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
    root?.addEventListener('focusout', onFocusOut);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      root?.removeEventListener('focusout', onFocusOut);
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
          ref={dialogRef}
          id={dialogId}
          role="dialog"
          tabIndex={-1}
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
            const selectValue = draft.active ? CUSTOM_MODEL_SENTINEL : (savedModel ?? '');

            return (
              <div key={key} className={styles.section}>
                <div className={styles.sectionTitle}>{label}</div>
                <div className={styles.fieldRow}>
                  <label className={styles.fieldLabel} htmlFor={`${dialogId}-${key}-model`}>
                    Default model
                  </label>
                  <ModelSelect
                    id={`${dialogId}-${key}-model`}
                    ariaLabel={`${label} default model`}
                    value={selectValue}
                    tiers={tiers}
                    models={models}
                    savedModel={savedModel}
                    disabled={saving}
                    onChange={(nextValue) => handleModelSelectChange(key, nextValue)}
                  />
                </div>

                {draft.active ? (
                  <div className={styles.fieldRow}>
                    <CustomModelInput
                      ariaLabel={`${label} custom model ID`}
                      value={draft.value}
                      disabled={saving}
                      size="sm"
                      onChange={(value) =>
                        setCustomDrafts((prev) => ({
                          ...prev,
                          [key]: { active: true, value },
                        }))
                      }
                      onApply={() => void handleApplyCustomModel(key)}
                    />
                  </div>
                ) : null}

                <div className={styles.fieldRow}>
                  <span className={styles.fieldLabel}>Default chat target</span>
                  <ChatTargetToggle
                    ariaLabel={`${label} default chat target`}
                    value={pref.target}
                    disabled={saving}
                    size="sm"
                    onChange={(target) => handleTargetChange(key, target)}
                  />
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
