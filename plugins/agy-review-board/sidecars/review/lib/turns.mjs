import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isWithinRoot,
  sha256Prefix,
  tryRealpath,
  withFileLock,
  writeBufferAtomic,
  writeJsonAtomic,
} from '@agy/plugin-utils';
import { normalizeRepoKey } from './env.mjs';

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export const MAX_TURN_BLOB_BYTES = 10 * 1024 * 1024;
export const MAX_TURNS_PER_BRANCH = 100;
export const MAX_TURN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PENDING_AGE_MS = 24 * 60 * 60 * 1000;
export const BLOB_GC_GRACE_MS = 10 * 60 * 1000;
export const BLOB_GC_COOLDOWN_MS = BLOB_GC_GRACE_MS;
export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i;
export const BINARY_PROBE_BYTES = 8192;

const MAX_PENDING_CLOCK_SKEW_MS = 60 * 1000;
const MAX_GC_CLOCK_SKEW_MS = 60 * 1000;
const BLOBS_GC_STATE_FILENAME = '.blobs-gc-state.json';
const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_SCAN_BYTES = 4 * 1024 * 1024;

const DEFAULT_GIT_TIMEOUT_MS = 4_000;
const DEFAULT_GIT_MAX_BUFFER = 10 * 1024 * 1024;
const LS_TREE_PATH_CHUNK = 200;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const COMMON_BINARY_EXT_RE =
  /\.(png|jpe?g|webp|gif|avif|bmp|ico|pdf|zip|tar|gz|bz2|xz|7z|wasm|ttf|otf|woff2?|mp3|mp4|wav|ogg|webm|mov|avi|exe|dll|so|dylib|a|o|class|pyc|db|sqlite3?)$/i;

const GIT_READONLY_ENV = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
};

function runGit(cwd, args, { timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['-C', cwd, '-c', 'color.ui=false', '-c', 'color.diff=false', ...args],
      {
        encoding: 'utf8',
        env: GIT_READONLY_ENV,
        timeout: timeoutMs,
        maxBuffer: DEFAULT_GIT_MAX_BUFFER,
      },
      (err, stdout = '', stderr = '') => {
        resolvePromise({
          ok: !err,
          err: err ?? null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

function fileStatKey(filePath) {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return stat.isFile() ? `${stat.mtimeNs}:${stat.size}:${stat.ino}` : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 'missing';
    }
    return null;
  }
}

function readFileNoFollow(absPath, maxBytes) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(absPath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { kind: 'non_file' };
    }
    if (stat.size > maxBytes) {
      return { kind: 'oversized', size: Number(stat.size) };
    }
    const buf = fs.readFileSync(fd);
    if (buf.byteLength > maxBytes) {
      return { kind: 'oversized', size: buf.byteLength };
    }
    const mode = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
    return { kind: 'file', buffer: buf, mode, size: buf.byteLength };
  } finally {
    fs.closeSync(fd);
  }
}

export function overlayIdentity(entry) {
  if (!entry || entry.kind === 'deleted' || entry.kind === 'missing') {
    return 'missing';
  }
  if (entry.kind === 'blob' || entry.kind === 'live' || entry.kind === 'git') {
    return entry.gitBlobSha;
  }
  if (entry.kind === 'oversized') {
    return `oversized:${entry.size}`;
  }
  if (entry.kind === 'symlink') {
    return `symlink:${entry.gitBlobSha ?? computeGitBlobSha(Buffer.from(entry.target ?? '', 'utf8'))}`;
  }
  return 'missing';
}

function collectBlobRefsFromOverlays(overlays, targetSet) {
  if (!overlays || typeof overlays !== 'object') return;
  for (const entry of Object.values(overlays)) {
    if (
      entry &&
      entry.kind === 'blob' &&
      typeof entry.sha256 === 'string' &&
      SHA256_HEX_RE.test(entry.sha256)
    ) {
      targetSet.add(entry.sha256);
    }
  }
}

function readJsonFileSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isWithinGcCooldown(lastRunMs, nowMs, cooldownMs) {
  if (!Number.isFinite(lastRunMs) || !Number.isFinite(cooldownMs) || cooldownMs <= 0) {
    return false;
  }
  if (lastRunMs > nowMs + MAX_GC_CLOCK_SKEW_MS) {
    return false;
  }
  return nowMs - lastRunMs < cooldownMs;
}

function normalizeTurnsFile(raw, repoRoot, branch) {
  if (!raw || typeof raw !== 'object') {
    return { version: 1, repoRoot, branch, nextIndex: 1, turns: [] };
  }
  const turns = Array.isArray(raw.turns) ? raw.turns : [];
  const maxTurnIndex = turns.reduce(
    (max, t) =>
      typeof t?.index === 'number' && Number.isInteger(t.index) && t.index > max ? t.index : max,
    0,
  );
  const nextIndex =
    typeof raw.nextIndex === 'number' &&
    Number.isInteger(raw.nextIndex) &&
    raw.nextIndex > maxTurnIndex
      ? raw.nextIndex
      : maxTurnIndex + 1;
  return {
    version: 1,
    repoRoot: typeof raw.repoRoot === 'string' ? raw.repoRoot : repoRoot,
    branch: typeof raw.branch === 'string' ? raw.branch : branch,
    nextIndex,
    turns,
  };
}

/**
 * Returns the canonical state directory for a `(repoRoot, branch)` pair under `dataDir`.
 * Matches `state.mjs` byte-for-byte via `env.normalizeRepoKey`.
 *
 * @param {string} dataDir
 * @param {string} repoRoot
 * @param {string} branch
 * @returns {string}
 */
export function getBranchStateDir(dataDir, repoRoot, branch) {
  const { repoHash, branchSlug } = normalizeRepoKey(repoRoot, branch);
  return path.join(dataDir, 'state', repoHash, branchSlug);
}

/**
 * Parses `git status --porcelain=v1 -z -uall` stdout, handling two-token `R`/`C` rename/copy pairs.
 *
 * @param {string} stdout
 * @returns {{ dirtyPaths: Set<string>, untrackedPaths: string[] }}
 */
export function parseStatusPorcelainZ(stdout) {
  const dirtyPaths = new Set();
  const untrackedPaths = [];
  if (!stdout) return { dirtyPaths, untrackedPaths };
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const filePath = token.slice(3);
    if (x === '?' && y === '?') {
      if (filePath) untrackedPaths.push(filePath);
    } else {
      if (filePath) dirtyPaths.add(filePath);
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        const oldPath = tokens[i++];
        if (oldPath) dirtyPaths.add(oldPath);
      }
    }
  }
  return { dirtyPaths, untrackedPaths };
}

/**
 * Computes the 40-hex git blob SHA-1 for a Buffer (`sha1("blob " + len + "\0" + bytes)`).
 *
 * @param {Buffer} buffer
 * @returns {string}
 */
export function computeGitBlobSha(buffer) {
  const header = Buffer.from(`blob ${buffer.byteLength}\0`, 'utf8');
  return createHash('sha1').update(header).update(buffer).digest('hex');
}

/**
 * Checks whether a relative file path has a supported image extension.
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isImageFilePath(relPath) {
  return typeof relPath === 'string' && IMAGE_EXT_RE.test(relPath);
}

function parseUserInputStepKeyLine(lineBuf) {
  if (!lineBuf || lineBuf.length === 0) return null;
  const line = lineBuf.toString('utf8').trim();
  if (!line?.includes('USER_INPUT') || !line.includes('USER_EXPLICIT')) return null;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.type !== 'USER_INPUT' ||
    parsed.source !== 'USER_EXPLICIT'
  ) {
    return null;
  }
  const stepIdx = parsed.step_index ?? parsed.stepIndex ?? '';
  const createdAt = parsed.created_at ?? parsed.createdAt ?? '';
  if (stepIdx === '' && createdAt === '') return null;
  // Opaque exact-equality key; never parsed back into stepIdx/createdAt.
  return `${stepIdx}:${createdAt}`;
}

/**
 * Scans a JSONL transcript backwards (bounded to `MAX_TRANSCRIPT_SCAN_BYTES`) to extract
 * a stable identity key for the latest explicit user input step.
 *
 * @param {string | null | undefined} transcriptPath
 * @returns {string | null}
 */
export function readLatestUserInputStepKey(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath.length === 0) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return null;

    let pos = size;
    let scanned = 0;
    let trailing = Buffer.alloc(0);

    while (pos > 0 && scanned < MAX_TRANSCRIPT_SCAN_BYTES) {
      const toRead = Math.min(TRANSCRIPT_CHUNK_BYTES, pos, MAX_TRANSCRIPT_SCAN_BYTES - scanned);
      pos -= toRead;
      const chunk = Buffer.allocUnsafe(toRead);
      let offset = 0;
      while (offset < toRead) {
        const bytesRead = fs.readSync(fd, chunk, offset, toRead - offset, pos + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      scanned += offset;
      const slice = offset === toRead ? chunk : chunk.subarray(0, offset);
      const combined = trailing.length > 0 ? Buffer.concat([slice, trailing]) : slice;

      let lineEnd = combined.length;
      let completeStart = 0;
      if (pos > 0) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl === -1) {
          trailing = combined;
          continue;
        }
        trailing = combined.subarray(0, firstNl);
        completeStart = firstNl + 1;
      } else {
        trailing = Buffer.alloc(0);
      }
      while (lineEnd > completeStart) {
        const nlIdx = combined.lastIndexOf(0x0a, lineEnd - 1);
        const lineStart = nlIdx >= completeStart ? nlIdx + 1 : completeStart;
        const stepKey = parseUserInputStepKeyLine(combined.subarray(lineStart, lineEnd));
        if (stepKey !== null) return stepKey;
        lineEnd = Math.max(nlIdx, completeStart);
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Returns true when an existing pending turn represents the same in-flight user turn
 * and its original `beforeState` / `startedAt` should be preserved across reactive wakeups.
 *
 * @param {unknown} existing
 * @param {{ prompt?: string, lastUserStepKey?: string | null, nowMs?: number }} [opts]
 * @returns {boolean}
 */
export function shouldPreservePendingTurn(
  existing,
  { prompt = '', lastUserStepKey = null, nowMs = Date.now() } = {},
) {
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return false;
  if (!Array.isArray(existing.repos) || existing.repos.length === 0) return false;
  if (typeof existing.prompt !== 'string' || existing.prompt !== prompt) return false;

  const startedMs = typeof existing.startedAt === 'string' ? Date.parse(existing.startedAt) : NaN;
  if (!Number.isFinite(startedMs)) return false;
  if (nowMs - startedMs >= MAX_PENDING_AGE_MS) return false;
  if (startedMs > nowMs + MAX_PENDING_CLOCK_SKEW_MS) return false;

  const existingStepKey =
    typeof existing.lastUserStepKey === 'string' && existing.lastUserStepKey.length > 0
      ? existing.lastUserStepKey
      : null;
  const incomingStepKey =
    typeof lastUserStepKey === 'string' && lastUserStepKey.length > 0 ? lastUserStepKey : null;
  if (existingStepKey && incomingStepKey && existingStepKey !== incomingStepKey) {
    return false;
  }

  return true;
}

async function readBranchName(repoRoot, opts) {
  const res = await runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'], opts);
  const trimmed = res.ok ? res.stdout.trim() : '';
  return trimmed.length > 0 ? trimmed : 'HEAD';
}

async function readHeadSha(repoRoot, opts) {
  const res = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], opts);
  const trimmed = res.ok ? res.stdout.trim().toLowerCase() : '';
  return GIT_SHA_RE.test(trimmed) ? trimmed : null;
}

/**
 * Discovers deduplicated git worktree roots (preserving linked Swarm worktrees via `--show-toplevel`)
 * along with each root's active branch name.
 *
 * @param {string[]} workspacePaths
 * @param {string | null} [cwd]
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<Array<{ repoRoot: string, branch: string }>>}
 */
export async function discoverHookGitRoots(workspacePaths = [], cwd = null, opts = {}) {
  const candidates = [];
  const seenCandidates = new Set();
  const pushCandidate = (raw) => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) return;
    const resolved = path.resolve(raw);
    if (!seenCandidates.has(resolved)) {
      seenCandidates.add(resolved);
      candidates.push(resolved);
    }
  };

  if (Array.isArray(workspacePaths)) {
    for (const p of workspacePaths) pushCandidate(p);
  }
  pushCandidate(cwd);

  const seenRoots = new Set();
  const results = [];

  for (const candidate of candidates) {
    const topRes = await runGit(candidate, ['rev-parse', '--show-toplevel'], opts);
    if (!topRes.ok) continue;
    const rawTop = topRes.stdout.trim();
    if (!rawTop) continue;
    const realTop = tryRealpath(rawTop) ?? path.resolve(rawTop);
    if (seenRoots.has(realTop)) continue;
    seenRoots.add(realTop);

    const branch = await readBranchName(realTop, opts);
    results.push({ repoRoot: realTop, branch });
  }

  return results;
}

/**
 * Captures a strictly read-only delta `StateSnapshot` (`{ headSha, overlays }`) for `repoRoot`.
 * Clean tracked files are never copied. When `writeBlobs !== false` and `dataDir` is provided,
 * dirty/untracked files `<= MAX_TURN_BLOB_BYTES` are written content-addressed to
 * `<dataDir>/blobs/<aa>/<sha256>`.
 *
 * @param {string} repoRoot
 * @param {string | null} dataDir
 * @param {{ timeoutMs?: number, writeBlobs?: boolean }} [opts]
 * @returns {Promise<{ repoRoot: string, branch: string, state: { headSha: string | null, overlays: Record<string, any> } }>}
 */
export async function captureRepoState(repoRoot, dataDir = null, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const writeBlobs = opts.writeBlobs !== false && typeof dataDir === 'string' && dataDir.length > 0;
  const realRoot = tryRealpath(repoRoot) ?? path.resolve(repoRoot);

  const [branch, headSha, statusRes] = await Promise.all([
    readBranchName(realRoot, { timeoutMs }),
    readHeadSha(realRoot, { timeoutMs }),
    runGit(realRoot, ['status', '--porcelain=v1', '-z', '-uall'], { timeoutMs }),
  ]);

  if (!statusRes.ok) {
    throw statusRes.err ?? new Error(`git status failed for ${realRoot}`);
  }

  const { dirtyPaths, untrackedPaths } = parseStatusPorcelainZ(statusRes.stdout);
  const candidatePaths = new Set([...dirtyPaths, ...untrackedPaths]);
  const overlays = {};

  for (const relPath of candidatePaths) {
    const absPath = path.resolve(realRoot, relPath);
    if (!isWithinRoot(absPath, realRoot)) continue;

    let lstat;
    try {
      lstat = fs.lstatSync(absPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        overlays[relPath] = { kind: 'deleted' };
        continue;
      }
      continue;
    }

    if (lstat.isSymbolicLink()) {
      try {
        const target = fs.readlinkSync(absPath);
        const gitBlobSha = computeGitBlobSha(Buffer.from(target, 'utf8'));
        overlays[relPath] = { kind: 'symlink', target, gitBlobSha };
      } catch {
        overlays[relPath] = { kind: 'deleted' };
      }
      continue;
    }

    if (!lstat.isFile()) {
      if (lstat.isDirectory() && dirtyPaths.has(relPath) && !relPath.endsWith('/')) {
        overlays[relPath] = { kind: 'deleted' };
      }
      continue;
    }

    if (lstat.size > MAX_TURN_BLOB_BYTES) {
      overlays[relPath] = {
        kind: 'oversized',
        size: Number(lstat.size),
        isBinary: COMMON_BINARY_EXT_RE.test(relPath),
      };
      continue;
    }

    let readResult;
    try {
      readResult = readFileNoFollow(absPath, MAX_TURN_BLOB_BYTES);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        overlays[relPath] = { kind: 'deleted' };
        continue;
      }
      continue;
    }

    if (readResult.kind === 'oversized') {
      overlays[relPath] = {
        kind: 'oversized',
        size: readResult.size,
        isBinary: COMMON_BINARY_EXT_RE.test(relPath),
      };
      continue;
    }

    if (readResult.kind !== 'file') {
      continue;
    }

    const { buffer, mode, size } = readResult;
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const gitBlobSha = computeGitBlobSha(buffer);
    const isBinary = buffer.subarray(0, BINARY_PROBE_BYTES).includes(0);

    if (writeBlobs) {
      const blobPath = path.join(dataDir, 'blobs', sha256.slice(0, 2), sha256);
      if (!fs.existsSync(blobPath)) {
        writeBufferAtomic(blobPath, buffer);
      } else {
        try {
          const now = new Date();
          fs.utimesSync(blobPath, now, now);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            writeBufferAtomic(blobPath, buffer);
          }
        }
      }
      overlays[relPath] = { kind: 'blob', sha256, gitBlobSha, size, mode, isBinary };
    } else {
      overlays[relPath] = { kind: 'live', sha256, gitBlobSha, size, mode, isBinary };
    }
  }

  return {
    repoRoot: realRoot,
    branch,
    state: { headSha, overlays },
  };
}

async function commitExists(repoRoot, sha, opts) {
  if (sha === null) return true;
  if (typeof sha !== 'string' || !GIT_SHA_RE.test(sha)) return false;
  const res = await runGit(repoRoot, ['cat-file', '-e', `${sha}^{commit}`], opts);
  return res.ok;
}

async function gitDiffRawPaths(repoRoot, beforeTree, afterTree, opts) {
  const res = await runGit(
    repoRoot,
    ['diff', '--raw', '-z', '--no-renames', beforeTree, afterTree],
    opts,
  );
  if (!res.ok || !res.stdout) return [];
  const tokens = res.stdout.split('\0');
  const paths = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i];
    const relPath = tokens[i + 1];
    if (meta?.startsWith(':') && relPath) {
      paths.push(relPath);
    }
  }
  return paths;
}

async function lsTreeMap(repoRoot, headSha, relPaths, opts) {
  const map = new Map();
  if (!headSha || relPaths.length === 0) return map;

  for (let i = 0; i < relPaths.length; i += LS_TREE_PATH_CHUNK) {
    const chunk = relPaths.slice(i, i + LS_TREE_PATH_CHUNK);
    const res = await runGit(
      repoRoot,
      ['--literal-pathspecs', 'ls-tree', '-r', '-z', headSha, '--', ...chunk],
      opts,
    );
    if (!res.ok || !res.stdout) continue;
    const records = res.stdout.split('\0');
    for (const record of records) {
      if (!record) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx);
      const relPath = record.slice(tabIdx + 1);
      const parts = meta.split(' ');
      if (parts.length !== 3) continue;
      const [mode, type, oid] = parts;
      if (type !== 'blob') continue;
      if (mode === '120000') {
        map.set(relPath, {
          kind: 'symlink',
          gitBlobSha: oid.toLowerCase(),
          mode,
          isBinary: false,
        });
      } else {
        map.set(relPath, { kind: 'git', gitBlobSha: oid.toLowerCase(), mode, isBinary: null });
      }
    }
  }

  return map;
}

/**
 * Reconciles two `StateSnapshot` objects into exact changed file summaries in O(candidates)
 * with zero `git cat-file` blob reads.
 *
 * @param {string} repoRoot
 * @param {{ headSha: string | null, overlays?: Record<string, any> }} beforeState
 * @param {{ headSha: string | null, overlays?: Record<string, any> }} afterState
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ files: Array<{ path: string, status: 'A' | 'M' | 'D', isBinary: boolean, isImage: boolean, oversized?: boolean, contentHash: string }>, expiredHead: boolean }>}
 */
export async function reconcileSnapshotDiff(repoRoot, beforeState, afterState, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const gitOpts = { timeoutMs };
  const beforeHead = beforeState?.headSha ?? null;
  const afterHead = afterState?.headSha ?? null;
  const beforeOverlays = beforeState?.overlays ?? {};
  const afterOverlays = afterState?.overlays ?? {};

  const [beforeValid, afterValid] = await Promise.all([
    commitExists(repoRoot, beforeHead, gitOpts),
    commitExists(repoRoot, afterHead, gitOpts),
  ]);
  const expiredHead = !beforeValid || !afterValid;

  const beforeTree = beforeHead ?? EMPTY_TREE_SHA;
  const afterTree = afterHead ?? EMPTY_TREE_SHA;

  const candidateSet = new Set([...Object.keys(beforeOverlays), ...Object.keys(afterOverlays)]);

  if (!expiredHead && beforeTree !== afterTree) {
    const diffPaths = await gitDiffRawPaths(repoRoot, beforeTree, afterTree, gitOpts);
    for (const p of diffPaths) candidateSet.add(p);
  }

  const candidates = [...candidateSet].sort();
  if (candidates.length === 0) {
    return { files: [], expiredHead };
  }

  const needBeforeTree = beforeValid && beforeHead !== null;
  const needAfterTree = afterValid && afterHead !== null;
  const beforeLookupPaths = needBeforeTree
    ? candidates.filter((p) => !Object.hasOwn(beforeOverlays, p))
    : [];
  const afterLookupPaths = needAfterTree
    ? candidates.filter((p) => !Object.hasOwn(afterOverlays, p))
    : [];

  let beforeTreeMap = new Map();
  let afterTreeMap = new Map();

  if (needBeforeTree && needAfterTree && beforeHead === afterHead) {
    const union = [...new Set([...beforeLookupPaths, ...afterLookupPaths])];
    const sharedMap = await lsTreeMap(repoRoot, beforeHead, union, gitOpts);
    beforeTreeMap = sharedMap;
    afterTreeMap = sharedMap;
  } else {
    [beforeTreeMap, afterTreeMap] = await Promise.all([
      needBeforeTree ? lsTreeMap(repoRoot, beforeHead, beforeLookupPaths, gitOpts) : new Map(),
      needAfterTree ? lsTreeMap(repoRoot, afterHead, afterLookupPaths, gitOpts) : new Map(),
    ]);
  }

  const files = [];
  for (const relPath of candidates) {
    const beforeEntry = Object.hasOwn(beforeOverlays, relPath)
      ? beforeOverlays[relPath]
      : (beforeTreeMap.get(relPath) ?? { kind: 'missing' });
    const afterEntry = Object.hasOwn(afterOverlays, relPath)
      ? afterOverlays[relPath]
      : (afterTreeMap.get(relPath) ?? { kind: 'missing' });

    const beforeId = overlayIdentity(beforeEntry);
    const afterId = overlayIdentity(afterEntry);
    if (beforeId === afterId) continue;

    let status = 'M';
    if (beforeId === 'missing') {
      status = 'A';
    } else if (afterId === 'missing') {
      status = 'D';
    }

    const isImage = isImageFilePath(relPath);
    const beforeHasBinary = typeof beforeEntry?.isBinary === 'boolean';
    const afterHasBinary = typeof afterEntry?.isBinary === 'boolean';
    const isBinary =
      beforeHasBinary || afterHasBinary
        ? Boolean(beforeEntry?.isBinary) || Boolean(afterEntry?.isBinary)
        : COMMON_BINARY_EXT_RE.test(relPath);

    const oversized = beforeEntry?.kind === 'oversized' || afterEntry?.kind === 'oversized';
    const contentHash = sha256Prefix(`${relPath}|${beforeId}|${afterId}`, 16);

    files.push({
      path: relPath,
      status,
      isBinary,
      isImage,
      ...(oversized ? { oversized: true } : {}),
      contentHash,
    });
  }

  return { files, expiredHead };
}

/**
 * Creates a file-backed turn snapshot & blob store rooted under `dataDir`.
 *
 * @param {string} dataDir
 */
export function createTurnStore(dataDir) {
  const blobsRoot = path.resolve(dataDir, 'blobs');
  const pendingRoot = path.join(dataDir, 'pending');
  const stateRoot = path.join(dataDir, 'state');
  const gcStatePath = path.join(dataDir, BLOBS_GC_STATE_FILENAME);
  const turnsCache = new Map();

  function readGcLastRunMs() {
    const parsed = readJsonFileSafe(gcStatePath);
    return typeof parsed?.lastRunMs === 'number' && Number.isFinite(parsed.lastRunMs)
      ? parsed.lastRunMs
      : null;
  }

  function writeGcLastRunMs(nowMs) {
    try {
      writeJsonAtomic(gcStatePath, { version: 1, lastRunMs: nowMs });
    } catch {
      // best-effort cooldown persistence
    }
  }

  function getTurnsPath(repoRoot, branch) {
    return path.join(getBranchStateDir(dataDir, repoRoot, branch), 'turns.json');
  }

  function getPendingPath(conversationId) {
    return path.join(pendingRoot, `${sha256Prefix(String(conversationId ?? ''), 16)}.json`);
  }

  function getBlobPath(sha256) {
    return path.join(blobsRoot, sha256.slice(0, 2), sha256);
  }

  function readBlobBuffer(sha256) {
    if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
      return null;
    }
    const candidate = getBlobPath(sha256);
    if (!isWithinRoot(candidate, blobsRoot)) {
      return null;
    }
    const realBlobsRoot = tryRealpath(blobsRoot);
    const realCandidate = tryRealpath(candidate);
    if (!realBlobsRoot || !realCandidate || !isWithinRoot(realCandidate, realBlobsRoot)) {
      return null;
    }
    try {
      return fs.readFileSync(realCandidate);
    } catch {
      return null;
    }
  }

  function loadTurns(repoRoot, branch) {
    const turnsPath = getTurnsPath(repoRoot, branch);
    const statKey = fileStatKey(turnsPath);
    if (!statKey || statKey === 'missing') {
      turnsCache.delete(turnsPath);
      return [];
    }
    const cached = turnsCache.get(turnsPath);
    if (cached && cached.statKey === statKey) {
      return structuredClone(cached.turns);
    }
    const parsed = normalizeTurnsFile(readJsonFileSafe(turnsPath), repoRoot, branch);
    turnsCache.set(turnsPath, { statKey, turns: parsed.turns });
    return structuredClone(parsed.turns);
  }

  function loadTurnById(repoRoot, branch, turnId) {
    if (typeof turnId !== 'string' || turnId.length === 0) return null;
    return loadTurns(repoRoot, branch).find((t) => t.turnId === turnId) ?? null;
  }

  function writePendingTurn(pending) {
    writeJsonAtomic(getPendingPath(pending.conversationId), pending);
  }

  function readPendingTurn(conversationId) {
    return readJsonFileSafe(getPendingPath(conversationId));
  }

  function clearPendingTurn(conversationId, expectedPendingId = null) {
    const pendingPath = getPendingPath(conversationId);
    if (typeof expectedPendingId === 'string' && expectedPendingId.length > 0) {
      const current = readJsonFileSafe(pendingPath);
      if (
        current &&
        typeof current === 'object' &&
        typeof current.pendingId === 'string' &&
        current.pendingId.length > 0 &&
        current.pendingId !== expectedPendingId
      ) {
        return;
      }
    }
    try {
      fs.unlinkSync(pendingPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  async function pruneUnreferencedBlobs(opts = {}) {
    const minAgeMs = opts.minAgeMs ?? BLOB_GC_GRACE_MS;
    const nowMs = opts.nowMs ?? Date.now();
    const cooldownMs = opts.cooldownMs ?? 0;
    const skipIfLocked = Boolean(opts.skipIfLocked);
    const lockPath = path.join(dataDir, '.blobs-gc.lock');

    if (cooldownMs > 0 && isWithinGcCooldown(readGcLastRunMs(), nowMs, cooldownMs)) {
      return { removed: 0, skipped: true };
    }

    try {
      return await withFileLock(
        lockPath,
        async () => {
          if (cooldownMs > 0 && isWithinGcCooldown(readGcLastRunMs(), nowMs, cooldownMs)) {
            return { removed: 0, skipped: true };
          }

          const referenced = new Set();

          // 1. Scan all pending/*.json (and expire abandoned pending files older than MAX_PENDING_AGE_MS)
          //    even when blobsRoot does not yet exist.
          if (fs.existsSync(pendingRoot)) {
            const pendingCutoffMs = nowMs - MAX_PENDING_AGE_MS;
            for (const entry of fs.readdirSync(pendingRoot, { withFileTypes: true })) {
              if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
              const pendingPath = path.join(pendingRoot, entry.name);
              const pending = readJsonFileSafe(pendingPath);
              const startedMs =
                pending && typeof pending.startedAt === 'string'
                  ? Date.parse(pending.startedAt)
                  : NaN;
              let isStale = false;
              if (Number.isFinite(startedMs) && startedMs <= nowMs + MAX_PENDING_CLOCK_SKEW_MS) {
                isStale = nowMs - startedMs >= MAX_PENDING_AGE_MS;
              } else {
                try {
                  isStale = fs.statSync(pendingPath).mtimeMs < pendingCutoffMs;
                } catch {
                  continue;
                }
              }
              if (isStale) {
                try {
                  fs.unlinkSync(pendingPath);
                } catch (err) {
                  if (err?.code !== 'ENOENT') {
                    throw err;
                  }
                }
                continue;
              }
              if (!pending || !Array.isArray(pending.repos)) continue;
              for (const repo of pending.repos) {
                collectBlobRefsFromOverlays(repo?.beforeState?.overlays, referenced);
              }
            }
          }

          if (!fs.existsSync(blobsRoot)) {
            writeGcLastRunMs(nowMs);
            return { removed: 0 };
          }

          // 2. Scan all state/*/*/turns.json
          if (fs.existsSync(stateRoot)) {
            for (const repoEntry of fs.readdirSync(stateRoot, { withFileTypes: true })) {
              if (!repoEntry.isDirectory()) continue;
              const repoDir = path.join(stateRoot, repoEntry.name);
              for (const branchEntry of fs.readdirSync(repoDir, { withFileTypes: true })) {
                if (!branchEntry.isDirectory()) continue;
                const turnsFile = path.join(repoDir, branchEntry.name, 'turns.json');
                const parsed = readJsonFileSafe(turnsFile);
                if (!parsed || !Array.isArray(parsed.turns)) continue;
                for (const turn of parsed.turns) {
                  collectBlobRefsFromOverlays(turn?.beforeState?.overlays, referenced);
                  collectBlobRefsFromOverlays(turn?.afterState?.overlays, referenced);
                }
              }
            }
          }

          const cutoffMs = nowMs - minAgeMs;
          let removed = 0;

          for (const prefixEntry of fs.readdirSync(blobsRoot, { withFileTypes: true })) {
            if (!prefixEntry.isDirectory()) continue;
            const prefixDir = path.join(blobsRoot, prefixEntry.name);
            const files = fs.readdirSync(prefixDir, { withFileTypes: true });
            for (const fileEntry of files) {
              if (!fileEntry.isFile() || !SHA256_HEX_RE.test(fileEntry.name)) continue;
              if (referenced.has(fileEntry.name)) continue;
              const blobPath = path.join(prefixDir, fileEntry.name);
              let stat;
              try {
                stat = fs.statSync(blobPath);
              } catch {
                continue;
              }
              if (stat.mtimeMs < cutoffMs) {
                try {
                  fs.unlinkSync(blobPath);
                  removed += 1;
                } catch (err) {
                  if (err?.code !== 'ENOENT') {
                    throw err;
                  }
                }
              }
            }
          }

          writeGcLastRunMs(nowMs);
          return { removed };
        },
        skipIfLocked ? { timeoutMs: 0 } : undefined,
      );
    } catch (err) {
      if (
        skipIfLocked &&
        err instanceof Error &&
        err.message.startsWith('Timed out acquiring file lock:')
      ) {
        return { removed: 0, skipped: true };
      }
      throw err;
    }
  }

  async function appendTurn(repoRoot, branch, input, opts = {}) {
    const nowMs = opts.nowMs ?? Date.now();
    const stateDir = getBranchStateDir(dataDir, repoRoot, branch);
    const turnsPath = path.join(stateDir, 'turns.json');
    const lockPath = path.join(stateDir, '.turns.lock');

    const { turn, prunedCount } = await withFileLock(lockPath, async () => {
      const current = normalizeTurnsFile(readJsonFileSafe(turnsPath), repoRoot, branch);
      const index = current.nextIndex;
      const turnId = `turn-${index}`;
      const files = Array.isArray(input.files) ? input.files : [];

      const record = {
        ...input,
        turnId,
        index,
        changedFileCount: files.length,
        hasImages: files.some((f) => Boolean(f.isImage)),
      };

      const nextIndex = index + 1;
      const allTurns = [...current.turns, record];
      const ageCutoff = nowMs - MAX_TURN_AGE_MS;

      const ageFiltered = allTurns.filter((t) => {
        const ts = Date.parse(t?.endedAt || t?.startedAt || '');
        if (!Number.isFinite(ts)) return true;
        return ts >= ageCutoff;
      });
      const retained =
        ageFiltered.length > MAX_TURNS_PER_BRANCH
          ? ageFiltered.slice(-MAX_TURNS_PER_BRANCH)
          : ageFiltered;
      const pruned = allTurns.length - retained.length;

      writeJsonAtomic(turnsPath, {
        version: 1,
        repoRoot,
        branch,
        nextIndex,
        turns: retained,
      });
      turnsCache.delete(turnsPath);

      return { turn: record, prunedCount: pruned };
    });

    if (prunedCount > 0) {
      const gcCooldownMs = opts.gcCooldownMs ?? BLOB_GC_COOLDOWN_MS;
      if (!isWithinGcCooldown(readGcLastRunMs(), nowMs, gcCooldownMs)) {
        try {
          await pruneUnreferencedBlobs({
            nowMs,
            cooldownMs: gcCooldownMs,
            skipIfLocked: true,
          });
        } catch {
          // best-effort GC
        }
      }
    }

    return { turn, prunedCount };
  }

  return {
    getTurnsPath,
    getPendingPath,
    getBlobPath,
    readBlobBuffer,
    loadTurns,
    loadTurnById,
    writePendingTurn,
    readPendingTurn,
    clearPendingTurn,
    appendTurn,
    pruneUnreferencedBlobs,
  };
}
