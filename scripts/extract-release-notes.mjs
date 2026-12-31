#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { formatGitHubReleaseBody, validateReleaseChangelogEntry } from './lib/changelog.mjs';

const PLUGIN_NAME_RE = /^[a-z0-9-]+$/;

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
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
    const next = argv[i + 1];
    if (token === '--plugin') {
      args.plugin = next ?? '';
      i += 1;
    } else if (token.startsWith('--plugin=')) {
      args.plugin = token.slice('--plugin='.length);
    } else if (token === '--version') {
      args.version = next ?? '';
      i += 1;
    } else if (token.startsWith('--version=')) {
      args.version = token.slice('--version='.length);
    } else if (token === '--out') {
      args.out = next ?? '';
      i += 1;
    } else if (token.startsWith('--out=')) {
      args.out = token.slice('--out='.length);
    } else if (token === '--repo-root') {
      args.repoRoot = next ?? '';
      i += 1;
    } else if (token.startsWith('--repo-root=')) {
      args.repoRoot = token.slice('--repo-root='.length);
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
