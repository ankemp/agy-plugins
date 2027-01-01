import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  cloneDefaultPreferences,
  createPreferencesStore,
  DEFAULT_MODEL_TIERS,
  DEFAULT_PREFERENCES,
  isValidModelId,
  MODEL_ID_REGEX,
  normalizeModelId,
  sanitizeLoadedPreferences,
  VALID_DISPATCH_TARGETS,
  validatePreferencesPatch,
} from '../sidecars/review/lib/preferences.mjs';
import * as schema from '../sidecars/review/shared/preferences-schema.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-prefs-'));
}

describe('preferences-schema', () => {
  it('re-exports all schema symbols from lib/preferences.mjs', () => {
    assert.equal(MODEL_ID_REGEX, schema.MODEL_ID_REGEX);
    assert.equal(VALID_DISPATCH_TARGETS, schema.VALID_DISPATCH_TARGETS);
    assert.equal(DEFAULT_MODEL_TIERS, schema.DEFAULT_MODEL_TIERS);
    assert.equal(DEFAULT_PREFERENCES, schema.DEFAULT_PREFERENCES);
    assert.equal(cloneDefaultPreferences, schema.cloneDefaultPreferences);
    assert.equal(isValidModelId, schema.isValidModelId);
    assert.equal(normalizeModelId, schema.normalizeModelId);
    assert.equal(validatePreferencesPatch, schema.validatePreferencesPatch);
    assert.equal(sanitizeLoadedPreferences, schema.sanitizeLoadedPreferences);
  });

  it('freezes defaults and returns independent clones', () => {
    assert.equal(Object.isFrozen(DEFAULT_PREFERENCES), true);
    assert.equal(Object.isFrozen(DEFAULT_PREFERENCES.dispatch), true);
    assert.equal(Object.isFrozen(DEFAULT_PREFERENCES.dispatch.plan), true);
    assert.equal(Object.isFrozen(DEFAULT_PREFERENCES.dispatch.quickFix), true);
    assert.equal(Object.isFrozen(DEFAULT_PREFERENCES.navigation), true);
    assert.equal(Object.isFrozen(DEFAULT_MODEL_TIERS), true);
    assert.equal(Object.isFrozen(VALID_DISPATCH_TARGETS), true);

    assert.deepEqual(VALID_DISPATCH_TARGETS, ['current', 'new']);
    assert.deepEqual(DEFAULT_MODEL_TIERS, [
      { id: 'pro', label: 'Pro (tier)' },
      { id: 'flash', label: 'Flash (tier)' },
      { id: 'flash_lite', label: 'Flash Lite (tier)' },
    ]);

    const a = cloneDefaultPreferences();
    const b = cloneDefaultPreferences();
    assert.deepEqual(a, DEFAULT_PREFERENCES);
    assert.notEqual(a, b);
    assert.notEqual(a.dispatch, b.dispatch);
    assert.notEqual(a.dispatch.plan, b.dispatch.plan);
    assert.notEqual(a.dispatch.quickFix, b.dispatch.quickFix);
    assert.notEqual(a.navigation, b.navigation);
    a.dispatch.plan.model = 'pro';
    a.navigation.autoAdvanceTriage = false;
    assert.equal(b.dispatch.plan.model, null);
    assert.equal(b.navigation.autoAdvanceTriage, true);
  });

  it('validates and normalizes model IDs strictly', () => {
    for (const valid of [
      'pro',
      'flash',
      'flash_lite',
      'gemini-4-neon-high',
      'claude-opus-5-5-high',
      'provider/model:v1',
      'a'.repeat(128),
    ]) {
      assert.equal(isValidModelId(valid), true, `expected valid: ${valid}`);
      assert.equal(normalizeModelId(valid), valid);
    }

    assert.equal(normalizeModelId(null), null);
    assert.equal(normalizeModelId(undefined), null);
    assert.equal(normalizeModelId(''), null);
    assert.equal(normalizeModelId('   '), null);
    assert.equal(normalizeModelId('  gemini-4-neon-high  '), 'gemini-4-neon-high');

    for (const invalid of [
      '--model=x',
      '-x',
      'model with space',
      'model\nwith\nnewline',
      'model\twith\ttab',
      'model\x00null',
      'a'.repeat(129),
    ]) {
      assert.equal(isValidModelId(invalid), false, `expected invalid: ${JSON.stringify(invalid)}`);
      assert.throws(
        () => normalizeModelId(invalid),
        (err) => err?.code === 'INVALID_PREFERENCE',
      );
    }

    for (const nonString of [123, true, {}, []]) {
      assert.equal(isValidModelId(nonString), false);
      assert.throws(
        () => normalizeModelId(nonString),
        (err) => err?.code === 'INVALID_PREFERENCE',
      );
    }
  });

  it('validates patches and rejects non-plain objects and unknown keys', () => {
    assert.deepEqual(validatePreferencesPatch({}), {});
    assert.deepEqual(
      validatePreferencesPatch({
        dispatch: {
          plan: { model: '  gemini-4-neon-high  ', target: 'new' },
          quickFix: { model: '' },
        },
        navigation: { autoAdvanceTriage: false },
      }),
      {
        dispatch: {
          plan: { model: 'gemini-4-neon-high', target: 'new' },
          quickFix: { model: null },
        },
        navigation: { autoAdvanceTriage: false },
      },
    );

    const invalidPatches = [
      null,
      undefined,
      [],
      'str',
      42,
      { quickFix: { model: 'pro' } },
      { dispatch: null },
      { dispatch: [] },
      { dispatch: { 'quick-fix': { model: 'pro' } } },
      { dispatch: { plan: null } },
      { dispatch: { plan: [] } },
      { dispatch: { plan: { extra: true } } },
      { dispatch: { plan: { model: '--bad' } } },
      { dispatch: { plan: { target: 'sidecar' } } },
      { dispatch: { quickFix: { target: 123 } } },
      { navigation: null },
      { navigation: [] },
      { navigation: { extra: true } },
      { navigation: { autoAdvanceTriage: 'yes' } },
    ];

    for (const patch of invalidPatches) {
      assert.throws(
        () => validatePreferencesPatch(patch),
        (err) => err?.code === 'INVALID_PREFERENCE',
        `expected INVALID_PREFERENCE for ${JSON.stringify(patch)}`,
      );
    }
  });

  it('sanitizes corrupt or partial loaded JSON without throwing', () => {
    assert.deepEqual(sanitizeLoadedPreferences(null), DEFAULT_PREFERENCES);
    assert.deepEqual(sanitizeLoadedPreferences([]), DEFAULT_PREFERENCES);
    assert.deepEqual(sanitizeLoadedPreferences('bad'), DEFAULT_PREFERENCES);
    assert.deepEqual(
      sanitizeLoadedPreferences({
        version: 999,
        dispatch: {
          plan: { model: '--bad', target: 'invalid' },
          quickFix: { model: '  pro  ', target: 'new' },
        },
        navigation: { autoAdvanceTriage: 'nope' },
      }),
      {
        version: 1,
        dispatch: {
          plan: { model: null, target: 'current' },
          quickFix: { model: 'pro', target: 'new' },
        },
        navigation: { autoAdvanceTriage: true },
      },
    );
  });
});

describe('createPreferencesStore', () => {
  it('returns fresh defaults when file is missing or corrupt', (t) => {
    const dataDir = makeTempDir();
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const store = createPreferencesStore(dataDir);
    const first = store.load();
    assert.deepEqual(first, DEFAULT_PREFERENCES);
    first.navigation.autoAdvanceTriage = false;
    assert.equal(store.load().navigation.autoAdvanceTriage, true);

    const prefsPath = path.join(dataDir, 'preferences.json');
    fs.writeFileSync(prefsPath, '{not valid json', 'utf8');
    assert.deepEqual(store.load(), DEFAULT_PREFERENCES);

    fs.writeFileSync(prefsPath, '["not", "an", "object"]', 'utf8');
    assert.deepEqual(store.load(), DEFAULT_PREFERENCES);

    fs.writeFileSync(
      prefsPath,
      JSON.stringify({
        dispatch: {
          plan: { model: 'gemini-4-neon-high', target: 'bogus' },
        },
      }),
      'utf8',
    );
    assert.deepEqual(store.load(), {
      version: 1,
      dispatch: {
        plan: { model: 'gemini-4-neon-high', target: 'current' },
        quickFix: { model: null, target: 'current' },
      },
      navigation: { autoAdvanceTriage: true },
    });
  });

  it('merges partial updates atomically with no leftover temp files', async (t) => {
    const dataDir = makeTempDir();
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const store = createPreferencesStore(dataDir);
    const afterPlan = await store.update({
      dispatch: { plan: { model: 'gemini-4-neon-high' } },
    });
    assert.deepEqual(afterPlan, {
      version: 1,
      dispatch: {
        plan: { model: 'gemini-4-neon-high', target: 'current' },
        quickFix: { model: null, target: 'current' },
      },
      navigation: { autoAdvanceTriage: true },
    });

    const afterSecond = await store.update({
      dispatch: { quickFix: { target: 'new' } },
      navigation: { autoAdvanceTriage: false },
    });
    assert.deepEqual(afterSecond, {
      version: 1,
      dispatch: {
        plan: { model: 'gemini-4-neon-high', target: 'current' },
        quickFix: { model: null, target: 'new' },
      },
      navigation: { autoAdvanceTriage: false },
    });
    assert.deepEqual(store.load(), afterSecond);

    const entries = fs.readdirSync(dataDir);
    assert.deepEqual(entries, ['preferences.json']);
  });

  it('serializes concurrent update() calls via .preferences.lock', async (t) => {
    const dataDir = makeTempDir();
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const store = createPreferencesStore(dataDir);
    await Promise.all([
      store.update({ dispatch: { plan: { model: 'pro' } } }),
      store.update({ dispatch: { plan: { target: 'new' } } }),
      store.update({ dispatch: { quickFix: { model: 'flash' } } }),
      store.update({ dispatch: { quickFix: { target: 'new' } } }),
      store.update({ navigation: { autoAdvanceTriage: false } }),
    ]);

    assert.deepEqual(store.load(), {
      version: 1,
      dispatch: {
        plan: { model: 'pro', target: 'new' },
        quickFix: { model: 'flash', target: 'new' },
      },
      navigation: { autoAdvanceTriage: false },
    });
    assert.deepEqual(fs.readdirSync(dataDir), ['preferences.json']);
  });

  it('rejects invalid updates without mutating persisted state', async (t) => {
    const dataDir = makeTempDir();
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const store = createPreferencesStore(dataDir);
    await store.update({ dispatch: { plan: { model: 'pro', target: 'new' } } });

    await assert.rejects(
      () => store.update({ dispatch: { plan: { model: '--bad' } } }),
      (err) => err?.code === 'INVALID_PREFERENCE',
    );
    await assert.rejects(
      () => store.update({ unknown: true }),
      (err) => err?.code === 'INVALID_PREFERENCE',
    );
    await assert.rejects(
      () => store.update({ navigation: { autoAdvanceTriage: 'false' } }),
      (err) => err?.code === 'INVALID_PREFERENCE',
    );

    assert.deepEqual(store.load(), {
      version: 1,
      dispatch: {
        plan: { model: 'pro', target: 'new' },
        quickFix: { model: null, target: 'current' },
      },
      navigation: { autoAdvanceTriage: true },
    });
  });
});
