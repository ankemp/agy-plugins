#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distPluginsDir = path.join(repoRoot, 'dist', 'plugins');
const outDir = path.join(repoRoot, 'dist', 'releases');

const DEFAULT_PLUGINS = ['agy-project-manager', 'agy-todo', 'agy-review-board'];

const args = process.argv.slice(2);
const requested = args.filter((a) => !a.startsWith('--'));
const plugins = requested.length > 0 ? requested : DEFAULT_PLUGINS;

fs.mkdirSync(outDir, { recursive: true });

for (const name of plugins) {
  const pluginDir = path.join(distPluginsDir, name);
  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`missing plugin.json in ${pluginDir} (run pnpm build first)`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const version = manifest.version || '0.0.0';
  const zipPath = path.join(outDir, `${name}-v${version}.zip`);

  fs.rmSync(zipPath, { force: true });
  // Zip contents of pluginDir so plugin.json sits at the archive root.
  const res = spawnSync('zip', ['-r', '-q', zipPath, '.', '-x', '*.DS_Store'], {
    cwd: pluginDir,
    stdio: 'inherit',
  });
  if (res.error) {
    throw new Error(`Failed to run zip: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`zip failed for ${name} with exit code ${res.status}`);
  }
  const sizeKb = (fs.statSync(zipPath).size / 1024).toFixed(1);
  console.log(`packaged ${path.relative(repoRoot, zipPath)} (${sizeKb} KiB)`);
}
