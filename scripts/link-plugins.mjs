#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distPluginsDir = path.join(repoRoot, 'dist', 'plugins');
const targetRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins');

const DEFAULT_PLUGINS = ['agy-project-manager', 'agy-todo', 'agy-review-board'];

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const unlink = args.includes('--unlink');
const requested = args.filter((a) => !a.startsWith('--'));
const plugins = requested.length > 0 ? requested : DEFAULT_PLUGINS;

fs.mkdirSync(targetRoot, { recursive: true });

for (const name of plugins) {
  const src = path.join(distPluginsDir, name);
  const dest = path.join(targetRoot, name);

  if (unlink) {
    let stat;
    try {
      stat = fs.lstatSync(dest);
    } catch {
      console.log(`skip (not present): ${dest}`);
      continue;
    }
    if (!stat.isSymbolicLink()) {
      console.error(`refuse to unlink non-symlink: ${dest}`);
      process.exitCode = 1;
      continue;
    }
    if (dryRun) {
      console.log(`[dry-run] unlink ${dest}`);
    } else {
      fs.unlinkSync(dest);
      console.log(`unlinked ${dest}`);
    }
    continue;
  }

  if (!fs.existsSync(src)) {
    console.error(`missing built plugin directory: ${src} (run pnpm build first)`);
    process.exitCode = 1;
    continue;
  }

  let existing = null;
  try {
    existing = fs.lstatSync(dest);
  } catch {
    existing = null;
  }

  if (existing && !existing.isSymbolicLink()) {
    console.error(`refuse to overwrite non-symlink directory/file: ${dest}`);
    process.exitCode = 1;
    continue;
  }

  if (existing && existing.isSymbolicLink()) {
    const currentTarget = fs.readlinkSync(dest);
    if (path.resolve(path.dirname(dest), currentTarget) === path.resolve(src)) {
      console.log(`ok (already linked): ${dest} -> ${src}`);
      continue;
    }
    if (dryRun) {
      console.log(`[dry-run] relink ${dest}: ${currentTarget} -> ${src}`);
      continue;
    }
    fs.unlinkSync(dest);
    fs.symlinkSync(src, dest);
    console.log(`relinked ${dest} -> ${src}`);
    continue;
  }

  if (dryRun) {
    console.log(`[dry-run] link ${dest} -> ${src}`);
  } else {
    fs.symlinkSync(src, dest);
    console.log(`linked ${dest} -> ${src}`);
  }
}
