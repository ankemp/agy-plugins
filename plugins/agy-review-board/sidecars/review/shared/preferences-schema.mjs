export const MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;

export const VALID_DISPATCH_TARGETS = Object.freeze(['current', 'new']);

export const DEFAULT_MODEL_TIERS = Object.freeze([
  Object.freeze({ id: 'pro', label: 'Pro (tier)' }),
  Object.freeze({ id: 'flash', label: 'Flash (tier)' }),
  Object.freeze({ id: 'flash_lite', label: 'Flash Lite (tier)' }),
]);

export const DEFAULT_PREFERENCES = Object.freeze({
  version: 1,
  dispatch: Object.freeze({
    plan: Object.freeze({ model: null, target: 'current' }),
    quickFix: Object.freeze({ model: null, target: 'current' }),
  }),
  navigation: Object.freeze({
    autoAdvanceTriage: true,
  }),
});

const TOP_LEVEL_KEYS = new Set(['dispatch', 'navigation']);
const DISPATCH_KEYS = new Set(['plan', 'quickFix']);
const ACTION_KEYS = new Set(['model', 'target']);
const NAVIGATION_KEYS = new Set(['autoAdvanceTriage']);

function createInvalidPreferenceError(message) {
  const err = new Error(message);
  err.code = 'INVALID_PREFERENCE';
  return err;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(obj, allowed, context) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw createInvalidPreferenceError(`Unknown preference key "${key}" in ${context}`);
    }
  }
}

/**
 * Returns a fresh mutable clone of `DEFAULT_PREFERENCES`.
 */
export function cloneDefaultPreferences() {
  return {
    version: 1,
    dispatch: {
      plan: {
        model: DEFAULT_PREFERENCES.dispatch.plan.model,
        target: DEFAULT_PREFERENCES.dispatch.plan.target,
      },
      quickFix: {
        model: DEFAULT_PREFERENCES.dispatch.quickFix.model,
        target: DEFAULT_PREFERENCES.dispatch.quickFix.target,
      },
    },
    navigation: {
      autoAdvanceTriage: DEFAULT_PREFERENCES.navigation.autoAdvanceTriage,
    },
  };
}

/**
 * Returns true when `value` is a valid model ID string matching `MODEL_ID_REGEX`.
 */
export function isValidModelId(value) {
  return typeof value === 'string' && MODEL_ID_REGEX.test(value);
}

/**
 * Normalizes a model ID input: returns `null` for `null`, `undefined`, or blank strings;
 * trims valid strings; throws with `code = 'INVALID_PREFERENCE'` on invalid non-empty values.
 */
export function normalizeModelId(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw createInvalidPreferenceError('Model ID must be a string or null');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!MODEL_ID_REGEX.test(trimmed)) {
    throw createInvalidPreferenceError(`Invalid model ID: "${trimmed}"`);
  }
  return trimmed;
}

function validateActionPatch(rawAction, context) {
  if (!isPlainObject(rawAction)) {
    throw createInvalidPreferenceError(`${context} must be a plain object`);
  }
  assertAllowedKeys(rawAction, ACTION_KEYS, context);
  const out = {};
  if (Object.hasOwn(rawAction, 'model') && rawAction.model !== undefined) {
    out.model = normalizeModelId(rawAction.model);
  }
  if (Object.hasOwn(rawAction, 'target') && rawAction.target !== undefined) {
    if (
      typeof rawAction.target !== 'string' ||
      !VALID_DISPATCH_TARGETS.includes(rawAction.target)
    ) {
      throw createInvalidPreferenceError(
        `Invalid dispatch target in ${context}: expected one of ${VALID_DISPATCH_TARGETS.join(', ')}`,
      );
    }
    out.target = rawAction.target;
  }
  return out;
}

/**
 * Strictly validates an `UpdatePreferencesRequest` patch object.
 * Rejects non-plain objects and unknown keys at every level with `code = 'INVALID_PREFERENCE'`.
 */
export function validatePreferencesPatch(patch) {
  if (!isPlainObject(patch)) {
    throw createInvalidPreferenceError('Preferences patch must be a plain object');
  }
  assertAllowedKeys(patch, TOP_LEVEL_KEYS, 'preferences');

  const out = {};

  if (Object.hasOwn(patch, 'dispatch') && patch.dispatch !== undefined) {
    if (!isPlainObject(patch.dispatch)) {
      throw createInvalidPreferenceError('dispatch must be a plain object');
    }
    assertAllowedKeys(patch.dispatch, DISPATCH_KEYS, 'dispatch');
    const dispatchOut = {};
    if (Object.hasOwn(patch.dispatch, 'plan') && patch.dispatch.plan !== undefined) {
      dispatchOut.plan = validateActionPatch(patch.dispatch.plan, 'dispatch.plan');
    }
    if (Object.hasOwn(patch.dispatch, 'quickFix') && patch.dispatch.quickFix !== undefined) {
      dispatchOut.quickFix = validateActionPatch(patch.dispatch.quickFix, 'dispatch.quickFix');
    }
    out.dispatch = dispatchOut;
  }

  if (Object.hasOwn(patch, 'navigation') && patch.navigation !== undefined) {
    if (!isPlainObject(patch.navigation)) {
      throw createInvalidPreferenceError('navigation must be a plain object');
    }
    assertAllowedKeys(patch.navigation, NAVIGATION_KEYS, 'navigation');
    const navigationOut = {};
    if (
      Object.hasOwn(patch.navigation, 'autoAdvanceTriage') &&
      patch.navigation.autoAdvanceTriage !== undefined
    ) {
      if (typeof patch.navigation.autoAdvanceTriage !== 'boolean') {
        throw createInvalidPreferenceError('navigation.autoAdvanceTriage must be a boolean');
      }
      navigationOut.autoAdvanceTriage = patch.navigation.autoAdvanceTriage;
    }
    out.navigation = navigationOut;
  }

  return out;
}

function sanitizeLoadedAction(rawAction, defaults) {
  const out = { model: defaults.model, target: defaults.target };
  if (!isPlainObject(rawAction)) return out;
  if (rawAction.model === null) {
    out.model = null;
  } else if (typeof rawAction.model === 'string') {
    const trimmed = rawAction.model.trim();
    if (trimmed.length === 0) {
      out.model = null;
    } else if (MODEL_ID_REGEX.test(trimmed)) {
      out.model = trimmed;
    }
  }
  if (typeof rawAction.target === 'string' && VALID_DISPATCH_TARGETS.includes(rawAction.target)) {
    out.target = rawAction.target;
  }
  return out;
}

/**
 * Forgiving reader that coerces corrupt or partial JSON loaded from disk back to valid defaults
 * without throwing.
 */
export function sanitizeLoadedPreferences(raw) {
  const defaults = cloneDefaultPreferences();
  if (!isPlainObject(raw)) return defaults;

  const dispatch = isPlainObject(raw.dispatch) ? raw.dispatch : null;
  const navigation = isPlainObject(raw.navigation) ? raw.navigation : null;

  return {
    version: 1,
    dispatch: {
      plan: sanitizeLoadedAction(dispatch?.plan, defaults.dispatch.plan),
      quickFix: sanitizeLoadedAction(dispatch?.quickFix, defaults.dispatch.quickFix),
    },
    navigation: {
      autoAdvanceTriage:
        typeof navigation?.autoAdvanceTriage === 'boolean'
          ? navigation.autoAdvanceTriage
          : defaults.navigation.autoAdvanceTriage,
    },
  };
}
