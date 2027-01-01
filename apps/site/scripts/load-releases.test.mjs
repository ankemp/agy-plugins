import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareSemver } from '../../../scripts/lib/changelog.mjs';
import { loadCatalog } from './load-catalog.mjs';
import {
  PLUGIN_ORDER,
  isSiteVisibleRelease,
  loadReleases,
  toReleaseAnchorId,
} from './load-releases.mjs';

const __dirname = import.meta.dirname;
const repoRoot = path.resolve(__dirname, '../../..');

const RELEASES_URL = 'https://github.com/ankemp/agy-plugins/releases';

function createFixtureRepo({ plugins, changelogs }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-site-releases-'));
  for (const [name, content] of Object.entries(changelogs)) {
    const pluginDir = path.join(dir, 'plugins', name);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'CHANGELOG.md'), content, 'utf8');
  }
  const catalog = {
    releasesUrl: RELEASES_URL,
    plugins,
  };
  return { dir, catalog };
}

function pluginOrderIndex(pluginName) {
  const idx = PLUGIN_ORDER.indexOf(pluginName);
  return idx === -1 ? PLUGIN_ORDER.length : idx;
}

function assertSorted(entries) {
  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1];
    const curr = entries[i];
    if (prev.date !== curr.date) {
      assert.ok(
        prev.date > curr.date,
        `expected ${prev.pluginName}@${prev.version} (${prev.date}) before ${curr.pluginName}@${curr.version} (${curr.date})`,
      );
      continue;
    }
    const prevOrder = pluginOrderIndex(prev.pluginName);
    const currOrder = pluginOrderIndex(curr.pluginName);
    if (prevOrder !== currOrder) {
      assert.ok(
        prevOrder < currOrder,
        `expected ${prev.pluginName} (order ${prevOrder}) before ${curr.pluginName} (order ${currOrder}) on ${prev.date}`,
      );
      continue;
    }
    if (prev.pluginName !== curr.pluginName) {
      assert.ok(
        prev.pluginName < curr.pluginName,
        `expected unknown plugin ${prev.pluginName} before ${curr.pluginName} on ${prev.date}`,
      );
      continue;
    }
    assert.ok(
      compareSemver(prev.version, curr.version) > 0,
      `expected ${prev.pluginName}@${prev.version} before ${curr.pluginName}@${curr.version} on ${prev.date}`,
    );
  }
}

const FIXTURE_PLUGINS = [
  { name: 'agy-review-board', displayName: 'Review Board', version: '0.6.1' },
  { name: 'agy-todo', displayName: 'Todo', version: '1.2.1' },
  { name: 'agy-project-manager', displayName: 'Project Manager', version: '0.4.0' },
];

const FIXTURE_CHANGELOGS = {
  'agy-review-board': `# Changelog

## v0.6.1 - 2026-12-30

Patch fix for turn capture.

## v0.6.0 - 2026-12-30

Per-turn diff history release.

### Highlights

- **Per-turn diffs**: Captures before/after snapshots.
  - Supports image deltas.

### Changes

Introduces turn storage.

- Adds \`turns.json\` watcher.

### Upgrade Notes

- Legacy rounds normalize automatically.

## v0.5.2 - 2026-12-29

Patch fix for 403 error.

## v0.5.1 - 2026-12-29

Patch security hardening.

## v0.5.0 - 2026-12-27

Keyboard navigation overhaul.

### Highlights

- Adds roving tablist.

## v0.4.0 - 2026-12-25 (v0.1.0)

Initial release of agy-review-board.
`,
  'agy-todo': `# Changelog

## v1.2.1 - 2026-12-30

Patch focus restoration fix.

## v1.2.0 - 2026-12-29

Server hardening and Kanban perf.

### Highlights

- Adds visibility poller.

## v1.1.0 - 2026-12-27

Opt-in Kanban board.

## v1.0.0 - 2026-12-25 (v0.1.0)

Initial release of agy-todo.
`,
  'agy-project-manager': `# Changelog

## v0.4.0 - 2026-12-29

Tool cancellation handling and theme alignment.

### Highlights

- Registers \`ontoolcancelled\`.

## v0.3.0 - 2026-12-27

Lazy cruft inspection.

## v0.2.1 - 2026-12-25 (v0.1.0)

Initial patch release of agy-project-manager.
`,
};

test('toReleaseAnchorId produces dot-free stable anchor ids', () => {
  assert.equal(toReleaseAnchorId('agy-review-board', '0.6.0'), 'release-agy-review-board-v0-6-0');
  assert.equal(toReleaseAnchorId('agy-todo', '1.0.0-rc.1'), 'release-agy-todo-v1-0-0-rc-1');
  assert.equal(toReleaseAnchorId('agy-review-board', '0.6.0').includes('.'), false);
});

test('isSiteVisibleRelease allows only non-prerelease .0 releases', () => {
  assert.equal(isSiteVisibleRelease({ patch: 0, isPrerelease: false }), true);
  assert.equal(isSiteVisibleRelease({ patch: 1, isPrerelease: false }), false);
  assert.equal(isSiteVisibleRelease({ patch: 0, isPrerelease: true }), false);
});

test('loadReleases filters, maps, and sorts deterministic 3-plugin 13-entry fixture', () => {
  const { dir, catalog } = createFixtureRepo({
    plugins: FIXTURE_PLUGINS,
    changelogs: FIXTURE_CHANGELOGS,
  });

  try {
    const result = loadReleases(dir, catalog);
    assert.equal(result.releasesUrl, RELEASES_URL);
    assert.equal(result.totalCount, 13);
    assert.equal(result.includedCount, 8);
    assert.equal(result.entries.length, 8);

    assertSorted(result.entries);

    const first = result.entries[0];
    assert.equal(first.id, 'release-agy-review-board-v0-6-0');
    assert.equal(first.pluginName, 'agy-review-board');
    assert.equal(first.pluginDisplayName, 'Review Board');
    assert.equal(first.version, '0.6.0');
    assert.equal(first.date, '2026-12-30');
    assert.equal(first.tag, 'agy-review-board-v0.6.0');
    assert.equal(first.releaseUrl, `${RELEASES_URL}/tag/agy-review-board-v0.6.0`);
    assert.equal(first.summary, 'Per-turn diff history release.');
    assert.deepEqual(first.highlights, [
      {
        text: '**Per-turn diffs**: Captures before/after snapshots.',
        children: ['Supports image deltas.'],
      },
    ]);
    assert.deepEqual(first.details, [
      {
        heading: 'Changes',
        kind: 'changes',
        items: [{ text: 'Adds `turns.json` watcher.', children: [] }],
        paragraphs: ['Introduces turn storage.'],
      },
      {
        heading: 'Upgrade Notes',
        kind: 'upgradeNotes',
        items: [{ text: 'Legacy rounds normalize automatically.', children: [] }],
        paragraphs: [],
      },
    ]);
    assert.equal(first.hasUpgradeNotes, true);

    const sameDay20261227 = result.entries
      .filter((entry) => entry.date === '2026-12-27')
      .map((entry) => entry.pluginName);
    assert.deepEqual(sameDay20261227, ['agy-review-board', 'agy-todo', 'agy-project-manager']);

    const taggedOverride = result.entries.find(
      (entry) => entry.pluginName === 'agy-review-board' && entry.version === '0.4.0',
    );
    assert.ok(taggedOverride);
    assert.equal(taggedOverride.tag, 'v0.1.0');
    assert.equal(taggedOverride.releaseUrl, `${RELEASES_URL}/tag/v0.1.0`);
    assert.equal(taggedOverride.hasUpgradeNotes, false);
    assert.deepEqual(taggedOverride.highlights, []);
    assert.deepEqual(taggedOverride.details, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadReleases excludes prereleases, withholds unreleased entries, and orders unknown plugins last', () => {
  const { dir, catalog } = createFixtureRepo({
    plugins: [
      { name: 'z-extra', displayName: 'Z Extra', version: '2.0.0' },
      { name: 'a-extra', displayName: 'A Extra', version: '1.0.0' },
      { name: 'agy-todo', displayName: 'Todo', version: '1.0.0' },
    ],
    changelogs: {
      'z-extra': `# Changelog

## v2.0.0 - 2026-12-28

Z release.

## v1.0.0 - 2026-12-28

Z older release.
`,
      'a-extra': `# Changelog

## v1.0.0 - 2026-12-28

A release.

## v1.0.0-rc.1 - 2026-12-27

Prerelease candidate.
`,
      'agy-todo': `# Changelog

## v2.0.0 - 2026-12-31

Unreleased entry newer than marketplace.json.

## v1.0.0 - 2026-12-28

Published release.
`,
    },
  });

  try {
    const result = loadReleases(dir, catalog);
    assert.equal(result.totalCount, 6);
    assert.equal(result.includedCount, 4);
    assert.deepEqual(
      result.entries.map((e) => `${e.pluginName}@${e.version}`),
      ['agy-todo@1.0.0', 'a-extra@1.0.0', 'z-extra@2.0.0', 'z-extra@1.0.0'],
    );
    assertSorted(result.entries);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadReleases fails fast on missing CHANGELOG.md or invalid syntax', () => {
  const missingFixture = createFixtureRepo({
    plugins: [{ name: 'missing-plugin', displayName: 'Missing', version: '1.0.0' }],
    changelogs: {},
  });
  const invalidFixture = createFixtureRepo({
    plugins: [{ name: 'bad-plugin', displayName: 'Bad', version: '1.0.0' }],
    changelogs: {
      'bad-plugin': '# Changelog\n\n## invalid heading\n\nBody.\n',
    },
  });

  try {
    assert.throws(
      () => loadReleases(missingFixture.dir, missingFixture.catalog),
      /CHANGELOG\.md|missing-plugin/i,
    );
    assert.throws(
      () => loadReleases(invalidFixture.dir, invalidFixture.catalog),
      /malformed release heading/i,
    );
  } finally {
    fs.rmSync(missingFixture.dir, { recursive: true, force: true });
    fs.rmSync(invalidFixture.dir, { recursive: true, force: true });
  }
});

test('loadReleases loads live repository changelogs with release-agnostic invariants', () => {
  const catalog = loadCatalog(repoRoot);
  const result = loadReleases(repoRoot, catalog);

  assert.equal(result.releasesUrl, catalog.releasesUrl);
  assert.ok(result.totalCount >= 13, `expected totalCount >= 13, got ${result.totalCount}`);
  assert.ok(result.includedCount >= 8, `expected includedCount >= 8, got ${result.includedCount}`);
  assert.equal(result.entries.length, result.includedCount);

  for (const entry of result.entries) {
    assert.match(entry.version, /^\d+\.\d+\.0$/);
    assert.equal(entry.id.includes('.'), false);
    assert.equal(entry.releaseUrl, `${catalog.releasesUrl}/tag/${entry.tag}`);
  }

  assertSorted(result.entries);

  const keys = new Set(result.entries.map((e) => `${e.pluginName}@${e.version}`));
  const expectedVisible = [
    'agy-review-board@0.6.0',
    'agy-review-board@0.5.0',
    'agy-review-board@0.4.0',
    'agy-todo@1.2.0',
    'agy-todo@1.1.0',
    'agy-todo@1.0.0',
    'agy-project-manager@0.4.0',
    'agy-project-manager@0.3.0',
  ];
  for (const key of expectedVisible) {
    assert.ok(keys.has(key), `expected historical visible release ${key}`);
  }

  const excludedPatches = [
    'agy-review-board@0.6.1',
    'agy-review-board@0.5.2',
    'agy-review-board@0.5.1',
    'agy-todo@1.2.1',
    'agy-project-manager@0.2.1',
  ];
  for (const key of excludedPatches) {
    assert.equal(keys.has(key), false, `expected patch release ${key} to be excluded`);
  }
});
