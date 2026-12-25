#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginsSourceDir = path.join(repoRoot, 'plugins');
const distPluginsDir = path.join(repoRoot, 'dist', 'plugins');
const outDir = path.join(repoRoot, 'dist', 'releases');

function discoverPlugins() {
  if (!fs.existsSync(pluginsSourceDir)) return [];
  return fs
    .readdirSync(pluginsSourceDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && fs.existsSync(path.join(pluginsSourceDir, entry.name, 'plugin.json')),
    )
    .map((entry) => entry.name)
    .sort();
}

const knownPlugins = discoverPlugins();
const args = process.argv.slice(2);
const requested = args.filter((a) => !a.startsWith('--'));
const plugins = requested.length > 0 ? requested : knownPlugins;

if (plugins.length === 0) {
  console.error('No plugins found under plugins/*/plugin.json');
  process.exit(1);
}

for (const name of plugins) {
  if (!knownPlugins.includes(name)) {
    console.error(`Unknown plugin "${name}". Available plugins: ${knownPlugins.join(', ')}`);
    process.exit(1);
  }
}

// Clear stale release outputs so dist/releases/ only contains artifacts for this packaging run.
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const manifestEntries = [];
const checksumLines = [];

for (const name of plugins) {
  const pluginDir = path.join(distPluginsDir, name);
  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`missing plugin.json in ${pluginDir} (run pnpm build first)`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const version = manifest.version || '0.0.0';
  const file = `${name}-v${version}.zip`;
  const zipPath = path.join(outDir, file);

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

  const buf = fs.readFileSync(zipPath);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  manifestEntries.push({
    name: manifest.name || name,
    displayName: manifest.displayName || manifest.name || name,
    version,
    description: manifest.description || '',
    file,
    bytes: buf.length,
    sha256,
  });
  checksumLines.push(`${sha256}  ${file}`);
  console.log(
    `packaged ${path.relative(repoRoot, zipPath)} (${(buf.length / 1024).toFixed(1)} KiB, sha256: ${sha256.slice(0, 12)}...)`,
  );
}

fs.writeFileSync(
  path.join(outDir, 'manifest.json'),
  `${JSON.stringify({ plugins: manifestEntries }, null, 2)}\n`,
  'utf8',
);
fs.writeFileSync(
  path.join(outDir, 'SHA256SUMS.txt'),
  `${checksumLines.join('\n')}\n`,
  'utf8',
);
console.log(`wrote ${path.relative(repoRoot, path.join(outDir, 'manifest.json'))}`);
console.log(`wrote ${path.relative(repoRoot, path.join(outDir, 'SHA256SUMS.txt'))}`);
