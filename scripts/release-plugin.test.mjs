import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkReleaseChangelogAndWorkingTree } from './release-plugin.mjs';

function makeTempRepo(t, { plugin = 'agy-demo', changelog = null } = {}) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-release-plugin-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const pluginDir = path.join(repoRoot, 'plugins', plugin);
  fs.mkdirSync(pluginDir, { recursive: true });
  const changelogPath = path.join(pluginDir, 'CHANGELOG.md');
  if (changelog !== null) {
    fs.writeFileSync(changelogPath, changelog, 'utf8');
  }
  return { repoRoot, pluginDir, changelogPath };
}

const VALID_CHANGELOG = `# Changelog

## v1.2.0 - 2026-12-31

Adds a new demo command.

### Highlights

- Adds \`demo\` command.
`;

test('fails when CHANGELOG.md is missing for both dryRun false and true', (t) => {
  const { repoRoot } = makeTempRepo(t);
  for (const dryRun of [false, true]) {
    assert.throws(
      () =>
        checkReleaseChangelogAndWorkingTree({
          repoRoot,
          plugin: 'agy-demo',
          nextVersion: '1.2.0',
          porcelainZOutput: '',
          allowDirty: false,
          dryRun,
        }),
      (err) => {
        assert.match(err.message, /plugins\/agy-demo\/CHANGELOG\.md/);
        assert.match(err.message, /1\.2\.0/);
        return true;
      },
    );
  }
});

test('fails when target version entry is missing for both dryRun false and true', (t) => {
  const { repoRoot } = makeTempRepo(t, { changelog: VALID_CHANGELOG });
  for (const dryRun of [false, true]) {
    assert.throws(
      () =>
        checkReleaseChangelogAndWorkingTree({
          repoRoot,
          plugin: 'agy-demo',
          nextVersion: '1.3.0',
          porcelainZOutput: '',
          allowDirty: false,
          dryRun,
        }),
      (err) => {
        assert.match(err.message, /plugins\/agy-demo\/CHANGELOG\.md/);
        assert.match(err.message, /1\.3\.0/);
        return true;
      },
    );
  }
});

test('succeeds with valid entry and clean working tree', (t) => {
  const { repoRoot, changelogPath } = makeTempRepo(t, { changelog: VALID_CHANGELOG });
  const result = checkReleaseChangelogAndWorkingTree({
    repoRoot,
    plugin: 'agy-demo',
    nextVersion: '1.2.0',
    porcelainZOutput: '',
    allowDirty: false,
    dryRun: false,
  });

  assert.equal(result.changelogPath, changelogPath);
  assert.equal(result.shouldStageChangelog, false);
  assert.equal(result.entry.version, '1.2.0');
  assert.equal(result.entry.date, '2026-12-31');
});

test('allows sole modified CHANGELOG.md and flags it for staging', (t) => {
  const { repoRoot, changelogPath } = makeTempRepo(t, { changelog: VALID_CHANGELOG });
  const result = checkReleaseChangelogAndWorkingTree({
    repoRoot,
    plugin: 'agy-demo',
    nextVersion: '1.2.0',
    porcelainZOutput: ' M plugins/agy-demo/CHANGELOG.md\0',
    allowDirty: false,
    dryRun: false,
  });

  assert.equal(result.changelogPath, changelogPath);
  assert.equal(result.shouldStageChangelog, true);
  assert.equal(result.entry.version, '1.2.0');
});

test('allows sole untracked CHANGELOG.md and flags it for staging', (t) => {
  const { repoRoot, changelogPath } = makeTempRepo(t, { changelog: VALID_CHANGELOG });
  const result = checkReleaseChangelogAndWorkingTree({
    repoRoot,
    plugin: 'agy-demo',
    nextVersion: '1.2.0',
    porcelainZOutput: '?? plugins/agy-demo/CHANGELOG.md\0',
    allowDirty: false,
    dryRun: false,
  });

  assert.equal(result.changelogPath, changelogPath);
  assert.equal(result.shouldStageChangelog, true);
  assert.equal(result.entry.version, '1.2.0');
});

test('throws on unexpected dirty paths when allowDirty and dryRun are false', (t) => {
  const { repoRoot } = makeTempRepo(t, { changelog: VALID_CHANGELOG });
  assert.throws(
    () =>
      checkReleaseChangelogAndWorkingTree({
        repoRoot,
        plugin: 'agy-demo',
        nextVersion: '1.2.0',
        porcelainZOutput: ' M plugins/agy-demo/CHANGELOG.md\0 M README.md\0?? notes.txt\0',
        allowDirty: false,
        dryRun: false,
      }),
    (err) => {
      assert.match(err.message, /README\.md/);
      assert.match(err.message, /notes\.txt/);
      return true;
    },
  );
});

test('allows unexpected dirty paths when allowDirty is true or dryRun is true', (t) => {
  const { repoRoot, changelogPath } = makeTempRepo(t, { changelog: VALID_CHANGELOG });
  const porcelainZOutput = ' M plugins/agy-demo/CHANGELOG.md\0 M README.md\0';

  const withAllowDirty = checkReleaseChangelogAndWorkingTree({
    repoRoot,
    plugin: 'agy-demo',
    nextVersion: '1.2.0',
    porcelainZOutput,
    allowDirty: true,
    dryRun: false,
  });
  assert.equal(withAllowDirty.changelogPath, changelogPath);
  assert.equal(withAllowDirty.shouldStageChangelog, true);

  const withDryRun = checkReleaseChangelogAndWorkingTree({
    repoRoot,
    plugin: 'agy-demo',
    nextVersion: '1.2.0',
    porcelainZOutput,
    allowDirty: false,
    dryRun: true,
  });
  assert.equal(withDryRun.changelogPath, changelogPath);
  assert.equal(withDryRun.shouldStageChangelog, true);
});
