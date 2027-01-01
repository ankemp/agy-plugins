export interface ModelOption {
  id: string;
  label: string;
}

export type DispatchTarget = 'current' | 'new';

export interface DispatchActionPreference {
  model: string | null;
  target: DispatchTarget;
}

export interface ReviewPreferences {
  version: 1;
  dispatch: {
    plan: DispatchActionPreference;
    quickFix: DispatchActionPreference;
  };
  navigation: {
    autoAdvanceTriage: boolean;
  };
}

export interface UpdatePreferencesRequest {
  dispatch?: {
    plan?: Partial<DispatchActionPreference>;
    quickFix?: Partial<DispatchActionPreference>;
  };
  navigation?: {
    autoAdvanceTriage?: boolean;
  };
}

export const MODEL_ID_REGEX: RegExp;
export const VALID_DISPATCH_TARGETS: readonly DispatchTarget[];
export const DEFAULT_MODEL_TIERS: readonly ModelOption[];
export const DEFAULT_PREFERENCES: ReviewPreferences;

export function cloneDefaultPreferences(): ReviewPreferences;
export function isValidModelId(value: unknown): boolean;
export function normalizeModelId(value: unknown): string | null;
export function validatePreferencesPatch(patch: unknown): UpdatePreferencesRequest;
export function sanitizeLoadedPreferences(raw: unknown): ReviewPreferences;
