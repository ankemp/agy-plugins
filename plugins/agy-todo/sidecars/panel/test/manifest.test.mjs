import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const panelDir = join(import.meta.dirname, '..');
const pluginRoot = join(panelDir, '..', '..');

const ALLOWED_PLUGIN_KEYS = new Set([
  'name',
  'description',
  'logo',
  'suggestedPrompts',
  'displayName',
  'version',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

test('plugin.json conforms to Antigravity plugin schema and references existing PNG logo', () => {
  const pkg = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
  assert.equal(pkg.name, 'agy-todo');
  assert.equal(pkg.displayName, 'AGY Todo');
  assert.equal(pkg.logo, 'assets/logo.png');
  assert.equal('suggestedPrompts' in pkg, false);
  for (const key of Object.keys(pkg)) {
    assert.ok(ALLOWED_PLUGIN_KEYS.has(key), `Disallowed plugin.json key: ${key}`);
  }
  const logoBytes = readFileSync(join(pluginRoot, pkg.logo));
  assert.ok(logoBytes.length >= 33, 'logo.png must be at least 33 bytes');
  assert.deepEqual(
    logoBytes.subarray(0, 8),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  assert.equal(logoBytes.toString('ascii', 12, 16), 'IHDR', 'logo.png must begin with IHDR chunk');
  const width = logoBytes.readUInt32BE(16);
  const height = logoBytes.readUInt32BE(20);
  assert.equal(width, height, `logo.png must be square (got ${width}x${height})`);
  assert.ok(width >= 128, `logo.png must be at least 128x128 (got ${width}x${height})`);
  assert.equal(
    logoBytes.subarray(logoBytes.length - 12).includes(Buffer.from('IEND', 'ascii')),
    true,
    'logo.png must end with an IEND chunk',
  );
});

test('sidecar.json uses snake_case AUX_PANE schema and ESM package.json', () => {
  const sidecar = JSON.parse(readFileSync(join(panelDir, 'sidecar.json'), 'utf8'));
  assert.equal(sidecar.command, 'node');
  assert.deepEqual(sidecar.args, ['main.mjs']);
  assert.equal(sidecar.restart_policy, 'always');
  assert.equal(sidecar.has_web_ui, true);
  assert.deepEqual(sidecar.ui_config?.views, [
    {
      path: '/',
      entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
      title: 'AGY Todo',
    },
  ]);
  const pluginPkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
  assert.equal(pluginPkg.type, 'module');
  assert.equal(existsSync(join(pluginRoot, '.gitignore')), true);
});

test('mcp_config.json and skills/todo/SKILL.md exist and follow plugin conventions', () => {
  const mcpConfig = JSON.parse(readFileSync(join(pluginRoot, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpConfig.mcpServers?.['agy-todo']?.command, 'node');
  assert.deepEqual(mcpConfig.mcpServers?.['agy-todo']?.args, ['${PLUGIN_ROOT}/mcp/server.mjs']);
  assert.equal(existsSync(join(pluginRoot, 'mcp', 'server.mjs')), true);

  const skillMd = readFileSync(join(pluginRoot, 'skills', 'todo', 'SKILL.md'), 'utf8');
  assert.match(skillMd, /^---\n[\s\S]*?\bname:\s*todo\b[\s\S]*?\bdescription:\s*[^\n]+/m);
  assert.match(skillMd, /save_file/);
  assert.match(skillMd, /edit_file/);
});
