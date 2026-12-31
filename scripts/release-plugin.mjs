#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverPlugins } from '../packages/plugin-build/src/discover.mjs';
import { compareSemver, parseSemver, validateReleaseChangelogEntry } from './lib/changelog.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const pluginsDir = path.join(repoRoot, 'plugins');

const BUMP_KEYWORDS = new Set(['patch', 'minor', 'major']);

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`Usage:
  pnpm --filter <plugin> release -- --version=<X.Y.Z|patch|minor|major> [--dry-run] [--no-push] [--allow-dirty]
  node scripts/release-plugin.mjs <plugin> --version=<X.Y.Z|patch|minor|major> [--dry-run] [--no-push] [--allow-dirty]`);
}

export function resolveNextVersion(currentVersion, requested) {
  const cur = parseSemver(currentVersion);
  if (!cur) throw new Error(`Current plugin.json version "${currentVersion}" is not valid semver.`);

  if (BUMP_KEYWORDS.has(requested)) {
    if (cur.pre) {
      throw new Error(
        `Cannot apply "${requested}" bump to prerelease version "${currentVersion}"; pass an explicit semver.`,
      );
    }
    if (requested === 'patch') return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
    if (requested === 'minor') return `${cur.major}.${cur.minor + 1}.0`;
    return `${cur.major + 1}.0.0`;
  }

  const normalized = requested.replace(/^v/, '');
  if (!parseSemver(normalized)) {
    throw new Error(
      `Invalid --version "${requested}". Use X.Y.Z (e.g. 1.0.1) or patch|minor|major.`,
    );
  }
  if (compareSemver(normalized, currentVersion) <= 0) {
    throw new Error(
      `Target version "${normalized}" must be strictly greater than current version "${currentVersion}".`,
    );
  }
  return normalized;
}

function normalizeRelPath(rawPath) {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function getUnexpectedDirtyPaths(porcelainZOutput, allowedRelPaths = []) {
  const allowedSet = new Set(allowedRelPaths.map(normalizeRelPath));
  const matchedSet = new Set();
  const unexpectedSet = new Set();

  const record = (rawPath, forceUnexpected = false) => {
    const normalized = normalizeRelPath(rawPath);
    if (!normalized) return;
    if (!forceUnexpected && allowedSet.has(normalized)) {
      matchedSet.add(normalized);
    } else {
      unexpectedSet.add(normalized);
    }
  };

  const tokens = porcelainZOutput.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const isUnmerged = status.includes('U') || status === 'AA' || status === 'DD';
    const filePath = token.slice(3);
    record(filePath, isUnmerged);
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      i += 1;
      if (i < tokens.length && tokens[i]) {
        record(tokens[i], isUnmerged);
      }
    }
  }

  return {
    unexpected: [...unexpectedSet],
    matchedAllowed: [...matchedSet],
  };
}

function runCapture(cmd, args, cwd = repoRoot) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (res.error) fail(`Failed to run ${cmd}: ${res.error.message}`);
  return res;
}

function runInherit(cmd, args, { cwd = repoRoot, env = process.env } = {}) {
  const res = spawnSync(cmd, args, { cwd, env, stdio: 'inherit' });
  if (res.error) fail(`Failed to run ${cmd}: ${res.error.message}`);
  if (res.status !== 0) {
    fail(`Command failed (exit ${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function parseArgs(argv, knownPlugins) {
  let plugin = null;
  let version = null;
  let dryRun = false;
  let noPush = false;
  let allowDirty = false;
  let help = false;
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--dry-run' || arg === '--dry-run=true') {
      dryRun = true;
    } else if (arg === '--dry-run=false') {
      dryRun = false;
    } else if (arg === '--no-push' || arg === '--no-push=true') {
      noPush = true;
    } else if (arg === '--no-push=false') {
      noPush = false;
    } else if (arg === '--allow-dirty' || arg === '--allow-dirty=true') {
      allowDirty = true;
    } else if (arg === '--allow-dirty=false') {
      allowDirty = false;
    } else if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length);
    } else if (arg === '--version' || arg === '-v') {
      if (i + 1 >= argv.length) fail('Missing value after --version');
      version = argv[++i];
    } else if (arg.startsWith('--plugin=')) {
      plugin = arg.slice('--plugin='.length);
    } else if (arg === '--plugin' || arg === '-p') {
      if (i + 1 >= argv.length) fail('Missing value after --plugin');
      plugin = argv[++i];
    } else if (arg.startsWith('-')) {
      fail(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  for (const token of positional) {
    if (!plugin && knownPlugins.includes(token)) {
      plugin = token;
    } else if (!version) {
      version = token;
    } else {
      fail(`Unexpected argument: ${token}`);
    }
  }

  // When invoked via `pnpm --filter <plugin> release`, CWD is plugins/<plugin>/.
  if (!plugin) {
    const cwdManifest = path.join(process.cwd(), 'plugin.json');
    if (fs.existsSync(cwdManifest)) {
      const parsed = JSON.parse(fs.readFileSync(cwdManifest, 'utf8'));
      if (parsed.name && knownPlugins.includes(parsed.name)) {
        plugin = parsed.name;
      }
    }
  }

  return { plugin, version, dryRun, noPush, allowDirty, help };
}

function collectVersionFiles(pluginDir) {
  return [path.join(pluginDir, 'plugin.json'), path.join(pluginDir, 'package.json')];
}

function updateJsonVersion(filePath, nextVersion) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  data.version = nextVersion;
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function updateReadmeTable(readmePath, plugin, currentVersion, nextVersion) {
  if (!fs.existsSync(readmePath)) return false;
  const original = fs.readFileSync(readmePath, 'utf8');
  const target = `| \`${plugin}\` | \`${currentVersion}\` |`;
  const replacement = `| \`${plugin}\` | \`${nextVersion}\` |`;
  if (!original.includes(target)) return false;
  fs.writeFileSync(readmePath, original.replace(target, replacement), 'utf8');
  return true;
}

export function checkReleaseChangelogAndWorkingTree({
  repoRoot: targetRepoRoot = repoRoot,
  plugin,
  nextVersion,
  porcelainZOutput = '',
  allowDirty = false,
  dryRun = false,
}) {
  const changelogRelPath = `plugins/${plugin}/CHANGELOG.md`;
  const changelogPath = path.join(targetRepoRoot, 'plugins', plugin, 'CHANGELOG.md');
  const entry = validateReleaseChangelogEntry(changelogPath, {
    pluginName: plugin,
    version: nextVersion,
  });
  const { unexpected, matchedAllowed } = getUnexpectedDirtyPaths(porcelainZOutput, [
    changelogRelPath,
  ]);
  if (!allowDirty && !dryRun && unexpected.length > 0) {
    throw new Error(
      `Working tree has unexpected uncommitted changes: ${unexpected.join(', ')}. Commit or stash them first (or pass --allow-dirty / --dry-run).`,
    );
  }
  return {
    changelogPath,
    shouldStageChangelog: matchedAllowed.includes(changelogRelPath),
    entry,
  };
}

function main() {
  const knownPlugins = discoverPlugins(pluginsDir);
  const opts = parseArgs(process.argv.slice(2), knownPlugins);

  if (opts.help) {
    usage();
    process.exit(0);
  }

  if (!opts.plugin) {
    usage();
    fail(`Could not determine target plugin. Available plugins: ${knownPlugins.join(', ')}`);
  }
  if (!knownPlugins.includes(opts.plugin)) {
    fail(`Unknown plugin "${opts.plugin}". Available plugins: ${knownPlugins.join(', ')}`);
  }
  if (!opts.version) {
    usage();
    fail(`Missing --version for ${opts.plugin}. Pass X.Y.Z or patch|minor|major.`);
  }

  const pluginDir = path.join(pluginsDir, opts.plugin);
  const pluginManifestPath = path.join(pluginDir, 'plugin.json');
  const currentManifest = JSON.parse(fs.readFileSync(pluginManifestPath, 'utf8'));
  const currentVersion = currentManifest.version;
  let nextVersion;
  try {
    nextVersion = resolveNextVersion(currentVersion, opts.version);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const tag = `${opts.plugin}-v${nextVersion}`;
  const versionJsonFiles = collectVersionFiles(pluginDir);
  const readmePath = path.join(repoRoot, 'README.md');
  const readmeHasRow =
    fs.existsSync(readmePath) &&
    fs.readFileSync(readmePath, 'utf8').includes(`| \`${opts.plugin}\` | \`${currentVersion}\` |`);

  const filesToUpdate = [...versionJsonFiles, ...(readmeHasRow ? [readmePath] : [])];

  // Preflight git checks.
  const branchRes = runCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const currentBranch = branchRes.stdout.trim();
  if (currentBranch !== 'main') {
    fail(`Releases must run on "main" (currently on "${currentBranch}").`);
  }

  const statusRes = runCapture('git', ['status', '--porcelain=v1', '-z']);
  let preflight;
  try {
    preflight = checkReleaseChangelogAndWorkingTree({
      repoRoot,
      plugin: opts.plugin,
      nextVersion,
      porcelainZOutput: statusRes.stdout,
      allowDirty: opts.allowDirty,
      dryRun: opts.dryRun,
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  if (preflight.shouldStageChangelog) {
    filesToUpdate.push(preflight.changelogPath);
  }

  const localTagRes = runCapture('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
  if (localTagRes.status === 0) {
    fail(`Git tag "${tag}" already exists locally.`);
  }

  if (!opts.dryRun && !opts.noPush) {
    runInherit('git', ['fetch', 'origin', '--tags']);
    const behindRes = runCapture('git', ['rev-list', '--count', 'HEAD..origin/main']);
    if (behindRes.status === 0 && Number(behindRes.stdout.trim()) > 0) {
      fail(`Local main is behind origin/main by ${behindRes.stdout.trim()} commit(s). Pull first.`);
    }
    const remoteTagRes = runCapture('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]);
    if (remoteTagRes.status === 0 && remoteTagRes.stdout.trim() !== '') {
      fail(`Git tag "${tag}" already exists on origin.`);
    }
  }

  console.log(`Release plan for ${opts.plugin}:`);
  console.log(`  Version: ${currentVersion} -> ${nextVersion}`);
  console.log(`  Tag:     ${tag}`);
  console.log(`  Files:`);
  for (const f of filesToUpdate) {
    console.log(`    - ${path.relative(repoRoot, f)}`);
  }
  console.log(
    `  Verify:  pnpm --filter "${opts.plugin}..." --if-present run typecheck && build && test && validate; pnpm -w run validate:contrast`,
  );
  console.log(`  Package: node scripts/zip-plugins.mjs ${opts.plugin}`);
  console.log(`  Commit:  chore(release): bump ${opts.plugin} to ${nextVersion}`);
  console.log(`  Push:    ${opts.noPush ? 'skipped (--no-push)' : `origin main ${tag}`}`);

  if (opts.dryRun) {
    console.log('\n[dry-run] No files modified and no git commands executed.');
    process.exit(0);
  }

  // 1. Bump version metadata files.
  for (const jsonFile of versionJsonFiles) {
    updateJsonVersion(jsonFile, nextVersion);
  }
  if (readmeHasRow) {
    updateReadmeTable(readmePath, opts.plugin, currentVersion, nextVersion);
  }

  // 2. Verify and build plugin with local agy CLI validation active.
  const verifyEnv = { ...process.env };
  delete verifyEnv.AGY_SKIP_CLI_VALIDATE;

  for (const script of ['typecheck', 'build', 'test', 'validate']) {
    runInherit('pnpm', ['--filter', `${opts.plugin}...`, '--if-present', 'run', script], {
      env: verifyEnv,
    });
  }
  runInherit('pnpm', ['-w', 'run', 'validate:contrast'], { env: verifyEnv });

  // 3. Package zip and confirm manifest version.
  runInherit('node', ['scripts/zip-plugins.mjs', opts.plugin]);
  const releaseManifestPath = path.join(repoRoot, 'dist', 'releases', 'manifest.json');
  const releaseManifest = JSON.parse(fs.readFileSync(releaseManifestPath, 'utf8'));
  const packagedEntry = releaseManifest.plugins.find((entry) => entry.name === opts.plugin);
  if (!packagedEntry || packagedEntry.version !== nextVersion) {
    fail(`Expected dist/releases/manifest.json to contain ${opts.plugin}@${nextVersion}.`);
  }

  // 4. Commit, tag, and push.
  const relFiles = filesToUpdate.map((f) => path.relative(repoRoot, f));
  runInherit('git', ['add', '--', ...relFiles]);
  runInherit('git', ['commit', '-m', `chore(release): bump ${opts.plugin} to ${nextVersion}`]);
  runInherit('git', ['tag', '-a', tag, '-m', `Release ${opts.plugin} v${nextVersion}`]);

  if (!opts.noPush) {
    runInherit('git', ['push', 'origin', 'main', tag]);
  }

  const sha = runCapture('git', ['rev-parse', '--short', 'HEAD']).stdout.trim();
  console.log(`\nReleased ${opts.plugin} v${nextVersion} (commit ${sha}, tag ${tag}).`);
}

if (process.argv[1]) {
  try {
    if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
      main();
    }
  } catch {
    // Not a resolvable file path when imported dynamically.
  }
}
