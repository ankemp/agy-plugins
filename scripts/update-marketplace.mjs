#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releasesDir = path.join(repoRoot, 'dist', 'releases');
const releaseManifestPath = path.join(releasesDir, 'manifest.json');
const marketplacePath = path.join(repoRoot, 'marketplace.json');

function getFlag(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

const tag = getFlag('--tag');
const repo = getFlag('--repo') || 'ankemp/agy-plugins';

if (!tag) {
  console.error('Usage: node scripts/update-marketplace.mjs --tag <vX.Y.Z> [--repo <owner/repo>]');
  process.exit(1);
}

if (!fs.existsSync(releaseManifestPath)) {
  console.error(`Missing ${releaseManifestPath}. Run "pnpm plugins:zip" first.`);
  process.exit(1);
}

const existing = fs.existsSync(marketplacePath)
  ? JSON.parse(fs.readFileSync(marketplacePath, 'utf8'))
  : { name: 'ankemp-agy-plugins', owner: { name: repo.split('/')[0] } };

const releaseManifest = JSON.parse(fs.readFileSync(releaseManifestPath, 'utf8'));

const updated = {
  name: existing.name || 'ankemp-agy-plugins',
  owner: existing.owner || { name: repo.split('/')[0] },
  plugins: releaseManifest.plugins.map((entry) => ({
    name: entry.name,
    source: {
      url: `https://github.com/${repo}/releases/download/${tag}/${entry.file}`,
      sha256: entry.sha256,
    },
    description: entry.description,
    version: entry.version,
  })),
};

const serialized = `${JSON.stringify(updated, null, 2)}\n`;
fs.writeFileSync(marketplacePath, serialized, 'utf8');
fs.writeFileSync(path.join(releasesDir, 'marketplace.json'), serialized, 'utf8');

console.log(`Updated marketplace.json for ${repo} @ ${tag} (${updated.plugins.length} plugins)`);
