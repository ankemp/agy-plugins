#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { formatGitHubReleaseBody, validateReleaseChangelogEntry } from './lib/changelog.mjs';

const PLUGIN_NAME_RE = /^[a-z0-9-]+$/;

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function readFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (index + 1 >= argv.length || next === '' || next.startsWith('--')) {
    fail(`Missing or invalid value for ${flagName}.`);
  }
  return next;
}

function parseArgs(argv) {
  const args = {
    plugin: '',
    version: '',
    out: '',
    repoRoot: path.resolve(import.meta.dirname, '..'),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--plugin') {
      args.plugin = readFlagValue(argv, i, '--plugin');
      i += 1;
    } else if (token.startsWith('--plugin=')) {
      const value = token.slice('--plugin='.length);
      if (value === '') fail('Missing or invalid value for --plugin.');
      args.plugin = value;
    } else if (token === '--version') {
      args.version = readFlagValue(argv, i, '--version');
      i += 1;
    } else if (token.startsWith('--version=')) {
      const value = token.slice('--version='.length);
      if (value === '') fail('Missing or invalid value for --version.');
      args.version = value;
    } else if (token === '--out') {
      args.out = readFlagValue(argv, i, '--out');
      i += 1;
    } else if (token.startsWith('--out=')) {
      const value = token.slice('--out='.length);
      if (value === '') fail('Missing or invalid value for --out.');
      args.out = value;
    } else if (token === '--repo-root') {
      args.repoRoot = readFlagValue(argv, i, '--repo-root');
      i += 1;
    } else if (token.startsWith('--repo-root=')) {
      const value = token.slice('--repo-root='.length);
      if (value === '') fail('Missing or invalid value for --repo-root.');
      args.repoRoot = value;
    } else {
      fail(`Unknown argument: ${token}`);
    }
  }

  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.plugin || !PLUGIN_NAME_RE.test(args.plugin)) {
    fail(
      `Invalid or missing --plugin value "${args.plugin}". Expected lowercase alphanumeric characters and hyphens.`,
    );
  }
  const version = args.version.replace(/^v/, '').trim();
  if (!version) {
    fail('Missing required --version argument.');
  }

  const changelogPath = path.resolve(args.repoRoot, 'plugins', args.plugin, 'CHANGELOG.md');
  let body;
  try {
    const entry = validateReleaseChangelogEntry(changelogPath, {
      pluginName: args.plugin,
      version,
    });
    body = formatGitHubReleaseBody(entry, { pluginName: args.plugin });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, body, 'utf8');
  } else {
    process.stdout.write(body);
  }
}

main();
