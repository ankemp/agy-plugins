import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverPlugins } from '../src/discover.mjs';
import { discoverPlugins as discoverPluginsFromIndex } from '../src/index.mjs';

function makeTempDir(prefix = 'agy-discover-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('discoverPlugins is re-exported from index.mjs', () => {
  assert.equal(discoverPluginsFromIndex, discoverPlugins);
});

test('discoverPlugins returns [] when pluginsDir does not exist', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const missingDir = path.join(dir, 'does-not-exist');
  assert.deepEqual(discoverPlugins(missingDir), []);
});

test('discoverPlugins ignores files and directories without plugin.json and sorts valid plugins alphabetically', (t) => {
  const pluginsDir = makeTempDir();
  t.after(() => fs.rmSync(pluginsDir, { recursive: true, force: true }));

  // Non-directory entries inside pluginsDir
  fs.writeFileSync(path.join(pluginsDir, 'README.md'), '# plugins\n', 'utf8');
  fs.writeFileSync(path.join(pluginsDir, 'plugin.json'), '{"name":"root"}\n', 'utf8');

  // Subdirectories without plugin.json
  fs.mkdirSync(path.join(pluginsDir, 'empty-dir'));
  fs.mkdirSync(path.join(pluginsDir, 'no-manifest'));
  fs.writeFileSync(path.join(pluginsDir, 'no-manifest', 'package.json'), '{}\n', 'utf8');

  // Valid plugin subdirectories created out of alphabetical order
  for (const name of ['zeta-plugin', 'alpha-plugin', 'middle-plugin']) {
    const dir = path.join(pluginsDir, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, 'plugin.json'),
      JSON.stringify({ name, version: '0.1.0' }),
      'utf8',
    );
  }

  assert.deepEqual(discoverPlugins(pluginsDir), ['alpha-plugin', 'middle-plugin', 'zeta-plugin']);
});

test('discoverPlugins returns [] for an empty directory', (t) => {
  const pluginsDir = makeTempDir();
  t.after(() => fs.rmSync(pluginsDir, { recursive: true, force: true }));

  assert.deepEqual(discoverPlugins(pluginsDir), []);
});
