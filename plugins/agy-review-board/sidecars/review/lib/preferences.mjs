import fs from 'node:fs';
import path from 'node:path';
import { withFileLock, writeJsonAtomic } from '@agy/plugin-utils';
import {
  cloneDefaultPreferences,
  DEFAULT_MODEL_TIERS,
  DEFAULT_PREFERENCES,
  isValidModelId,
  MODEL_ID_REGEX,
  normalizeModelId,
  sanitizeLoadedPreferences,
  VALID_DISPATCH_TARGETS,
  validatePreferencesPatch,
} from '../shared/preferences-schema.mjs';

export {
  cloneDefaultPreferences,
  DEFAULT_MODEL_TIERS,
  DEFAULT_PREFERENCES,
  isValidModelId,
  MODEL_ID_REGEX,
  normalizeModelId,
  sanitizeLoadedPreferences,
  VALID_DISPATCH_TARGETS,
  validatePreferencesPatch,
};

function mergeActionPreference(current, patch) {
  if (!patch) return { ...current };
  return {
    model: Object.hasOwn(patch, 'model') ? patch.model : current.model,
    target: Object.hasOwn(patch, 'target') ? patch.target : current.target,
  };
}

function mergePreferences(current, patch) {
  return {
    version: 1,
    dispatch: {
      plan: mergeActionPreference(current.dispatch.plan, patch.dispatch?.plan),
      quickFix: mergeActionPreference(current.dispatch.quickFix, patch.dispatch?.quickFix),
    },
    navigation: {
      autoAdvanceTriage: Object.hasOwn(patch.navigation ?? {}, 'autoAdvanceTriage')
        ? patch.navigation.autoAdvanceTriage
        : current.navigation.autoAdvanceTriage,
    },
  };
}

/**
 * Creates a file-backed atomic preferences store persisting to `<dataDir>/preferences.json`
 * under `<dataDir>/.preferences.lock`.
 *
 * @param {string} dataDir
 */
export function createPreferencesStore(dataDir) {
  const prefsPath = path.join(dataDir, 'preferences.json');
  const lockPath = path.join(dataDir, '.preferences.lock');

  function load() {
    try {
      const rawText = fs.readFileSync(prefsPath, 'utf8');
      const parsed = JSON.parse(rawText);
      return sanitizeLoadedPreferences(parsed);
    } catch {
      return cloneDefaultPreferences();
    }
  }

  async function update(patch) {
    const validated = validatePreferencesPatch(patch);
    return withFileLock(lockPath, () => {
      const current = load();
      const next = mergePreferences(current, validated);
      writeJsonAtomic(prefsPath, next);
      return next;
    });
  }

  return { load, update };
}
