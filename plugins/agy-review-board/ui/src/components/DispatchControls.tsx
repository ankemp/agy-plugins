import { isValidModelId } from '../../../sidecars/review/shared/preferences-schema';
import type { DispatchTarget, ModelOption } from '../api/types';
import controls from './controls.module.css';

export const CUSTOM_MODEL_SENTINEL = '__custom__';

const CUSTOM_MODEL_PLACEHOLDER = 'e.g. gemini-4-neon-high';
const INVALID_MODEL_ID_MESSAGE =
  'Invalid model ID (use alphanumeric characters, `.`, `_`, `:`, `@`, `/`, or `-`; max 128 chars).';

export function isModelKnown(
  modelId: string,
  tiers: readonly ModelOption[],
  models: readonly ModelOption[],
): boolean {
  return tiers.some((t) => t.id === modelId) || models.some((m) => m.id === modelId);
}

export interface ModelSelectProps {
  id: string;
  ariaLabel: string;
  value: string;
  tiers: readonly ModelOption[];
  models: readonly ModelOption[];
  savedModel?: string | null;
  disabled?: boolean;
  onChange: (value: string) => void;
}

export function ModelSelect({
  id,
  ariaLabel,
  value,
  tiers,
  models,
  savedModel = null,
  disabled = false,
  onChange,
}: ModelSelectProps) {
  const showSavedSynthetic = savedModel !== null && !isModelKnown(savedModel, tiers, models);

  return (
    <select
      id={id}
      className={controls.select}
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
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
      {showSavedSynthetic ? <option value={savedModel}>{savedModel} (saved)</option> : null}
      <option value={CUSTOM_MODEL_SENTINEL}>Custom model ID…</option>
    </select>
  );
}

export interface CustomModelInputProps {
  ariaLabel: string;
  value: string;
  disabled?: boolean;
  invalid?: boolean;
  size?: 'default' | 'sm';
  onChange: (value: string) => void;
  onApply?: () => void;
  applyDisabled?: boolean;
}

export function CustomModelInput({
  ariaLabel,
  value,
  disabled = false,
  invalid,
  size = 'default',
  onChange,
  onApply,
  applyDisabled,
}: CustomModelInputProps) {
  const trimmed = value.trim();
  const isInvalid = invalid ?? (trimmed.length > 0 && !isValidModelId(trimmed));
  const canApply = trimmed.length > 0 && isValidModelId(trimmed);
  const isApplyDisabled = applyDisabled ?? (disabled || !canApply);
  const inputClassName =
    size === 'sm' ? `${controls.customInput} ${controls.customInputSm}` : controls.customInput;

  const inputEl = (
    <input
      type="text"
      className={inputClassName}
      aria-label={ariaLabel}
      placeholder={CUSTOM_MODEL_PLACEHOLDER}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={
        onApply
          ? (e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (!isApplyDisabled) {
                  onApply();
                }
              }
            }
          : undefined
      }
    />
  );

  return (
    <>
      {onApply ? (
        <div className={controls.customRow}>
          {inputEl}
          <button
            type="button"
            className={`${controls.btn} ${controls.btnSm}`}
            disabled={isApplyDisabled}
            onClick={onApply}
          >
            Apply
          </button>
        </div>
      ) : (
        inputEl
      )}
      {isInvalid ? (
        <div className={controls.validationError} role="alert">
          {INVALID_MODEL_ID_MESSAGE}
        </div>
      ) : null}
    </>
  );
}

export interface ChatTargetToggleProps {
  ariaLabel: string;
  value: DispatchTarget;
  disabled?: boolean;
  size?: 'default' | 'sm';
  onChange: (target: DispatchTarget) => void;
}

export function ChatTargetToggle({
  ariaLabel,
  value,
  disabled = false,
  size = 'default',
  onChange,
}: ChatTargetToggleProps) {
  const sizeClass = size === 'sm' ? ` ${controls.segmentBtnSm}` : '';

  return (
    /* biome-ignore lint/a11y/useSemanticElements: segmented control group styled with flexbox div */
    <div className={controls.segmented} role="group" aria-label={ariaLabel}>
      <button
        type="button"
        className={`${controls.segmentBtn}${sizeClass}${
          value === 'current' ? ` ${controls.segmentBtnActive}` : ''
        }`}
        aria-pressed={value === 'current'}
        disabled={disabled}
        onClick={() => onChange('current')}
      >
        Current chat
      </button>
      <button
        type="button"
        className={`${controls.segmentBtn}${sizeClass}${
          value === 'new' ? ` ${controls.segmentBtnActive}` : ''
        }`}
        aria-pressed={value === 'new'}
        disabled={disabled}
        onClick={() => onChange('new')}
      >
        New chat
      </button>
    </div>
  );
}
