import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tryRealpath } from './env.mjs';

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;
const ZERO_OID_RE = /^0+$/;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,40}$/i;

function makeInvalidRefError(label, value) {
  const err = new Error(`Invalid ${label}: ${String(value)}`);
  err.code = 'INVALID_REF';
  return err;
}

export function assertSafeRef(value, label = 'ref') {
  if (typeof value !== 'string' || value.length === 0) {
    throw makeInvalidRefError(label, value);
  }
  if (value.startsWith('-') || value.includes('\0') || /[\s\x01-\x1f\x7f]/.test(value)) {
    throw makeInvalidRefError(label, value);
  }
}

function normalizeStatusLetter(rawStatus) {
  if (!rawStatus || typeof rawStatus !== 'string') return 'M';
  const ch = rawStatus[0].toUpperCase();
  if (ch === 'R') return 'R';
  if (ch === 'C') return 'C';
  if (ch === 'A') return 'A';
  if (ch === 'D') return 'D';
  if (ch === 'U') return 'U';
  return 'M';
}

function sha256Prefix(input, len = 16) {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, len);
}

function truncateUtf8(str, maxBytes) {
  const full = Buffer.from(str, 'utf8');
  if (full.length <= maxBytes) {
    return { text: str, truncated: false };
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: true };
  }
  let end = maxBytes;
  if ((full[end] & 0xc0) === 0x80) {
    while (end > 0 && (full[end - 1] & 0xc0) === 0x80) {
      end -= 1;
    }
    if (end > 0) {
      end -= 1;
    }
  }
  return { text: full.subarray(0, end).toString('utf8'), truncated: true };
}

function isVanishedError(err, worktreePath) {
  if (!fs.existsSync(worktreePath)) return true;
  if (!err) return false;
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return true;
  const stderr = typeof err.stderr === 'string' ? err.stderr : '';
  if (/not a git repository/i.test(stderr) || /no such file or directory/i.test(stderr)) {
    return true;
  }
  return false;
}

/**
 * Executes a `git` command asynchronously with explicit timeout and buffer limits.
 * Rejects with a structured Error including exit `code` and `stderr`.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ timeoutMs?: number, maxBuffer?: number }} [opts]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export function runGit(cwd, args, opts = {}) {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;

  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, timeout, maxBuffer, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const stderrStr = typeof stderr === 'string' ? stderr : '';
          const stdoutStr = typeof stdout === 'string' ? stdout : '';
          const code = err.code ?? 'UNKNOWN';
          const detail = stderrStr.trim() || err.message || 'git command failed';
          const wrapped = new Error(`git ${args[0] ?? ''} failed (code ${code}): ${detail}`);
          wrapped.code = err.code ?? null;
          wrapped.signal = err.signal ?? null;
          wrapped.killed = Boolean(err.killed);
          wrapped.stdout = stdoutStr;
          wrapped.stderr = stderrStr;
          wrapped.args = args;
          reject(wrapped);
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      },
    );
  });
}

async function resolveCommitOrNull(repoRoot, ref) {
  if (!ref || typeof ref !== 'string') return null;
  if (ref.startsWith('-') || ref.includes('\0')) return null;
  try {
    const { stdout } = await runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
    const sha = stdout.trim();
    return sha || null;
  } catch {
    return null;
  }
}

async function getCurrentBranchName(repoRoot) {
  try {
    const { stdout } = await runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD']);
    const name = stdout.trim();
    return name || null;
  } catch {
    return null;
  }
}

async function listAvailableRefs(repoRoot) {
  try {
    const { stdout } = await runGit(repoRoot, [
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads',
      'refs/remotes',
    ]);
    const refs = new Set();
    for (const line of stdout.split(/\r?\n/)) {
      const ref = line.trim();
      if (!ref || ref.startsWith('-') || ref === 'origin' || ref.endsWith('/HEAD')) continue;
      refs.add(ref);
    }
    return [...refs].sort();
  } catch {
    return [];
  }
}

/**
 * Detects unique Git repository roots from workspace paths.
 * Deduplicates by `realpathSync(topLevel)`, skips non-git/missing dirs, and handles unborn `HEAD`.
 *
 * @param {string[]} workspacePaths
 * @returns {Promise<Array<{ repoRoot: string, name: string, branch: string, headSha: string | null }>>}
 */
export async function detectGitRoots(workspacePaths) {
  if (!Array.isArray(workspacePaths)) return [];
  const seen = new Set();
  const roots = [];

  for (const wsPath of workspacePaths) {
    if (typeof wsPath !== 'string' || wsPath.length === 0) continue;
    let topLevel;
    try {
      const res = await runGit(wsPath, ['rev-parse', '--show-toplevel']);
      topLevel = res.stdout.trim();
    } catch {
      continue;
    }
    if (!topLevel) continue;

    const repoRoot = tryRealpath(topLevel) ?? path.resolve(topLevel);
    if (seen.has(repoRoot)) continue;
    seen.add(repoRoot);

    const currentBranch = await getCurrentBranchName(repoRoot);
    const headSha = await resolveCommitOrNull(repoRoot, 'HEAD');
    const branch = currentBranch || 'HEAD';

    roots.push({
      repoRoot,
      name: path.basename(repoRoot),
      branch,
      headSha,
    });
  }

  return roots;
}

/**
 * Resolves the effective base ref using strict priority:
 * 1. valid `overrideBaseRef`
 * 2. valid `recordedBaseSha`
 * 3. `git merge-base HEAD <default>` probing `origin/HEAD`, `main`, `master`
 * 4. `EMPTY_TREE_SHA` (`source: 'empty-tree'`) on unborn/single-branch repos
 *
 * Rejects refs starting with `-`.
 *
 * @param {string} repoRoot
 * @param {{ overrideBaseRef?: string, recordedBaseSha?: string }} [opts]
 * @returns {Promise<{ baseRef: string, baseSha: string | null, source: 'override' | 'recorded' | 'merge-base' | 'empty-tree', availableRefs: string[] }>}
 */
export async function resolveBaseRef(repoRoot, opts = {}) {
  const { overrideBaseRef, recordedBaseSha } = opts ?? {};

  if (overrideBaseRef !== undefined && overrideBaseRef !== null && overrideBaseRef !== '') {
    assertSafeRef(overrideBaseRef, 'overrideBaseRef');
  }
  if (recordedBaseSha !== undefined && recordedBaseSha !== null && recordedBaseSha !== '') {
    assertSafeRef(recordedBaseSha, 'recordedBaseSha');
  }

  const availableRefs = await listAvailableRefs(repoRoot);

  // 1. User override
  if (overrideBaseRef) {
    if (overrideBaseRef === EMPTY_TREE_SHA) {
      return {
        baseRef: EMPTY_TREE_SHA,
        baseSha: EMPTY_TREE_SHA,
        source: 'override',
        availableRefs,
      };
    }
    const sha = await resolveCommitOrNull(repoRoot, overrideBaseRef);
    if (sha) {
      return {
        baseRef: overrideBaseRef,
        baseSha: sha,
        source: 'override',
        availableRefs,
      };
    }
  }

  // 2. Recorded base SHA from provenance / board.jsonl
  if (recordedBaseSha) {
    if (recordedBaseSha === EMPTY_TREE_SHA) {
      return {
        baseRef: EMPTY_TREE_SHA,
        baseSha: EMPTY_TREE_SHA,
        source: 'recorded',
        availableRefs,
      };
    }
    const sha = await resolveCommitOrNull(repoRoot, recordedBaseSha);
    if (sha) {
      return {
        baseRef: recordedBaseSha,
        baseSha: sha,
        source: 'recorded',
        availableRefs,
      };
    }
  }

  // 3. merge-base HEAD <default> probing origin/HEAD, main, master
  const headSha = await resolveCommitOrNull(repoRoot, 'HEAD');
  if (headSha) {
    const currentBranch = await getCurrentBranchName(repoRoot);
    const candidates = [];

    try {
      const { stdout } = await runGit(repoRoot, [
        'symbolic-ref',
        '--short',
        'refs/remotes/origin/HEAD',
      ]);
      const originTarget = stdout.trim();
      if (originTarget && !originTarget.startsWith('-')) {
        candidates.push(originTarget);
      }
    } catch {
      // No origin/HEAD symbolic ref
    }

    if (currentBranch !== 'main') candidates.push('main');
    if (currentBranch !== 'master') candidates.push('master');

    const seenCandidates = new Set();
    for (const candidate of candidates) {
      if (seenCandidates.has(candidate)) continue;
      seenCandidates.add(candidate);

      const candSha = await resolveCommitOrNull(repoRoot, candidate);
      if (!candSha) continue;
      try {
        const { stdout } = await runGit(repoRoot, ['merge-base', 'HEAD', candidate]);
        const mb = stdout.trim();
        if (mb) {
          return {
            baseRef: candidate,
            baseSha: mb,
            source: 'merge-base',
            availableRefs,
          };
        }
      } catch {
        // No merge-base (unrelated histories, etc.)
      }
    }
  }

  // 4. Unborn or single-branch fallback
  return {
    baseRef: EMPTY_TREE_SHA,
    baseSha: EMPTY_TREE_SHA,
    source: 'empty-tree',
    availableRefs,
  };
}

/**
 * Lists commits in strict chronological order (oldest-first via `--reverse`).
 * Returns `[]` cleanly for unborn `HEAD`. Walks all commits reachable from `headRef`
 * when `baseSha` is `null` or `EMPTY_TREE_SHA`.
 *
 * @param {string} repoRoot
 * @param {string | null} baseSha
 * @param {string} [headRef]
 * @returns {Promise<Array<{ sha: string, shortSha: string, subject: string, author: string, committedAt: string, files: string[] }>>}
 */
export async function listCommits(repoRoot, baseSha, headRef = 'HEAD') {
  assertSafeRef(headRef, 'headRef');
  if (baseSha !== null && baseSha !== undefined && baseSha !== '') {
    assertSafeRef(baseSha, 'baseSha');
  }

  const headSha = await resolveCommitOrNull(repoRoot, headRef);
  if (!headSha) return [];

  const revArgs =
    !baseSha || baseSha === EMPTY_TREE_SHA ? [headRef] : [`${baseSha}..${headRef}`];

  const { stdout } = await runGit(repoRoot, [
    '-c',
    'core.quotepath=false',
    'log',
    '--reverse',
    '--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%aI',
    '--name-only',
    ...revArgs,
  ]);

  if (!stdout) return [];

  const commits = [];
  const records = stdout.split('\x1e');
  for (const record of records) {
    if (!record) continue;
    const lines = record.split(/\r?\n/);
    const header = lines[0];
    if (!header) continue;
    const [sha, shortSha, subject, author, committedAt] = header.split('\x1f');
    if (!sha) continue;
    const files = [];
    for (let i = 1; i < lines.length; i += 1) {
      const f = lines[i];
      if (f) files.push(f);
    }
    commits.push({
      sha,
      shortSha: shortSha || sha.slice(0, 7),
      subject: subject ?? '',
      author: author ?? '',
      committedAt: committedAt ?? '',
      files,
    });
  }

  return commits;
}

/**
 * Deduplicates input SHAs (7-40 hex chars) and expands each resolvable SHA to its
 * canonical 40-char commit SHA via `git rev-parse --verify <sha>^{commit}`.
 *
 * @param {string} repoRoot
 * @param {string[]} shas
 * @returns {Promise<Map<string, string>>}
 */
export async function resolveCommitShas(repoRoot, shas) {
  const result = new Map();
  if (!Array.isArray(shas) || shas.length === 0) return result;

  const unique = new Set();
  for (const raw of shas) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!SHORT_OR_FULL_SHA_RE.test(trimmed)) continue;
    unique.add(trimmed);
  }

  await Promise.all(
    [...unique].map(async (sha) => {
      try {
        const { stdout } = await runGit(repoRoot, ['rev-parse', '--verify', `${sha}^{commit}`]);
        const canonical = stdout.trim();
        if (canonical) {
          result.set(sha, canonical);
        }
      } catch {
        // Silently omit unresolvable SHAs
      }
    }),
  );

  return result;
}

function parseRawDiffZ(stdout) {
  const entries = [];
  if (!stdout) return entries;
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i++];
    if (!meta || !meta.startsWith(':')) continue;
    const spaceParts = meta.slice(1).split(' ');
    if (spaceParts.length < 5) continue;
    const oldSha = spaceParts[2];
    const newSha = spaceParts[3];
    const rawStatus = spaceParts[4];
    const status = normalizeStatusLetter(rawStatus);

    const firstPath = tokens[i++] ?? '';
    if (!firstPath) continue;
    if (status === 'R' || status === 'C') {
      const newPath = tokens[i++] ?? '';
      if (!newPath) continue;
      entries.push({ path: newPath, oldPath: firstPath, status, oldSha, newSha });
    } else {
      entries.push({ path: firstPath, status, oldSha, newSha });
    }
  }
  return entries;
}

function parseNumstatZ(stdout) {
  const stats = new Map();
  if (!stdout) return stats;
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token) continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(token);
    if (!match) continue;
    const isBinary = match[1] === '-' || match[2] === '-';
    const additions = isBinary ? 0 : Number.parseInt(match[1], 10);
    const deletions = isBinary ? 0 : Number.parseInt(match[2], 10);
    let filePath = match[3];
    if (filePath === '') {
      // Rename/copy format: "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
      i += 1; // skip oldPath
      filePath = tokens[i++] ?? '';
    }
    if (filePath) {
      stats.set(filePath, { additions, deletions, isBinary });
    }
  }
  return stats;
}

function parseStatusPorcelainZ(stdout) {
  const dirty = new Set();
  if (!stdout) return dirty;
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const filePath = token.slice(3);
    if (filePath) dirty.add(filePath);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const oldPath = tokens[i++];
      if (oldPath) dirty.add(oldPath);
    }
  }
  return dirty;
}

function hashWorkingTreeFile(absPath, status, fallbackSeed = '') {
  let lstat;
  try {
    lstat = fs.lstatSync(absPath);
  } catch {
    return sha256Prefix(`${status}:missing:${fallbackSeed}`);
  }

  if (lstat.isSymbolicLink()) {
    try {
      const link = fs.readlinkSync(absPath);
      return sha256Prefix(`${status}:symlink:${link}`);
    } catch {
      return sha256Prefix(`${status}:symlink-err:${fallbackSeed}`);
    }
  }

  if (lstat.isFile()) {
    if (lstat.size <= MAX_HASH_FILE_BYTES) {
      try {
        const buf = fs.readFileSync(absPath);
        const h = crypto.createHash('sha256');
        h.update(`${status}:file:`);
        h.update(buf);
        return h.digest('hex').slice(0, 16);
      } catch {
        return sha256Prefix(`${status}:read-err:${lstat.size}:${lstat.mtimeMs}`);
      }
    }
    return sha256Prefix(`${status}:large:${lstat.size}:${lstat.mtimeMs}`);
  }

  return sha256Prefix(`${status}:other:${lstat.size}:${lstat.mtimeMs}`);
}

function inspectUntrackedFile(repoRoot, relPath) {
  const absPath = path.resolve(repoRoot, relPath);
  let additions = 0;
  let isBinary = false;
  let contentHash;

  try {
    const lstat = fs.lstatSync(absPath);
    if (lstat.isSymbolicLink()) {
      const target = fs.readlinkSync(absPath);
      additions = 1;
      contentHash = sha256Prefix(`U:symlink:${target}`);
    } else if (lstat.isFile()) {
      if (lstat.size <= MAX_HASH_FILE_BYTES) {
        const buf = fs.readFileSync(absPath);
        const probe = buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES));
        isBinary = probe.includes(0);
        if (!isBinary && buf.length > 0) {
          let newlines = 0;
          for (let i = 0; i < buf.length; i += 1) {
            if (buf[i] === 0x0a) newlines += 1;
          }
          additions = buf[buf.length - 1] === 0x0a ? newlines : newlines + 1;
        }
        const h = crypto.createHash('sha256');
        h.update('U:file:');
        h.update(buf);
        contentHash = h.digest('hex').slice(0, 16);
      } else {
        contentHash = sha256Prefix(`U:large:${lstat.size}:${lstat.mtimeMs}`);
      }
    } else {
      contentHash = sha256Prefix(`U:other:${lstat.size}:${lstat.mtimeMs}`);
    }
  } catch {
    contentHash = sha256Prefix(`U:missing:${relPath}`);
  }

  return {
    path: relPath,
    status: 'U',
    additions,
    deletions: 0,
    isBinary,
    contentHash,
    hasUncommitted: true,
  };
}

/**
 * Summarizes branch diff files against `baseSha` (optionally including staged, unstaged,
 * and untracked working-tree changes). Handles `EMPTY_TREE_SHA` and unborn `HEAD`.
 *
 * @param {string} repoRoot
 * @param {string | null} baseSha
 * @param {string} [headRef]
 * @param {{ includeUncommitted?: boolean }} [opts]
 * @returns {Promise<{
 *   files: Array<{
 *     path: string,
 *     oldPath?: string,
 *     status: 'A'|'M'|'D'|'R'|'C'|'U',
 *     additions: number,
 *     deletions: number,
 *     isBinary: boolean,
 *     contentHash: string,
 *     hasUncommitted: boolean,
 *   }>,
 *   totalAdditions: number,
 *   totalDeletions: number,
 * }>}
 */
export async function getBranchDiffSummary(repoRoot, baseSha, headRef = 'HEAD', opts = {}) {
  assertSafeRef(headRef, 'headRef');
  if (baseSha !== null && baseSha !== undefined && baseSha !== '') {
    assertSafeRef(baseSha, 'baseSha');
  }

  const includeUncommitted = Boolean(opts.includeUncommitted);
  const headSha = await resolveCommitOrNull(repoRoot, headRef);
  const diffBase = !baseSha || baseSha === EMPTY_TREE_SHA ? EMPTY_TREE_SHA : baseSha;

  if (!headSha && !includeUncommitted) {
    return { files: [], totalAdditions: 0, totalDeletions: 0 };
  }

  const diffTargets = !headSha || includeUncommitted ? [diffBase] : [diffBase, headRef];
  const [rawRes, numstatRes, statusRes, untrackedRes] = await Promise.all([
    runGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '-M', '-C', '--raw', '-z', ...diffTargets]),
    runGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '-M', '-C', '--numstat', '-z', ...diffTargets]),
    includeUncommitted && headSha
      ? runGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z'])
      : Promise.resolve({ stdout: '' }),
    includeUncommitted
      ? runGit(repoRoot, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'])
      : Promise.resolve({ stdout: '' }),
  ]);

  const rawEntries = parseRawDiffZ(rawRes.stdout);
  const numstats = parseNumstatZ(numstatRes.stdout);
  const dirtyPaths = includeUncommitted && headSha ? parseStatusPorcelainZ(statusRes.stdout) : new Set();

  const seenPaths = new Set();
  const files = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const entry of rawEntries) {
    seenPaths.add(entry.path);
    const stat = numstats.get(entry.path) ?? { additions: 0, deletions: 0, isBinary: false };
    const hasUncommitted =
      includeUncommitted &&
      (!headSha ||
        dirtyPaths.has(entry.path) ||
        (entry.oldPath ? dirtyPaths.has(entry.oldPath) : false));

    let contentHash;
    if (entry.status !== 'D' && (hasUncommitted || ZERO_OID_RE.test(entry.newSha))) {
      contentHash = hashWorkingTreeFile(
        path.resolve(repoRoot, entry.path),
        entry.status,
        `${entry.oldSha}:${entry.newSha}`,
      );
    } else {
      contentHash = sha256Prefix(`${entry.status}:${entry.oldSha}:${entry.newSha}:${entry.oldPath ?? ''}`);
    }

    const fileObj = {
      path: entry.path,
      status: entry.status,
      additions: stat.additions,
      deletions: stat.deletions,
      isBinary: stat.isBinary,
      contentHash,
      hasUncommitted,
    };
    if (entry.oldPath) {
      fileObj.oldPath = entry.oldPath;
    }

    totalAdditions += stat.additions;
    totalDeletions += stat.deletions;
    files.push(fileObj);
  }

  if (includeUncommitted && untrackedRes.stdout) {
    for (const relPath of untrackedRes.stdout.split('\0')) {
      if (!relPath || seenPaths.has(relPath)) continue;
      seenPaths.add(relPath);
      const untracked = inspectUntrackedFile(repoRoot, relPath);
      totalAdditions += untracked.additions;
      files.push(untracked);
    }
  }

  return { files, totalAdditions, totalDeletions };
}

function detectBinaryPatch(patchText) {
  const lines = patchText.split(/\r?\n/);
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') {
        return true;
      }
    }
  }
  return false;
}

function normalizeNoIndexPatchHeader(patchText, relPath) {
  if (!patchText) return patchText;
  const lines = patchText.split(/\r?\n/);
  let inHeader = true;
  const normalized = lines.map((line) => {
    if (inHeader) {
      if (line.startsWith('@@ ')) {
        inHeader = false;
        return line;
      }
      if (line.startsWith('diff --git ')) {
        return `diff --git a/${relPath} b/${relPath}`;
      }
      if (line.startsWith('+++ b/') || line.startsWith('+++ ')) {
        return `+++ b/${relPath}`;
      }
    }
    return line;
  });
  return normalized.join('\n');
}

/**
 * Returns the unified diff patch for a single file, strictly separating `filePath` with `--`.
 * Handles `EMPTY_TREE_SHA`, unborn `HEAD`, untracked files (`git diff --no-index`),
 * and enforces `maxPatchBytes` (default 2 MB).
 *
 * @param {string} repoRoot
 * @param {string | null} baseSha
 * @param {string} headRef
 * @param {string} filePath
 * @param {{ includeUncommitted?: boolean, maxPatchBytes?: number, oldPath?: string }} [opts]
 * @returns {Promise<{ path: string, patch: string, isBinary: boolean, truncated: boolean }>}
 */
export async function getFilePatch(repoRoot, baseSha, headRef, filePath, opts = {}) {
  const effectiveHeadRef = headRef || 'HEAD';
  assertSafeRef(effectiveHeadRef, 'headRef');
  if (baseSha !== null && baseSha !== undefined && baseSha !== '') {
    assertSafeRef(baseSha, 'baseSha');
  }
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new Error('Invalid filePath');
  }

  const includeUncommitted = Boolean(opts.includeUncommitted);
  const maxPatchBytes = opts.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
  const maxBuffer = Math.max(DEFAULT_MAX_BUFFER, maxPatchBytes * 2);

  let rawPatch = '';
  let bufferOverflowTruncated = false;

  if (includeUncommitted) {
    let isUntracked = false;
    try {
      const { stdout } = await runGit(repoRoot, [
        '--literal-pathspecs',
        '-c',
        'core.quotepath=false',
        'ls-files',
        '--others',
        '--exclude-standard',
        '--',
        filePath,
      ]);
      isUntracked = stdout.trim().length > 0;
    } catch {
      isUntracked = false;
    }

    if (isUntracked) {
      const absPath = path.resolve(repoRoot, filePath);
      try {
        const res = await runGit(
          repoRoot,
          ['-c', 'core.quotepath=false', 'diff', '--no-index', '--', '/dev/null', absPath],
          { maxBuffer },
        );
        rawPatch = res.stdout;
      } catch (err) {
        if (err && err.code === 1 && typeof err.stdout === 'string') {
          rawPatch = err.stdout;
        } else if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          rawPatch = err.stdout || '';
          bufferOverflowTruncated = true;
        } else {
          throw err;
        }
      }
      rawPatch = normalizeNoIndexPatchHeader(rawPatch, filePath);
      const isBinary = detectBinaryPatch(rawPatch);
      const truncatedResult = truncateUtf8(rawPatch, maxPatchBytes);
      return {
        path: filePath,
        patch: truncatedResult.text,
        isBinary,
        truncated: bufferOverflowTruncated || truncatedResult.truncated,
      };
    }
  }

  const headSha = await resolveCommitOrNull(repoRoot, effectiveHeadRef);
  if (!headSha && !includeUncommitted) {
    return { path: filePath, patch: '', isBinary: false, truncated: false };
  }

  const diffBase = !baseSha || baseSha === EMPTY_TREE_SHA ? EMPTY_TREE_SHA : baseSha;
  const pathspecs =
    opts.oldPath && typeof opts.oldPath === 'string' && !opts.oldPath.includes('\0')
      ? [opts.oldPath, filePath]
      : [filePath];
  const args =
    !headSha || includeUncommitted
      ? ['--literal-pathspecs', '-c', 'core.quotepath=false', 'diff', '-M', '-C', diffBase, '--', ...pathspecs]
      : ['--literal-pathspecs', '-c', 'core.quotepath=false', 'diff', '-M', '-C', diffBase, effectiveHeadRef, '--', ...pathspecs];

  try {
    const res = await runGit(repoRoot, args, { maxBuffer });
    rawPatch = res.stdout;
  } catch (err) {
    if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      rawPatch = err.stdout || '';
      bufferOverflowTruncated = true;
    } else {
      throw err;
    }
  }

  const isBinary = detectBinaryPatch(rawPatch);
  const truncatedResult = truncateUtf8(rawPatch, maxPatchBytes);
  return {
    path: filePath,
    patch: truncatedResult.text,
    isBinary,
    truncated: bufferOverflowTruncated || truncatedResult.truncated,
  };
}

/**
 * Lists verified git worktrees parsed from `git worktree list --porcelain`,
 * resolving `realpathSync` for existing paths.
 *
 * @param {string} repoRoot
 * @returns {Promise<Array<{ path: string, head: string | null, branch: string | null, bare: boolean }>>}
 */
export async function listVerifiedWorktrees(repoRoot) {
  const { stdout } = await runGit(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!stdout.trim()) return [];

  const blocks = stdout.trim().split(/\r?\n\r?\n/);
  const worktrees = [];

  for (const block of blocks) {
    let wtPath = null;
    let head = null;
    let branch = null;
    let bare = false;

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length);
      } else if (line.startsWith('HEAD ')) {
        const val = line.slice('HEAD '.length).trim();
        head = val && !ZERO_OID_RE.test(val) ? val : null;
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref || null;
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        branch = null;
      }
    }

    if (!wtPath) continue;
    const resolvedPath = tryRealpath(wtPath) ?? wtPath;
    worktrees.push({
      path: resolvedPath,
      head,
      branch,
      bare,
    });
  }

  return worktrees;
}

/**
 * Inspects commits and working-tree changes for a live worktree path.
 * Race-tolerant: returns `{ vanished: true, headSha: null, commits: [], files: [] }`
 * if the worktree was deleted before or during inspection.
 *
 * @param {string} worktreePath
 * @param {string | null} baseSha
 * @param {string} [workerName]
 * @returns {Promise<{
 *   vanished: boolean,
 *   headSha: string | null,
 *   commits: Array<{ sha: string, subject: string }>,
 *   files: Array<{
 *     path: string,
 *     oldPath?: string,
 *     status: 'A'|'M'|'D'|'R'|'C'|'U',
 *     additions: number,
 *     deletions: number,
 *     isBinary: boolean,
 *     contentHash: string,
 *     hasUncommitted: boolean,
 *     worktreePath: string,
 *     workerName?: string,
 *   }>,
 * }>}
 */
export async function getWorktreeChanges(worktreePath, baseSha, workerName) {
  const vanishedResult = {
    vanished: true,
    headSha: null,
    commits: [],
    files: [],
  };

  if (typeof worktreePath !== 'string' || worktreePath.length === 0) {
    return vanishedResult;
  }

  const realWtPath = tryRealpath(worktreePath);
  if (!realWtPath) {
    return vanishedResult;
  }

  try {
    // Confirm the worktree is still valid before querying commits/diffs
    await runGit(realWtPath, ['rev-parse', '--show-toplevel']);
    const headSha = await resolveCommitOrNull(realWtPath, 'HEAD');
    const [rawCommits, summary] = await Promise.all([
      listCommits(realWtPath, baseSha, 'HEAD'),
      getBranchDiffSummary(realWtPath, baseSha, 'HEAD', { includeUncommitted: true }),
    ]);

    const commits = rawCommits.map((c) => ({ sha: c.sha, subject: c.subject }));
    const files = summary.files.map((f) => {
      const enriched = {
        ...f,
        worktreePath: realWtPath,
      };
      if (workerName !== undefined) {
        enriched.workerName = workerName;
      }
      return enriched;
    });

    return {
      vanished: false,
      headSha,
      commits,
      files,
    };
  } catch (err) {
    if (isVanishedError(err, worktreePath) || isVanishedError(err, realWtPath)) {
      return vanishedResult;
    }
    throw err;
  }
}
