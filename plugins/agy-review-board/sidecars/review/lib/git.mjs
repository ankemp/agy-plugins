import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Prefix } from '@agy/plugin-utils';
import { tryRealpath } from './env.mjs';
import { lruGet, lruSet } from './lru.mjs';
import {
  MAX_TURN_BLOB_BYTES,
  captureRepoState,
  computeGitBlobSha,
  createTurnStore,
  overlayIdentity,
  parseStatusPorcelainZ,
  reconcileSnapshotDiff,
} from './turns.mjs';

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export const MAX_IMAGE_BLOB_BYTES = 10 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;
const MAX_CONCURRENT_GIT = 8;
const MAX_SHA_CACHE_ENTRIES = 1024;
const MAX_FILE_HASH_CACHE = 512;
const MAX_COMMIT_LIST_CACHE = 128;
const MAX_PATCH_CACHE = 128;
const SNAPSHOT_PATHSPEC_CHUNK = 200;
const DEFAULT_EMPTY_TREE_MAX_COMMITS = 500;
const ZERO_OID_RE = /^0+$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,40}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: detects characters git C-quotes in diff headers even with core.quotepath=false
const GIT_QUOTED_PATH_RE = /["\\\x00-\x1f\x7f]/;
const LS_TREE_LONG_RE = /^(\d{6}) (\S+) ([0-9a-fA-F]{40})[ ]+(\S+)$/;
const CAT_FILE_HEADER_RE = /^([0-9a-fA-F]{40}) (\S+) (\d+)$/;
const TRACKED_STATUS_SET = new Set(['A', 'M', 'D', 'R', 'C']);
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };

const shaCache = new Map();
const fileHashCache = new Map();
const commitListCache = new Map();
const patchCache = new Map();
const snapshotPatchCache = new Map();
const snapshotNumstatCache = new Map();

let activeGitSlots = 0;
const gitWaitQueue = [];

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function acquireGitSlot(signal) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }
  if (activeGitSlots < MAX_CONCURRENT_GIT) {
    activeGitSlots += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal: signal ?? null, onAbort: null };
    if (signal) {
      waiter.onAbort = () => {
        const idx = gitWaitQueue.indexOf(waiter);
        if (idx !== -1) gitWaitQueue.splice(idx, 1);
        reject(makeAbortError(signal));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    gitWaitQueue.push(waiter);
  });
}

function releaseGitSlot() {
  if (gitWaitQueue.length > 0) {
    const next = gitWaitQueue.shift();
    if (next.onAbort && next.signal) {
      next.signal.removeEventListener('abort', next.onAbort);
    }
    next.resolve();
    return;
  }
  activeGitSlots = Math.max(0, activeGitSlots - 1);
}

async function mapWithConcurrency(items, limit, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx;
        nextIdx += 1;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

function makeInvalidRefError(label, value) {
  const err = new Error(`Invalid ${label}: ${String(value)}`);
  err.code = 'INVALID_REF';
  return err;
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
}

function isSelfRemoteRef(fullRef, currentBranch) {
  if (!currentBranch || !fullRef.startsWith('refs/remotes/')) return false;
  const rest = fullRef.slice('refs/remotes/'.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return false;
  return rest.slice(slashIdx + 1) === currentBranch;
}

export function assertSafeRef(value, label = 'ref') {
  if (typeof value !== 'string' || value.length === 0) {
    throw makeInvalidRefError(label, value);
  }
  if (
    value.startsWith('-') ||
    value.startsWith('^') ||
    value.includes('\0') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters in git refs
    /[\s\x01-\x1f\x7f]/.test(value)
  ) {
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

export function isVanishedError(err, worktreePath) {
  if (!fs.existsSync(worktreePath)) return true;
  if (!err) return false;
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return true;
  const stderr = typeof err.stderr === 'string' ? err.stderr : '';
  if (/not a git repository/i.test(stderr) || /no such file or directory/i.test(stderr)) {
    return true;
  }
  return false;
}

const GIT_NO_COLOR_ARGS = ['-c', 'color.ui=false', '-c', 'color.diff=false'];

/**
 * Executes a `git` command asynchronously with explicit timeout, buffer limits,
 * concurrency cap (`MAX_CONCURRENT_GIT`), `GIT_OPTIONAL_LOCKS=0`, and optional `AbortSignal`.
 * Rejects with a structured Error including exit `code` and `stderr`.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ timeoutMs?: number, maxBuffer?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export async function runGit(cwd, args, opts = {}) {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const signal = opts.signal;

  await acquireGitSlot(signal);
  try {
    return await new Promise((resolve, reject) => {
      execFile(
        'git',
        [...GIT_NO_COLOR_ARGS, ...args],
        { cwd, timeout, maxBuffer, encoding: 'utf8', env: GIT_ENV, signal },
        (err, stdout, stderr) => {
          if (err) {
            if (signal?.aborted || err.name === 'AbortError' || err.code === 'ABORT_ERR') {
              reject(makeAbortError(signal));
              return;
            }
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
  } finally {
    releaseGitSlot();
  }
}

/**
 * Returns `true` only when `HEAD` is a symbolic ref pointing to a branch ref that
 * does not exist yet (unborn repository). Returns `false` for normal repos, detached
 * HEAD, missing directories, timeouts, or any non-`1` git failure.
 *
 * @param {string} repoRoot
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<boolean>}
 */
export async function isUnbornHead(repoRoot, opts = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return false;
  let fullRef;
  try {
    const { stdout } = await runGit(repoRoot, ['symbolic-ref', '--quiet', 'HEAD'], {
      signal: opts.signal,
    });
    fullRef = stdout.trim();
  } catch {
    return false;
  }
  if (!fullRef || fullRef.startsWith('-') || fullRef.includes('\0')) return false;
  try {
    await runGit(repoRoot, ['show-ref', '--verify', '--quiet', fullRef], {
      signal: opts.signal,
    });
    return false;
  } catch (err) {
    return err?.code === 1;
  }
}

export async function resolveCommitOrNull(repoRoot, ref, opts = {}) {
  if (!ref || typeof ref !== 'string') return null;
  if (ref.startsWith('-') || ref.startsWith('^') || ref.includes('\0')) return null;
  try {
    const { stdout } = await runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`], {
      signal: opts.signal,
    });
    const sha = stdout.trim();
    return FULL_SHA_RE.test(sha) ? sha : null;
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    return null;
  }
}

async function isCommitAncestor(repoRoot, ancestorRef, descendantRef, opts = {}) {
  if (!ancestorRef || !descendantRef) return false;
  if (ancestorRef === descendantRef) return true;
  try {
    await runGit(repoRoot, ['merge-base', '--is-ancestor', ancestorRef, descendantRef], {
      signal: opts.signal,
    });
    return true;
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    return false;
  }
}

async function getCurrentBranchName(repoRoot, opts = {}) {
  try {
    const { stdout } = await runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'], {
      signal: opts.signal,
    });
    const name = stdout.trim();
    return name || null;
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    return null;
  }
}

const REBASE_PROBE_CONCURRENCY = 4;

async function forEachBranchRef(repoRoot, extraArgs = [], opts = {}) {
  try {
    const { stdout } = await runGit(
      repoRoot,
      [
        'for-each-ref',
        ...extraArgs,
        '--format=%(refname)%09%(refname:short)%09%(objectname)%09%(symref:short)',
        'refs/heads',
        'refs/remotes',
      ],
      { signal: opts.signal },
    );
    const refs = [];
    let originHeadTarget = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [rawFullRef = '', rawShortRef = '', rawObjectName = '', rawSymrefShort = ''] =
        line.split('\t');
      const fullRef = rawFullRef.trim();
      const shortRef = rawShortRef.trim();
      const objectName = rawObjectName.trim();
      const symrefShort = rawSymrefShort.trim();
      if (fullRef === 'refs/remotes/origin/HEAD') {
        if (symrefShort && !symrefShort.startsWith('-')) {
          originHeadTarget = symrefShort;
        }
        continue;
      }
      if (
        !shortRef ||
        shortRef.startsWith('-') ||
        (fullRef.startsWith('refs/remotes/') && fullRef.endsWith('/HEAD'))
      ) {
        continue;
      }
      refs.push({ fullRef, shortRef, objectName });
    }
    return { ok: true, refs, originHeadTarget };
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    return { ok: false, refs: [], originHeadTarget: null };
  }
}

async function getBranchRefSnapshot(repoRoot, opts = {}) {
  const { ok, refs, originHeadTarget } = await forEachBranchRef(repoRoot, [], opts);
  const localSet = new Set();
  const remoteSet = new Set();
  const byFullRef = new Map();
  const bySha = new Map();
  for (const entry of refs) {
    const { fullRef, shortRef, objectName } = entry;
    byFullRef.set(fullRef, entry);
    if (objectName) {
      let list = bySha.get(objectName);
      if (!list) {
        list = [];
        bySha.set(objectName, list);
      }
      list.push(entry);
    }
    if (fullRef.startsWith('refs/heads/')) {
      localSet.add(shortRef);
    } else if (fullRef.startsWith('refs/remotes/')) {
      remoteSet.add(shortRef);
    }
  }
  const localRefs = [...localSet].sort();
  const remoteRefs = [...remoteSet].sort();
  const availableRefs = [...new Set([...localRefs, ...remoteRefs])].sort();
  return {
    ok,
    refs,
    availableRefs,
    localRefs,
    remoteRefs,
    originHeadTarget,
    byFullRef,
    bySha,
  };
}

function resolveBranchRefFromSnapshot(snapshot, ref) {
  if (!snapshot?.ok || !ref) return null;
  if (ref.startsWith('refs/')) {
    return snapshot.byFullRef.get(ref) ?? null;
  }
  return (
    snapshot.byFullRef.get(`refs/heads/${ref}`) ??
    snapshot.byFullRef.get(`refs/remotes/${ref}`) ??
    snapshot.byFullRef.get(`refs/${ref}`) ??
    null
  );
}

async function resolveDefaultMergeBase(
  repoRoot,
  currentBranch,
  headSha,
  getRefSnapshot,
  opts = {},
) {
  const snapshot = getRefSnapshot ? await getRefSnapshot() : null;
  const candidates = [];
  if (snapshot?.ok) {
    if (snapshot.originHeadTarget) {
      candidates.push(snapshot.originHeadTarget);
    }
  } else {
    try {
      const { stdout } = await runGit(
        repoRoot,
        ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
        { signal: opts.signal },
      );
      const originTarget = stdout.trim();
      if (originTarget && !originTarget.startsWith('-')) {
        candidates.push(originTarget);
      }
    } catch (err) {
      if (isAbortError(err, opts.signal)) throw err;
      // No origin/HEAD symbolic ref
    }
  }

  if (currentBranch !== 'main') candidates.push('main');
  if (currentBranch !== 'master') candidates.push('master');

  const seenCandidates = new Set();
  for (const candidate of candidates) {
    if (seenCandidates.has(candidate)) continue;
    seenCandidates.add(candidate);

    const candSha = snapshot?.ok
      ? (resolveBranchRefFromSnapshot(snapshot, candidate)?.objectName ?? null)
      : await resolveCommitOrNull(repoRoot, candidate, opts);
    if (!candSha) continue;
    if (candSha === headSha) {
      return {
        baseRef: candidate,
        baseSha: headSha,
        source: 'merge-base',
      };
    }
    try {
      const { stdout } = await runGit(repoRoot, ['merge-base', headSha, candSha], {
        signal: opts.signal,
      });
      const mb = stdout.trim();
      if (mb) {
        return {
          baseRef: candidate,
          baseSha: mb,
          source: 'merge-base',
        };
      }
    } catch (err) {
      if (isAbortError(err, opts.signal)) throw err;
      // No merge-base (unrelated histories, etc.)
    }
  }
  return null;
}

async function isCommitContainedInOtherBranch(repoRoot, sha, currentBranch, opts = {}) {
  const currentFull = `refs/heads/${currentBranch}`;
  const snapshot = opts.snapshot;
  if (snapshot?.ok) {
    const tipMatches = snapshot.bySha.get(sha);
    if (tipMatches) {
      for (const { fullRef } of tipMatches) {
        if (fullRef !== currentFull && !isSelfRemoteRef(fullRef, currentBranch)) {
          return true;
        }
      }
    }
    let hasOtherBranch = false;
    for (const { fullRef } of snapshot.refs) {
      if (fullRef !== currentFull && !isSelfRemoteRef(fullRef, currentBranch)) {
        hasOtherBranch = true;
        break;
      }
    }
    if (!hasOtherBranch) return false;
  }
  const { refs } = await forEachBranchRef(repoRoot, ['--contains', sha], opts);
  for (const { fullRef } of refs) {
    if (fullRef === currentFull || isSelfRemoteRef(fullRef, currentBranch)) continue;
    return true;
  }
  return false;
}

async function findBranchPointingAt(repoRoot, sha, currentBranch, opts = {}) {
  const snapshot = opts.snapshot;
  const refs = snapshot?.ok
    ? (snapshot.bySha.get(sha) ?? [])
    : (await forEachBranchRef(repoRoot, ['--points-at', sha], opts)).refs;
  const currentFull = `refs/heads/${currentBranch}`;
  const locals = [];
  const remotes = [];
  for (const { fullRef, shortRef } of refs) {
    if (fullRef === currentFull || isSelfRemoteRef(fullRef, currentBranch)) continue;
    if (fullRef.startsWith('refs/heads/')) {
      locals.push(shortRef);
    } else if (fullRef.startsWith('refs/remotes/')) {
      remotes.push(shortRef);
    }
  }
  if (locals.includes('main')) return 'main';
  if (locals.includes('master')) return 'master';
  locals.sort();
  if (locals.length > 0) return locals[0];
  remotes.sort();
  if (remotes.length > 0) return remotes[0];
  return null;
}

async function resolveBranchForkPoint(
  repoRoot,
  currentBranch,
  headSha,
  getDefaultMergeBase,
  getRefSnapshot,
  opts = {},
) {
  if (!headSha || !currentBranch || currentBranch === 'HEAD') return null;

  const snapshotPromise = getRefSnapshot ? getRefSnapshot() : Promise.resolve(null);
  snapshotPromise.catch(() => {});

  let reflogOut = '';
  try {
    const res = await runGit(
      repoRoot,
      ['reflog', 'show', '--format=%H%x09%gs', `refs/heads/${currentBranch}`],
      { signal: opts.signal },
    );
    reflogOut = res.stdout;
  } catch (err) {
    if (isAbortError(err, opts.signal)) throw err;
    return null;
  }

  const entries = [];
  for (const line of reflogOut.split(/\r?\n/)) {
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;
    const sha = line.slice(0, tabIdx).trim();
    const message = line.slice(tabIdx + 1).trim();
    if (sha && message) entries.push({ sha, message });
  }
  if (entries.length === 0) return null;

  let originIdx = -1;
  let originMatch = null;
  for (let i = 0; i < entries.length; i++) {
    const match = entries[i].message.match(/^branch: (?:Created from|Reset to) (.+)$/);
    if (match) {
      originIdx = i;
      originMatch = match;
      break;
    }
  }
  if (originIdx === -1 || !originMatch) return null;

  const originSha = entries[originIdx].sha;
  const rawSource = originMatch[1].trim();
  if (!rawSource) return null;

  // Ignore self-tracking remote checkouts (e.g. `git checkout feat/x` creating from `origin/feat/x`)
  if (rawSource === currentBranch || rawSource === `refs/heads/${currentBranch}`) return null;
  if (isSelfRemoteRef(rawSource, currentBranch)) return null;

  const snapshot = await snapshotPromise;
  const snapshotOpts = { ...opts, snapshot };

  if (
    !rawSource.startsWith('refs/') &&
    isSelfRemoteRef(`refs/remotes/${rawSource}`, currentBranch)
  ) {
    const remoteSelf = snapshot?.ok
      ? (snapshot.byFullRef.get(`refs/remotes/${rawSource}`)?.objectName ?? null)
      : await resolveCommitOrNull(repoRoot, `refs/remotes/${rawSource}`, opts);
    if (remoteSelf) return null;
  }

  // Check if the branch was rebased onto another branch (ignoring intra-branch `rebase -i HEAD~N`)
  const seenRawOntos = new Set();
  const rawOntos = [];
  for (let i = 0; i < originIdx; i++) {
    const rebaseMatch = entries[i].message.match(
      /^(?:rebase|pull(?:\s+--rebase)?)\b[^:]*\(finish\): .* onto ([0-9a-f]{7,40})$/i,
    );
    if (!rebaseMatch) continue;
    const rawOnto = rebaseMatch[1].toLowerCase();
    if (seenRawOntos.has(rawOnto)) continue;
    seenRawOntos.add(rawOnto);
    rawOntos.push(rawOnto);
  }

  let validRebaseOnto = null;
  if (rawOntos.length > 0) {
    const shortOntos = rawOntos.filter((raw) => !FULL_SHA_RE.test(raw));
    const shortResolvedMap = new Map();
    if (shortOntos.length > 0) {
      const resolvedShorts = await mapWithConcurrency(shortOntos, REBASE_PROBE_CONCURRENCY, (raw) =>
        resolveCommitOrNull(repoRoot, raw, opts),
      );
      for (let i = 0; i < shortOntos.length; i++) {
        if (resolvedShorts[i]) shortResolvedMap.set(shortOntos[i], resolvedShorts[i]);
      }
    }

    const seenResolvedOntos = new Set();
    const uniqueOntoShas = [];
    for (const raw of rawOntos) {
      const sha = FULL_SHA_RE.test(raw) ? raw : shortResolvedMap.get(raw);
      if (!sha || seenResolvedOntos.has(sha)) continue;
      seenResolvedOntos.add(sha);
      uniqueOntoShas.push(sha);
    }

    for (let start = 0; start < uniqueOntoShas.length; start += REBASE_PROBE_CONCURRENCY) {
      const batch = uniqueOntoShas.slice(start, start + REBASE_PROBE_CONCURRENCY);
      const matches = await Promise.all(
        batch.map(async (ontoSha) => {
          const [isAnc, isContained] = await Promise.all([
            isCommitAncestor(repoRoot, ontoSha, headSha, opts),
            isCommitContainedInOtherBranch(repoRoot, ontoSha, currentBranch, snapshotOpts),
          ]);
          return isAnc && isContained ? ontoSha : null;
        }),
      );
      const firstMatch = matches.find(Boolean);
      if (firstMatch) {
        validRebaseOnto = firstMatch;
        break;
      }
    }
  }

  // Check if rawSource names a branch ref (e.g. `main`, `origin/main`, `feat/parent`, `refs/heads/develop`)
  let parentRef = null;
  if (
    rawSource !== 'HEAD' &&
    !rawSource.startsWith('-') &&
    !rawSource.startsWith('^') &&
    !rawSource.includes('\0') &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters in git refs
    !/[\s\x00-\x1f\x7f]/.test(rawSource)
  ) {
    let fullRef = '';
    if (snapshot?.ok) {
      fullRef = resolveBranchRefFromSnapshot(snapshot, rawSource)?.fullRef ?? '';
    } else {
      try {
        const { stdout } = await runGit(
          repoRoot,
          ['rev-parse', '--verify', '--symbolic-full-name', rawSource],
          { signal: opts.signal },
        );
        fullRef = stdout.trim();
      } catch (err) {
        if (isAbortError(err, opts.signal)) throw err;
        fullRef = '';
      }
    }
    if (fullRef.startsWith('refs/heads/')) {
      parentRef = fullRef.slice('refs/heads/'.length);
    } else if (fullRef.startsWith('refs/remotes/')) {
      parentRef = fullRef.slice('refs/remotes/'.length);
    }
    if (
      parentRef === currentBranch ||
      (fullRef.startsWith('refs/remotes/') && fullRef.endsWith('/HEAD')) ||
      isSelfRemoteRef(fullRef, currentBranch)
    ) {
      parentRef = null;
    }
  }

  if (parentRef) {
    let parentForkSha = null;
    try {
      const { stdout } = await runGit(
        repoRoot,
        ['merge-base', '--fork-point', parentRef, headSha],
        {
          signal: opts.signal,
        },
      );
      parentForkSha = stdout.trim() || null;
    } catch (err) {
      if (isAbortError(err, opts.signal)) throw err;
      // Fall back to regular merge-base below
    }
    if (!parentForkSha) {
      try {
        const { stdout } = await runGit(repoRoot, ['merge-base', headSha, parentRef], {
          signal: opts.signal,
        });
        parentForkSha = stdout.trim() || null;
      } catch (err) {
        if (isAbortError(err, opts.signal)) throw err;
        parentForkSha = null;
      }
    }

    if (parentForkSha) {
      if (
        validRebaseOnto &&
        validRebaseOnto !== parentForkSha &&
        (await isCommitAncestor(repoRoot, parentForkSha, validRebaseOnto, opts))
      ) {
        const matchedBranch = await findBranchPointingAt(
          repoRoot,
          validRebaseOnto,
          currentBranch,
          snapshotOpts,
        );
        return {
          baseRef: matchedBranch ?? validRebaseOnto,
          baseSha: validRebaseOnto,
          source: 'fork-point',
        };
      }
      return {
        baseRef: parentRef,
        baseSha: parentForkSha,
        source: 'fork-point',
      };
    }
  }

  // `Created from HEAD`, raw commit SHA, tag, or deleted parent branch
  let candidateSha = validRebaseOnto;
  let defaultMb = null;
  if (!candidateSha) {
    const defaultMbPromise = getDefaultMergeBase();
    defaultMbPromise.catch(() => {});
    if (FULL_SHA_RE.test(originSha)) {
      const [isAnc, resolvedDefaultMb] = await Promise.all([
        isCommitAncestor(repoRoot, originSha, headSha, opts),
        defaultMbPromise,
      ]);
      if (!isAnc) return null;
      candidateSha = originSha;
      defaultMb = resolvedDefaultMb;
    } else {
      const [resolvedOrigin, resolvedDefaultMb] = await Promise.all([
        (async () => {
          const resolved = await resolveCommitOrNull(repoRoot, originSha, opts);
          if (!resolved) return null;
          if (!(await isCommitAncestor(repoRoot, resolved, headSha, opts))) return null;
          return resolved;
        })(),
        defaultMbPromise,
      ]);
      if (!resolvedOrigin) return null;
      candidateSha = resolvedOrigin;
      defaultMb = resolvedDefaultMb;
    }
  } else {
    defaultMb = await getDefaultMergeBase();
  }

  if (
    defaultMb?.baseSha &&
    defaultMb.baseSha !== candidateSha &&
    (await isCommitAncestor(repoRoot, candidateSha, defaultMb.baseSha, opts))
  ) {
    // Default branch advanced past creation commit and was merged into HEAD
    return defaultMb;
  }

  let baseRefLabel = null;
  if (defaultMb && defaultMb.baseSha === candidateSha) {
    baseRefLabel = defaultMb.baseRef;
  } else {
    baseRefLabel = await findBranchPointingAt(repoRoot, candidateSha, currentBranch, snapshotOpts);
  }

  return {
    baseRef: baseRefLabel ?? candidateSha,
    baseSha: candidateSha,
    source: 'fork-point',
  };
}

async function resolveAutoBase(
  repoRoot,
  { recordedBaseSha, headSha, currentBranch, getRefSnapshot, signal },
) {
  // 1. Valid recorded base SHA from Swarm provenance (must be ancestor of HEAD when HEAD exists)
  if (recordedBaseSha) {
    if (recordedBaseSha === EMPTY_TREE_SHA) {
      return {
        baseRef: EMPTY_TREE_SHA,
        baseSha: EMPTY_TREE_SHA,
        source: 'recorded',
      };
    }
    const sha = await resolveCommitOrNull(repoRoot, recordedBaseSha, { signal });
    if (sha && (!headSha || (await isCommitAncestor(repoRoot, sha, headSha, { signal })))) {
      return {
        baseRef: recordedBaseSha,
        baseSha: sha,
        source: 'recorded',
      };
    }
  }

  let defaultMbPromise = null;
  const getDefaultMergeBase = () => {
    if (!defaultMbPromise) {
      defaultMbPromise = resolveDefaultMergeBase(repoRoot, currentBranch, headSha, getRefSnapshot, {
        signal,
      });
    }
    return defaultMbPromise;
  };

  if (headSha) {
    // 2. Branch creation / fork-point from branch reflog (updates cleanly on rebase)
    const forkPoint = await resolveBranchForkPoint(
      repoRoot,
      currentBranch,
      headSha,
      getDefaultMergeBase,
      getRefSnapshot,
      { signal },
    );
    if (forkPoint) return forkPoint;

    // 3. merge-base HEAD <default> probing origin/HEAD, main, master
    const defaultMb = await getDefaultMergeBase();
    if (defaultMb) return defaultMb;
  }

  // 4. Unborn or single-branch fallback
  return {
    baseRef: EMPTY_TREE_SHA,
    baseSha: EMPTY_TREE_SHA,
    source: 'empty-tree',
  };
}

/**
 * Detects unique Git repository roots from workspace paths in parallel.
 * Deduplicates by `realpathSync(topLevel)`, skips non-git/missing dirs, and handles unborn `HEAD`.
 *
 * @param {string[]} workspacePaths
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<Array<{ repoRoot: string, name: string, branch: string, headSha: string | null }>>}
 */
export async function detectGitRoots(workspacePaths, opts = {}) {
  if (!Array.isArray(workspacePaths)) return [];

  const resolved = await Promise.all(
    workspacePaths.map(async (wsPath) => {
      if (typeof wsPath !== 'string' || wsPath.length === 0) return null;
      try {
        const res = await runGit(wsPath, ['rev-parse', '--show-toplevel'], {
          signal: opts.signal,
        });
        const topLevel = res.stdout.trim();
        if (!topLevel) return null;
        return tryRealpath(topLevel) ?? path.resolve(topLevel);
      } catch {
        return null;
      }
    }),
  );

  const seen = new Set();
  const uniqueRoots = [];
  for (const repoRoot of resolved) {
    if (!repoRoot || seen.has(repoRoot)) continue;
    seen.add(repoRoot);
    uniqueRoots.push(repoRoot);
  }

  return Promise.all(
    uniqueRoots.map(async (repoRoot) => {
      const [currentBranch, headSha] = await Promise.all([
        getCurrentBranchName(repoRoot, opts),
        resolveCommitOrNull(repoRoot, 'HEAD', opts),
      ]);
      return {
        repoRoot,
        name: path.basename(repoRoot),
        branch: currentBranch || 'HEAD',
        headSha,
      };
    }),
  );
}

/**
 * Resolves the effective base ref using strict priority:
 * 1. valid `overrideBaseRef`
 * 2. valid `recordedBaseSha` (must be an ancestor of `HEAD` when `HEAD` exists)
 * 3. branch creation / fork-point from branch reflog (updates cleanly on rebase)
 * 4. `git merge-base HEAD <default>` probing `origin/HEAD`, `main`, `master`
 * 5. `EMPTY_TREE_SHA` (`source: 'empty-tree'`) on unborn/single-branch repos
 *
 * Rejects refs starting with `-`.
 *
 * @param {string} repoRoot
 * @param {{ overrideBaseRef?: string, recordedBaseSha?: string, includeAvailableRefs?: boolean, headSha?: string | null, branch?: string | null, signal?: AbortSignal }} [opts]
 * @returns {Promise<{
 *   baseRef: string,
 *   baseSha: string | null,
 *   source: 'override' | 'recorded' | 'fork-point' | 'merge-base' | 'empty-tree',
 *   availableRefs: string[],
 *   localRefs: string[],
 *   remoteRefs: string[],
 *   autoBase?: { baseRef: string, baseSha: string | null, source: 'recorded' | 'fork-point' | 'merge-base' | 'empty-tree' }
 * }>}
 */
export async function resolveBaseRef(repoRoot, opts = {}) {
  const { overrideBaseRef, recordedBaseSha, includeAvailableRefs = true, signal } = opts ?? {};

  if (overrideBaseRef !== undefined && overrideBaseRef !== null && overrideBaseRef !== '') {
    assertSafeRef(overrideBaseRef, 'overrideBaseRef');
  }
  if (recordedBaseSha !== undefined && recordedBaseSha !== null && recordedBaseSha !== '') {
    assertSafeRef(recordedBaseSha, 'recordedBaseSha');
  }

  let refSnapshotPromise = includeAvailableRefs ? getBranchRefSnapshot(repoRoot, { signal }) : null;
  if (refSnapshotPromise) {
    refSnapshotPromise.catch(() => {});
  }
  const getRefSnapshot = () => {
    if (!refSnapshotPromise) {
      refSnapshotPromise = getBranchRefSnapshot(repoRoot, { signal });
      refSnapshotPromise.catch(() => {});
    }
    return refSnapshotPromise;
  };
  const refsPromise = includeAvailableRefs
    ? getRefSnapshot().then(({ availableRefs, localRefs, remoteRefs }) => ({
        availableRefs,
        localRefs,
        remoteRefs,
      }))
    : Promise.resolve({ availableRefs: [], localRefs: [], remoteRefs: [] });
  refsPromise.catch(() => {});

  let headShaPromise = null;
  const getHeadSha = () => {
    if (opts.headSha !== undefined) return Promise.resolve(opts.headSha);
    if (!headShaPromise) {
      headShaPromise = resolveCommitOrNull(repoRoot, 'HEAD', { signal });
    }
    return headShaPromise;
  };

  let branchPromise = null;
  const getCurrentBranch = () => {
    if (opts.branch !== undefined) return Promise.resolve(opts.branch);
    if (!branchPromise) {
      branchPromise = getCurrentBranchName(repoRoot, { signal });
    }
    return branchPromise;
  };

  const computeAutoBase = async () => {
    const [headSha, currentBranch] = await Promise.all([getHeadSha(), getCurrentBranch()]);
    return resolveAutoBase(repoRoot, {
      recordedBaseSha,
      headSha,
      currentBranch,
      getRefSnapshot,
      signal,
    });
  };

  // 1. User override
  if (overrideBaseRef) {
    let overrideSha = null;
    if (overrideBaseRef === EMPTY_TREE_SHA) {
      overrideSha = EMPTY_TREE_SHA;
    } else {
      overrideSha = await resolveCommitOrNull(repoRoot, overrideBaseRef, { signal });
    }
    if (overrideSha) {
      const [refs, autoBase] = await Promise.all([
        refsPromise,
        includeAvailableRefs ? computeAutoBase() : Promise.resolve(undefined),
      ]);
      return {
        baseRef: overrideBaseRef,
        baseSha: overrideSha,
        source: 'override',
        ...(autoBase ? { autoBase } : {}),
        ...refs,
      };
    }
  }

  // 2-5. Smart Auto chain (recorded → fork-point → merge-base → empty-tree)
  const [autoResult, refs] = await Promise.all([computeAutoBase(), refsPromise]);
  return {
    ...autoResult,
    autoBase: {
      baseRef: autoResult.baseRef,
      baseSha: autoResult.baseSha,
      source: autoResult.source,
    },
    ...refs,
  };
}

/**
 * Lists commits in strict chronological order (oldest-first via `--reverse`).
 * Returns `[]` cleanly for unborn `HEAD`. Walks all commits reachable from `headRef`
 * when `baseSha` is `null` or `EMPTY_TREE_SHA`, capping `EMPTY_TREE_SHA` history at `500`
 * commits by default unless overridden by `opts.maxCommits`.
 *
 * @param {string} repoRoot
 * @param {string | null} baseSha
 * @param {string} [headRef]
 * @param {{ headSha?: string | null, maxCommits?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<Array<{ sha: string, shortSha: string, subject: string, author: string, committedAt: string, files: string[] }>>}
 */
export async function listCommits(repoRoot, baseSha, headRef = 'HEAD', opts = {}) {
  assertSafeRef(headRef, 'headRef');
  if (baseSha !== null && baseSha !== undefined && baseSha !== '') {
    assertSafeRef(baseSha, 'baseSha');
  }

  const headSha =
    headRef === 'HEAD' && opts.headSha !== undefined
      ? opts.headSha
      : await resolveCommitOrNull(repoRoot, headRef, { signal: opts.signal });
  if (!headSha) return [];

  const revRef = typeof headSha === 'string' && FULL_SHA_RE.test(headSha) ? headSha : headRef;
  const revArgs = !baseSha || baseSha === EMPTY_TREE_SHA ? [revRef] : [`${baseSha}..${revRef}`];
  const effectiveMaxCommits =
    typeof opts.maxCommits === 'number' && Number.isFinite(opts.maxCommits) && opts.maxCommits > 0
      ? Math.floor(opts.maxCommits)
      : baseSha === EMPTY_TREE_SHA
        ? DEFAULT_EMPTY_TREE_MAX_COMMITS
        : null;
  const canCache =
    typeof baseSha === 'string' &&
    FULL_SHA_RE.test(baseSha) &&
    typeof headSha === 'string' &&
    FULL_SHA_RE.test(headSha);
  const cacheKey = canCache
    ? `${repoRoot}\0${baseSha}\0${headSha}\0${effectiveMaxCommits ?? ''}`
    : null;
  if (cacheKey !== null) {
    const cached = lruGet(commitListCache, cacheKey);
    if (cached !== undefined) {
      return cached.map((c) => ({ ...c, files: c.files.slice() }));
    }
  }

  const limitArgs = effectiveMaxCommits !== null ? ['-n', String(effectiveMaxCommits)] : [];

  const { stdout } = await runGit(
    repoRoot,
    [
      '-c',
      'core.quotepath=false',
      'log',
      '--reverse',
      ...limitArgs,
      '--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%aI',
      '--name-only',
      ...revArgs,
    ],
    { signal: opts.signal },
  );

  if (!stdout) {
    if (cacheKey !== null) {
      lruSet(commitListCache, cacheKey, [], MAX_COMMIT_LIST_CACHE);
    }
    return [];
  }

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

  if (cacheKey !== null) {
    lruSet(
      commitListCache,
      cacheKey,
      commits.map((c) => ({ ...c, files: c.files.slice() })),
      MAX_COMMIT_LIST_CACHE,
    );
  }

  return commits;
}

async function batchCheckCommitShas(repoRoot, shas, opts = {}) {
  const signal = opts.signal;
  await acquireGitSlot(signal);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(
        'git',
        ['-C', repoRoot, 'cat-file', '--batch-check=%(objectname) %(objecttype)'],
        {
          env: GIT_ENV,
          stdio: ['pipe', 'pipe', 'pipe'],
          signal,
        },
      );

      let stdout = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill();
          resolve(new Map());
        }
      }, DEFAULT_TIMEOUT_MS);

      const finish = (err, map) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(map);
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.resume();
      child.stdin.on('error', () => {
        // Ignore EPIPE if git exits early
      });
      child.on('error', (err) => {
        if (signal?.aborted || err.name === 'AbortError' || err.code === 'ABORT_ERR') {
          finish(makeAbortError(signal));
          return;
        }
        finish(null, new Map());
      });
      child.on('close', () => {
        if (signal?.aborted) {
          finish(makeAbortError(signal));
          return;
        }
        const resolved = new Map();
        const lines = stdout.split(/\r?\n/);
        for (let i = 0; i < shas.length; i += 1) {
          const line = (lines[i] ?? '').trim();
          const match = /^([0-9a-f]{40}) commit$/i.exec(line);
          if (match) {
            resolved.set(shas[i], match[1]);
          }
        }
        finish(null, resolved);
      });

      const payload = shas.map((sha) => `${sha}^{commit}\n`).join('');
      child.stdin.end(payload, 'utf8');
    });
  } finally {
    releaseGitSlot();
  }
}

/**
 * Deduplicates input SHAs (7-40 hex chars) and expands each resolvable SHA to its
 * canonical 40-char commit SHA in a single batched `git cat-file --batch-check` call
 * backed by a bounded per-repo LRU cache.
 *
 * @param {string} repoRoot
 * @param {string[]} shas
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<Map<string, string>>}
 */
export async function resolveCommitShas(repoRoot, shas, opts = {}) {
  const result = new Map();
  if (!Array.isArray(shas) || shas.length === 0) return result;

  const uncached = [];
  const seen = new Set();
  for (const raw of shas) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!SHORT_OR_FULL_SHA_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    const cacheKey = `${repoRoot}\0${trimmed}`;
    const cached = lruGet(shaCache, cacheKey);
    if (cached !== undefined) {
      result.set(trimmed, cached);
    } else {
      uncached.push(trimmed);
    }
  }

  if (uncached.length > 0) {
    const resolved = await batchCheckCommitShas(repoRoot, uncached, opts);
    for (const [sha, canonical] of resolved) {
      lruSet(shaCache, `${repoRoot}\0${sha}`, canonical, MAX_SHA_CACHE_ENTRIES);
      result.set(sha, canonical);
    }
  }

  return result;
}

function parseCombinedDiffZ(stdout) {
  const rawEntries = [];
  const numstats = new Map();
  if (!stdout) return { rawEntries, numstats };

  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token) continue;
    if (token.startsWith(':')) {
      const spaceParts = token.slice(1).split(' ');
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
        rawEntries.push({ path: newPath, oldPath: firstPath, status, oldSha, newSha });
      } else {
        rawEntries.push({ path: firstPath, status, oldSha, newSha });
      }
      continue;
    }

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
      numstats.set(filePath, { additions, deletions, isBinary });
    }
  }

  return { rawEntries, numstats };
}

async function hashWorkingTreeFileAsync(
  absPath,
  status,
  fallbackSeed = '',
  skipContentHash = false,
) {
  let lstat;
  try {
    lstat = await fs.promises.lstat(absPath, { bigint: true });
  } catch {
    return sha256Prefix(`${status}:missing:${fallbackSeed}`);
  }

  const statKey = `${lstat.mtimeNs}:${lstat.ctimeNs}:${lstat.size}:${lstat.ino}`;
  if (skipContentHash) {
    return sha256Prefix(`${status}:stat:${statKey}`);
  }

  const cacheKey = `${absPath}\0${status}\0${statKey}`;
  const cached = lruGet(fileHashCache, cacheKey);
  if (cached) return cached.contentHash;

  let contentHash;
  if (lstat.isSymbolicLink()) {
    try {
      const link = await fs.promises.readlink(absPath);
      contentHash = sha256Prefix(`${status}:symlink:${link}`);
    } catch {
      contentHash = sha256Prefix(`${status}:symlink-err:${fallbackSeed}`);
    }
  } else if (lstat.isFile()) {
    if (lstat.size <= BigInt(MAX_HASH_FILE_BYTES)) {
      try {
        const buf = await fs.promises.readFile(absPath);
        const h = crypto.createHash('sha256');
        h.update(`${status}:file:`);
        h.update(buf);
        contentHash = h.digest('hex').slice(0, 16);
      } catch {
        contentHash = sha256Prefix(`${status}:read-err:${lstat.size}:${lstat.mtimeNs}`);
      }
    } else {
      contentHash = sha256Prefix(`${status}:large:${lstat.size}:${lstat.mtimeNs}`);
    }
  } else {
    contentHash = sha256Prefix(`${status}:other:${lstat.size}:${lstat.mtimeNs}`);
  }

  lruSet(fileHashCache, cacheKey, { contentHash }, MAX_FILE_HASH_CACHE);
  return contentHash;
}

async function inspectUntrackedFileAsync(repoRoot, relPath, skipContentHash = false) {
  const absPath = path.resolve(repoRoot, relPath);
  let additions = 0;
  let isBinary = false;
  let contentHash;

  let lstat;
  try {
    lstat = await fs.promises.lstat(absPath, { bigint: true });
  } catch {
    return {
      path: relPath,
      status: 'U',
      additions: 0,
      deletions: 0,
      isBinary: false,
      contentHash: sha256Prefix(`U:missing:${relPath}`),
      hasUncommitted: true,
    };
  }

  const statKey = `${lstat.mtimeNs}:${lstat.ctimeNs}:${lstat.size}:${lstat.ino}`;
  if (skipContentHash) {
    return {
      path: relPath,
      status: 'U',
      additions: 0,
      deletions: 0,
      isBinary: false,
      contentHash: sha256Prefix(`U:stat:${statKey}`),
      hasUncommitted: true,
    };
  }

  const cacheKey = `${absPath}\0U\0${statKey}`;
  const cached = lruGet(fileHashCache, cacheKey);
  if (cached) {
    return {
      path: relPath,
      status: 'U',
      additions: cached.additions,
      deletions: 0,
      isBinary: cached.isBinary,
      contentHash: cached.contentHash,
      hasUncommitted: true,
    };
  }

  try {
    if (lstat.isSymbolicLink()) {
      const target = await fs.promises.readlink(absPath);
      additions = 1;
      contentHash = sha256Prefix(`U:symlink:${target}`);
    } else if (lstat.isFile()) {
      if (lstat.size <= BigInt(MAX_HASH_FILE_BYTES)) {
        const buf = await fs.promises.readFile(absPath);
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
        let fh;
        try {
          fh = await fs.promises.open(absPath, 'r');
          const probe = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
          const { bytesRead } = await fh.read(probe, 0, BINARY_PROBE_BYTES, 0);
          isBinary = probe.subarray(0, bytesRead).includes(0);
        } finally {
          if (fh) await fh.close();
        }
        contentHash = sha256Prefix(`U:large:${lstat.size}:${lstat.mtimeNs}`);
      }
    } else {
      contentHash = sha256Prefix(`U:other:${lstat.size}:${lstat.mtimeNs}`);
    }
  } catch {
    contentHash = sha256Prefix(`U:missing:${relPath}`);
  }

  lruSet(fileHashCache, cacheKey, { contentHash, additions, isBinary }, MAX_FILE_HASH_CACHE);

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
 * @param {{ includeUncommitted?: boolean, headSha?: string | null, includeNumstat?: boolean, skipContentHash?: boolean, signal?: AbortSignal }} [opts]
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
  const includeNumstat = opts.includeNumstat !== false;
  const skipContentHash = Boolean(opts.skipContentHash);
  const signal = opts.signal;

  const headSha =
    headRef === 'HEAD' && opts.headSha !== undefined
      ? opts.headSha
      : await resolveCommitOrNull(repoRoot, headRef, { signal });
  const diffBase = !baseSha || baseSha === EMPTY_TREE_SHA ? EMPTY_TREE_SHA : baseSha;

  if (!headSha && !includeUncommitted) {
    return { files: [], totalAdditions: 0, totalDeletions: 0 };
  }

  const diffTargets = !headSha || includeUncommitted ? [diffBase] : [diffBase, headRef];
  const renameArgs = diffBase === EMPTY_TREE_SHA ? [] : ['-M', '-l200'];
  const diffArgs = ['-c', 'core.quotepath=false', 'diff', ...renameArgs, '--raw'];
  if (includeNumstat) diffArgs.push('--numstat');
  diffArgs.push('-z', ...diffTargets);

  const [diffRes, statusRes] = await Promise.all([
    runGit(repoRoot, diffArgs, { signal }),
    includeUncommitted
      ? runGit(
          repoRoot,
          ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'],
          {
            signal,
          },
        )
      : Promise.resolve({ stdout: '' }),
  ]);

  const { rawEntries, numstats } = parseCombinedDiffZ(diffRes.stdout);
  const { dirtyPaths, untrackedPaths } = includeUncommitted
    ? parseStatusPorcelainZ(statusRes.stdout)
    : { dirtyPaths: new Set(), untrackedPaths: [] };

  const seenPaths = new Set();
  const dirtyToHash = [];
  const files = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const entry of rawEntries) {
    seenPaths.add(entry.path);
    const stat = includeNumstat
      ? (numstats.get(entry.path) ?? { additions: 0, deletions: 0, isBinary: false })
      : { additions: 0, deletions: 0, isBinary: false };
    const hasUncommitted =
      includeUncommitted &&
      (!headSha ||
        dirtyPaths.has(entry.path) ||
        (entry.oldPath ? dirtyPaths.has(entry.oldPath) : false));

    const fileObj = {
      path: entry.path,
      status: entry.status,
      additions: stat.additions,
      deletions: stat.deletions,
      isBinary: stat.isBinary,
      contentHash: '',
      hasUncommitted,
    };
    if (entry.oldPath) {
      fileObj.oldPath = entry.oldPath;
    }

    if (entry.status !== 'D' && (hasUncommitted || ZERO_OID_RE.test(entry.newSha))) {
      dirtyToHash.push({ fileObj, entry });
    } else {
      fileObj.contentHash = sha256Prefix(
        `${entry.status}:${entry.oldSha}:${entry.newSha}:${entry.oldPath ?? ''}`,
      );
    }

    totalAdditions += stat.additions;
    totalDeletions += stat.deletions;
    files.push(fileObj);
  }

  if (dirtyToHash.length > 0) {
    await mapWithConcurrency(dirtyToHash, MAX_CONCURRENT_GIT, async ({ fileObj, entry }) => {
      fileObj.contentHash = await hashWorkingTreeFileAsync(
        path.resolve(repoRoot, entry.path),
        entry.status,
        `${entry.oldSha}:${entry.newSha}`,
        skipContentHash,
      );
    });
  }

  if (includeUncommitted && untrackedPaths.length > 0) {
    const newUntracked = [];
    for (const relPath of untrackedPaths) {
      if (!relPath || seenPaths.has(relPath)) continue;
      seenPaths.add(relPath);
      newUntracked.push(relPath);
    }
    const untrackedFiles = await mapWithConcurrency(newUntracked, MAX_CONCURRENT_GIT, (relPath) =>
      inspectUntrackedFileAsync(repoRoot, relPath, skipContentHash),
    );
    for (const untracked of untrackedFiles) {
      totalAdditions += untracked.additions;
      files.push(untracked);
    }
  }

  return { files, totalAdditions, totalDeletions };
}

function detectBinaryPatch(patchText) {
  const headerSlice =
    patchText.length > BINARY_PROBE_BYTES ? patchText.slice(0, BINARY_PROBE_BYTES) : patchText;
  const lines = headerSlice.split(/\r?\n/);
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

export function normalizeNoIndexPatchHeader(patchText, relPath) {
  if (!patchText) return patchText;
  const hunkIdx = patchText.indexOf('\n@@ ');
  const headerPart = hunkIdx === -1 ? patchText : patchText.slice(0, hunkIdx);
  const bodyPart = hunkIdx === -1 ? '' : patchText.slice(hunkIdx);

  const lines = headerPart.split(/\r?\n/);
  const normalized = lines.map((line) => {
    if (line.startsWith('diff --git ')) {
      return `diff --git a/${relPath} b/${relPath}`;
    }
    if (line.startsWith('--- ')) {
      return line === '--- /dev/null' ? line : `--- a/${relPath}`;
    }
    if (line.startsWith('+++ ')) {
      return line === '+++ /dev/null' ? line : `+++ b/${relPath}`;
    }
    const binMatch = /^Binary files (.+) and (.+) differ$/.exec(line);
    if (binMatch) {
      const oldLabel = binMatch[1] === '/dev/null' ? '/dev/null' : `a/${relPath}`;
      const newLabel = binMatch[2] === '/dev/null' ? '/dev/null' : `b/${relPath}`;
      return `Binary files ${oldLabel} and ${newLabel} differ`;
    }
    return line;
  });
  return `${normalized.join('\n')}${bodyPart}`;
}

function buildPatchCacheKey(
  repoRoot,
  baseSha,
  effectiveHeadRef,
  includeUncommitted,
  filePath,
  oldPath,
  maxPatchBytes,
  cacheKey,
) {
  if (typeof cacheKey !== 'string' || cacheKey.length === 0) return null;
  return `${repoRoot}\0${baseSha ?? ''}\0${includeUncommitted ? 'WT' : effectiveHeadRef}\0${filePath}\0${oldPath}\0${maxPatchBytes}\0${cacheKey}`;
}

/**
 * Returns the unified diff patch for a single file, strictly separating `filePath` with `--`.
 * Handles `EMPTY_TREE_SHA`, unborn `HEAD`, untracked files (`git diff --no-index`),
 * optional `opts.cacheKey` LRU caching, and enforces `maxPatchBytes` (default 2 MB).
 *
 * @param {string} repoRoot
 * @param {string | null} baseSha
 * @param {string} headRef
 * @param {string} filePath
 * @param {{ includeUncommitted?: boolean, maxPatchBytes?: number, oldPath?: string, status?: 'A'|'M'|'D'|'R'|'C'|'U', cacheKey?: string | null, signal?: AbortSignal }} [opts]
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
  const signal = opts.signal;
  const oldPath =
    opts.oldPath && typeof opts.oldPath === 'string' && !opts.oldPath.includes('\0')
      ? opts.oldPath
      : '';
  const patchCacheKey = buildPatchCacheKey(
    repoRoot,
    baseSha,
    effectiveHeadRef,
    includeUncommitted,
    filePath,
    oldPath,
    maxPatchBytes,
    opts.cacheKey,
  );
  if (patchCacheKey !== null) {
    const cached = lruGet(patchCache, patchCacheKey);
    if (cached !== undefined) {
      return { ...cached };
    }
  }

  const finalizePatchResult = (patchText, overflowTruncated) => {
    const isBinary = detectBinaryPatch(patchText);
    const truncatedResult = truncateUtf8(patchText, maxPatchBytes);
    const result = {
      path: filePath,
      patch: truncatedResult.text,
      isBinary,
      truncated: overflowTruncated || truncatedResult.truncated,
    };
    if (patchCacheKey !== null) {
      lruSet(patchCache, patchCacheKey, { ...result }, MAX_PATCH_CACHE);
    }
    return result;
  };

  let rawPatch = '';
  let bufferOverflowTruncated = false;

  if (includeUncommitted) {
    let isUntracked = false;
    if (opts.status === 'U') {
      isUntracked = true;
    } else if (TRACKED_STATUS_SET.has(opts.status)) {
      isUntracked = false;
    } else {
      try {
        const { stdout } = await runGit(
          repoRoot,
          [
            '--literal-pathspecs',
            '-c',
            'core.quotepath=false',
            'ls-files',
            '--others',
            '--exclude-standard',
            '--',
            filePath,
          ],
          { signal },
        );
        isUntracked = stdout.trim().length > 0;
      } catch {
        isUntracked = false;
      }
    }

    if (isUntracked) {
      const absPath = path.resolve(repoRoot, filePath);
      try {
        const res = await runGit(
          repoRoot,
          ['-c', 'core.quotepath=false', 'diff', '--no-index', '--', '/dev/null', absPath],
          { maxBuffer, signal },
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
      return finalizePatchResult(rawPatch, bufferOverflowTruncated);
    }
  } else {
    const headSha = await resolveCommitOrNull(repoRoot, effectiveHeadRef, { signal });
    if (!headSha) {
      return { path: filePath, patch: '', isBinary: false, truncated: false };
    }
  }

  const diffBase = !baseSha || baseSha === EMPTY_TREE_SHA ? EMPTY_TREE_SHA : baseSha;
  const renameArgs = !oldPath || diffBase === EMPTY_TREE_SHA ? ['--no-renames'] : ['-M', '-l200'];
  const pathspecs = oldPath ? [oldPath, filePath] : [filePath];
  const args = [
    '--literal-pathspecs',
    '-c',
    'core.quotepath=false',
    'diff',
    ...renameArgs,
    diffBase,
    ...(includeUncommitted ? [] : [effectiveHeadRef]),
    '--',
    ...pathspecs,
  ];

  try {
    const res = await runGit(repoRoot, args, { maxBuffer, signal });
    rawPatch = res.stdout;
  } catch (err) {
    if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      rawPatch = err.stdout || '';
      bufferOverflowTruncated = true;
    } else {
      throw err;
    }
  }

  return finalizePatchResult(rawPatch, bufferOverflowTruncated);
}

async function formatUntrackedPatch(repoRoot, filePath, maxPatchBytes) {
  const absPath = path.resolve(repoRoot, filePath);
  let lstat;
  try {
    lstat = await fs.promises.lstat(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { path: filePath, patch: '', isBinary: false, truncated: false, skipCache: true };
    }
    return null;
  }
  if (!lstat.isFile()) {
    return null;
  }

  const readCap = Math.max(BINARY_PROBE_BYTES, maxPatchBytes + 1);
  let buf;
  let readTruncated = false;
  let fh;
  try {
    fh = await fs.promises.open(absPath, 'r');
    const toRead = Math.min(lstat.size, readCap);
    buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset < toRead) buf = buf.subarray(0, offset);
    readTruncated = lstat.size > toRead;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { path: filePath, patch: '', isBinary: false, truncated: false, skipCache: true };
    }
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }

  const probe = buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES));
  if (probe.includes(0)) {
    const rawPatch = `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nBinary files /dev/null and b/${filePath} differ\n`;
    const truncatedResult = truncateUtf8(rawPatch, maxPatchBytes);
    return {
      path: filePath,
      patch: truncatedResult.text,
      isBinary: true,
      truncated: truncatedResult.truncated,
    };
  }

  if (buf.length === 0) {
    const rawPatch = `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nindex 0000000..e69de29\n--- /dev/null\n+++ b/${filePath}\n`;
    const truncatedResult = truncateUtf8(rawPatch, maxPatchBytes);
    return {
      path: filePath,
      patch: truncatedResult.text,
      isBinary: false,
      truncated: truncatedResult.truncated,
    };
  }

  const text = buf.toString('utf8');
  const endsWithNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (endsWithNewline) lines.pop();

  let rawPatch = `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n`;
  for (const line of lines) {
    rawPatch += `+${line}\n`;
  }
  if (!endsWithNewline && !readTruncated) {
    rawPatch += '\\ No newline at end of file\n';
  }

  const truncatedResult = truncateUtf8(rawPatch, maxPatchBytes);
  return {
    path: filePath,
    patch: truncatedResult.text,
    isBinary: false,
    truncated: readTruncated || truncatedResult.truncated,
  };
}

async function runGitDiffBatch(
  repoRoot,
  args,
  { itemByHeader, maxPatchBytes, signal, allowExitCode1 = false, transformPatch = null },
) {
  const matched = new Map();
  if (itemByHeader.size === 0) return matched;

  const MAX_STDERR_BYTES = 8192;

  await acquireGitSlot(signal);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('git', [...GIT_NO_COLOR_ARGS, ...args], {
        cwd: repoRoot,
        env: GIT_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal,
      });

      let settled = false;
      let remainder = '';
      let currentItems = null;
      const sectionsByKey = new Map();
      const stderrChunks = [];
      let stderrBytes = 0;

      const timer = setTimeout(() => {
        if (!settled) {
          child.kill();
          finish(new Error(`git diff batch timed out after ${DEFAULT_TIMEOUT_MS}ms`));
        }
      }, DEFAULT_TIMEOUT_MS);

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const appendLine = (line) => {
        if (!currentItems) return;
        const lineBuf = Buffer.from(line, 'utf8');
        for (const item of currentItems) {
          let sec = sectionsByKey.get(item.key);
          if (!sec) {
            sec = { item, chunks: [], bytes: 0, truncated: false };
            sectionsByKey.set(item.key, sec);
          }
          if (sec.truncated) continue;
          sec.chunks.push(lineBuf);
          sec.bytes += lineBuf.length;
          if (sec.bytes > maxPatchBytes) {
            sec.truncated = true;
          }
        }
      };

      const processLine = (line) => {
        if (line.startsWith('diff --git ')) {
          const headerKey = line.endsWith('\n') ? line.slice(0, -1) : line;
          const itemsForHeader = itemByHeader.get(headerKey);
          if (itemsForHeader) {
            currentItems = itemsForHeader;
            appendLine(line);
          } else {
            currentItems = null;
          }
          return;
        }
        appendLine(line);
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        const text = remainder + chunk;
        let start = 0;
        let nlIdx = text.indexOf('\n', start);
        while (nlIdx !== -1) {
          processLine(text.slice(start, nlIdx + 1));
          start = nlIdx + 1;
          nlIdx = text.indexOf('\n', start);
        }
        remainder = text.slice(start);
      });
      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      });
      child.on('error', (err) => {
        if (signal?.aborted || err.name === 'AbortError' || err.code === 'ABORT_ERR') {
          finish(makeAbortError(signal));
          return;
        }
        finish(err);
      });
      child.on('close', (code, killSignal) => {
        if (signal?.aborted) {
          finish(makeAbortError(signal));
          return;
        }
        if ((code !== 0 && !(allowExitCode1 && code === 1)) || killSignal) {
          const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
          const err = new Error(
            stderr ||
              `git diff batch failed (${killSignal ? `signal ${killSignal}` : `exit code ${code}`})`,
          );
          err.code = code ?? killSignal;
          err.stderr = stderr;
          finish(err);
          return;
        }
        if (remainder.length > 0) {
          processLine(remainder);
          remainder = '';
        }
        for (const sec of sectionsByKey.values()) {
          const rawPatch0 = Buffer.concat(sec.chunks).toString('utf8');
          const rawPatch = transformPatch ? transformPatch(rawPatch0, sec.item) : rawPatch0;
          const isBinary = detectBinaryPatch(rawPatch);
          const truncatedResult = truncateUtf8(rawPatch, maxPatchBytes);
          matched.set(sec.item.key, {
            path: sec.item.filePath,
            patch: truncatedResult.text,
            isBinary,
            truncated: sec.truncated || truncatedResult.truncated,
          });
        }
        finish(null);
      });
    });
  } finally {
    releaseGitSlot();
  }

  return matched;
}

/**
 * Loads unified diff patches for multiple files in batched streaming `git diff` calls,
 * serving `patchCache` hits first, formatting untracked regular text files directly,
 * and falling back to `getFilePatch` for unmatched or special files.
 *
 * @param {string} repoRoot
 * @param {string | null} baseSha
 * @param {string} headRef
 * @param {Array<{ key: string, filePath: string, oldPath?: string | null, status?: string | null, cacheKey?: string | null }>} items
 * @param {{ includeUncommitted?: boolean, maxPatchBytes?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<Record<string, { path: string, patch: string, isBinary: boolean, truncated: boolean }>>}
 */
export async function getFilePatchesBatch(repoRoot, baseSha, headRef, items, opts = {}) {
  const signal = opts.signal;
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  if (!Array.isArray(items) || items.length === 0) {
    return {};
  }

  const effectiveHeadRef = headRef || 'HEAD';
  assertSafeRef(effectiveHeadRef, 'headRef');
  if (baseSha !== null && baseSha !== undefined && baseSha !== '') {
    assertSafeRef(baseSha, 'baseSha');
  }

  const includeUncommitted = Boolean(opts.includeUncommitted);
  const maxPatchBytes = opts.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
  const diffBase = !baseSha || baseSha === EMPTY_TREE_SHA ? EMPTY_TREE_SHA : baseSha;

  const results = {};
  const untrackedItems = [];
  const plainTrackedItems = [];
  const renameTrackedItems = [];

  for (const raw of items) {
    if (
      !raw ||
      typeof raw.filePath !== 'string' ||
      raw.filePath.length === 0 ||
      raw.filePath.includes('\0')
    ) {
      throw new Error('Invalid filePath');
    }
    const oldPath =
      raw.oldPath && typeof raw.oldPath === 'string' && !raw.oldPath.includes('\0')
        ? raw.oldPath
        : '';
    const cacheKey = buildPatchCacheKey(
      repoRoot,
      baseSha,
      effectiveHeadRef,
      includeUncommitted,
      raw.filePath,
      oldPath,
      maxPatchBytes,
      raw.cacheKey,
    );
    if (cacheKey !== null) {
      const cached = lruGet(patchCache, cacheKey);
      if (cached !== undefined) {
        results[raw.key] = { ...cached };
        continue;
      }
    }

    const item = {
      key: raw.key,
      filePath: raw.filePath,
      oldPath,
      status: raw.status ?? null,
      cacheKey: raw.cacheKey ?? null,
      patchCacheKey: cacheKey,
    };

    if (includeUncommitted && item.status === 'U') {
      untrackedItems.push(item);
    } else if (oldPath && diffBase !== EMPTY_TREE_SHA) {
      renameTrackedItems.push(item);
    } else {
      plainTrackedItems.push(item);
    }
  }

  const storeResult = (item, result) => {
    results[item.key] = result;
    if (item.patchCacheKey !== null) {
      lruSet(patchCache, item.patchCacheKey, { ...result }, MAX_PATCH_CACHE);
    }
  };

  const fallbackItems = [];

  // 1. Format untracked regular files directly
  if (untrackedItems.length > 0) {
    const formatted = await mapWithConcurrency(untrackedItems, MAX_CONCURRENT_GIT, async (item) => {
      if (signal?.aborted) throw makeAbortError(signal);
      return formatUntrackedPatch(repoRoot, item.filePath, maxPatchBytes);
    });
    for (let i = 0; i < untrackedItems.length; i += 1) {
      if (formatted[i] !== null) {
        const res = formatted[i];
        if (res.skipCache) {
          const { skipCache: _skipCache, ...clean } = res;
          results[untrackedItems[i].key] = clean;
        } else {
          storeResult(untrackedItems[i], res);
        }
      } else {
        fallbackItems.push(untrackedItems[i]);
      }
    }
  }

  // 2. Check HEAD existence once if !includeUncommitted and there are tracked items
  const hasTracked = plainTrackedItems.length > 0 || renameTrackedItems.length > 0;
  if (hasTracked && !includeUncommitted) {
    const headSha = await resolveCommitOrNull(repoRoot, effectiveHeadRef, { signal });
    if (!headSha) {
      for (const item of [...plainTrackedItems, ...renameTrackedItems]) {
        results[item.key] = { path: item.filePath, patch: '', isBinary: false, truncated: false };
      }
      plainTrackedItems.length = 0;
      renameTrackedItems.length = 0;
    }
  }

  const registerHeader = (map, header, item) => {
    let list = map.get(header);
    if (!list) {
      list = [];
      map.set(header, list);
    }
    list.push(item);
  };

  const runTrackedGroup = async (groupItems, renameArgs) => {
    if (groupItems.length === 0) return;
    const pathspecSet = new Set();
    const itemByHeader = new Map();
    for (const item of groupItems) {
      pathspecSet.add(item.filePath);
      registerHeader(itemByHeader, `diff --git a/${item.filePath} b/${item.filePath}`, item);
      if (item.oldPath) {
        pathspecSet.add(item.oldPath);
        registerHeader(itemByHeader, `diff --git a/${item.oldPath} b/${item.filePath}`, item);
      }
    }
    const baseArgs = includeUncommitted ? [diffBase] : [diffBase, effectiveHeadRef];
    const args = [
      '--literal-pathspecs',
      '-c',
      'core.quotepath=false',
      'diff',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      ...renameArgs,
      ...baseArgs,
      '--',
      ...pathspecSet,
    ];
    const matched = await runGitDiffBatch(repoRoot, args, {
      itemByHeader,
      maxPatchBytes,
      signal,
    });
    for (const item of groupItems) {
      const hit = matched.get(item.key);
      if (hit) {
        storeResult(item, hit);
      } else {
        fallbackItems.push(item);
      }
    }
  };

  await Promise.all([
    runTrackedGroup(plainTrackedItems, ['--no-renames']),
    runTrackedGroup(renameTrackedItems, ['-M', '-l200']),
  ]);

  // 3. Fallback to getFilePatch for any unmatched or special files
  if (fallbackItems.length > 0) {
    await mapWithConcurrency(fallbackItems, MAX_CONCURRENT_GIT, async (item) => {
      const patch = await getFilePatch(repoRoot, baseSha, effectiveHeadRef, item.filePath, {
        includeUncommitted,
        maxPatchBytes,
        oldPath: item.oldPath || undefined,
        status: item.status || undefined,
        cacheKey: item.cacheKey,
        signal,
      });
      results[item.key] = patch;
    });
  }

  return results;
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
 * @param {{ signal?: AbortSignal }} [opts]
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
export async function getWorktreeChanges(worktreePath, baseSha, workerName, opts = {}) {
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
    // Confirm the worktree is still valid and resolve HEAD concurrently before querying commits/diffs
    const [, headSha] = await Promise.all([
      runGit(realWtPath, ['rev-parse', '--show-toplevel'], { signal: opts.signal }),
      resolveCommitOrNull(realWtPath, 'HEAD', { signal: opts.signal }),
    ]);
    const [rawCommits, summary] = await Promise.all([
      listCommits(realWtPath, baseSha, 'HEAD', { headSha, signal: opts.signal }),
      getBranchDiffSummary(realWtPath, baseSha, 'HEAD', {
        includeUncommitted: true,
        headSha,
        signal: opts.signal,
      }),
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

export async function runGitBuffer(cwd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BLOB_BYTES;
  const signal = opts.signal;
  const MAX_STDERR_BYTES = 64 * 1024;

  await acquireGitSlot(signal);
  try {
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    return await new Promise((resolve, reject) => {
      let settled = false;
      let totalBytes = 0;
      let stderrBytes = 0;
      let timer = null;
      let onAbort = null;
      const chunks = [];
      const stderrChunks = [];

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const child = spawn('git', args, {
        cwd,
        env: GIT_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      child.on('error', (err) => {
        if (signal?.aborted) {
          fail(makeAbortError(signal));
          return;
        }
        fail(err);
      });
      child.stdout.on('error', () => {});

      onAbort = signal
        ? () => {
            child.kill('SIGKILL');
            fail(makeAbortError(signal));
          }
        : null;

      if (signal) {
        if (signal.aborted) {
          child.kill('SIGKILL');
          fail(makeAbortError(signal));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        child.kill('SIGKILL');
        const err = new Error(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`);
        err.code = 'ETIMEDOUT';
        err.args = args;
        fail(err);
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          child.stdout.destroy();
          child.kill('SIGKILL');
          const err = new Error(`git blob exceeded maxBytes (${maxBytes})`);
          err.code = 'BLOB_TOO_LARGE';
          err.args = args;
          fail(err);
          return;
        }
        chunks.push(chunk);
      });

      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      });

      child.on('close', (code, exitSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (code !== 0) {
          const stderrStr = Buffer.concat(stderrChunks).toString('utf8');
          const detail = stderrStr.trim() || 'git command failed';
          const wrapped = new Error(
            `git ${args[0] ?? ''} failed (code ${code ?? 'UNKNOWN'}): ${detail}`,
          );
          wrapped.code = code ?? null;
          wrapped.signal = exitSignal ?? null;
          wrapped.stderr = stderrStr;
          wrapped.args = args;
          reject(wrapped);
          return;
        }
        resolve(Buffer.concat(chunks, totalBytes));
      });
    });
  } finally {
    releaseGitSlot();
  }
}

async function readCommittedBlob(repoRoot, rev, relPath, maxBytes, signal) {
  if (!rev || rev === EMPTY_TREE_SHA) {
    return { status: 'missing' };
  }
  assertSafeRef(rev, 'rev');

  if (relPath.endsWith('/') || relPath.endsWith('\\')) {
    return { status: 'non_regular' };
  }

  const resolvedRev = FULL_SHA_RE.test(rev)
    ? rev
    : await resolveCommitOrNull(repoRoot, rev, { signal });
  if (!resolvedRev) {
    return { status: 'missing' };
  }

  let stdout;
  try {
    ({ stdout } = await runGit(
      repoRoot,
      ['--literal-pathspecs', 'ls-tree', '-l', '-z', resolvedRev, '--', relPath],
      { signal },
    ));
  } catch (err) {
    if (
      err?.code === 128 &&
      /not a valid object name|not a tree object/i.test(err.stderr || err.message)
    ) {
      return { status: 'missing' };
    }
    throw err;
  }
  if (!stdout) {
    return { status: 'missing' };
  }

  const entries = stdout.split('\0').filter(Boolean);
  if (entries.length === 0) {
    return { status: 'missing' };
  }
  if (entries.length !== 1) {
    return { status: 'non_regular' };
  }
  const firstEntry = entries[0];
  const tabIdx = firstEntry.indexOf('\t');
  if (tabIdx === -1) {
    return { status: 'non_regular' };
  }
  const entryPath = firstEntry.slice(tabIdx + 1);
  const expectedPath = path.posix.normalize(relPath.replaceAll('\\', '/')).replace(/^\.\//, '');
  if (entryPath !== expectedPath) {
    return { status: 'non_regular' };
  }
  const meta = firstEntry.slice(0, tabIdx);
  const match = /^(\d{6}) (\S+) ([0-9a-fA-F]{40})[ ]+(\S+)$/.exec(meta);
  if (!match) {
    return { status: 'non_regular' };
  }
  const [, mode, type, blobSha, sizeStr] = match;
  if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
    return { status: 'non_regular' };
  }
  if (!FULL_SHA_RE.test(blobSha)) {
    return { status: 'non_regular' };
  }
  const size = Number(sizeStr);
  if (!Number.isFinite(size) || size < 0) {
    return { status: 'non_regular' };
  }
  if (size > maxBytes) {
    return { status: 'too_large', byteLength: size, maxBytes };
  }

  try {
    const buffer = await runGitBuffer(repoRoot, ['cat-file', 'blob', blobSha], {
      maxBytes,
      signal,
    });
    return { status: 'ok', buffer, byteLength: buffer.length };
  } catch (err) {
    if (err?.code === 'BLOB_TOO_LARGE') {
      return { status: 'too_large', byteLength: maxBytes + 1, maxBytes };
    }
    throw err;
  }
}

async function readWorkingTreeBlob(repoRoot, relPath, maxBytes) {
  const absPath = path.resolve(repoRoot, relPath);
  let lstat;
  try {
    lstat = await fs.promises.lstat(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { status: 'missing' };
    }
    throw err;
  }

  if (!lstat.isFile()) {
    return { status: 'non_regular' };
  }
  if (lstat.size > maxBytes) {
    return { status: 'too_large', byteLength: lstat.size, maxBytes };
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fh;
  try {
    fh = await fs.promises.open(absPath, openFlags);
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { status: 'non_regular' };
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { status: 'missing' };
    }
    throw err;
  }

  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      return { status: 'non_regular' };
    }
    if (st.size > maxBytes) {
      return { status: 'too_large', byteLength: st.size, maxBytes };
    }

    const cap = maxBytes + 1;
    const target = Buffer.allocUnsafe(Math.min(cap, Math.max(st.size + 1, 1)));
    let totalRead = 0;
    const chunks = [];
    let buf = target;

    while (totalRead < cap) {
      const remaining = cap - totalRead;
      if (buf.length < remaining && totalRead >= buf.length) {
        buf = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      }
      const space = Math.min(buf.length, remaining);
      const { bytesRead } = await fh.read(buf, 0, space, null);
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      totalRead += bytesRead;
    }

    if (totalRead > maxBytes) {
      return { status: 'too_large', byteLength: totalRead, maxBytes };
    }
    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
    return { status: 'ok', buffer, byteLength: buffer.length };
  } finally {
    await fh.close();
  }
}

/**
 * Probes metadata and up to `probeBytes` (default 8 KiB) of a working-tree file
 * without reading the full file body.
 *
 * @param {string} repoRoot
 * @param {string} relPath
 * @param {{
 *   maxBytes?: number,
 *   probeBytes?: number,
 *   signal?: AbortSignal,
 * }} [opts]
 * @returns {Promise<
 *   | { status: 'ok', probeBuffer: Buffer, byteLength: number }
 *   | { status: 'missing' }
 *   | { status: 'too_large', byteLength: number, maxBytes: number }
 *   | { status: 'non_regular' }
 * >}
 */
export async function probeWorkingTreeFile(repoRoot, relPath, opts = {}) {
  const { maxBytes = MAX_IMAGE_BLOB_BYTES, probeBytes = BINARY_PROBE_BYTES, signal } = opts ?? {};

  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  if (!relPath || typeof relPath !== 'string') {
    return { status: 'missing' };
  }

  const absPath = path.resolve(repoRoot, relPath);
  let lstat;
  try {
    lstat = await fs.promises.lstat(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { status: 'missing' };
    }
    throw err;
  }

  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  if (!lstat.isFile()) {
    return { status: 'non_regular' };
  }
  if (lstat.size > maxBytes) {
    return { status: 'too_large', byteLength: lstat.size, maxBytes };
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fh;
  try {
    fh = await fs.promises.open(absPath, openFlags);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EISDIR') {
      return { status: 'non_regular' };
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { status: 'missing' };
    }
    throw err;
  }

  try {
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    const st = await fh.stat();
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    if (!st.isFile()) {
      return { status: 'non_regular' };
    }
    if (st.size > maxBytes) {
      return { status: 'too_large', byteLength: st.size, maxBytes };
    }

    const readLen = Math.min(st.size, Math.max(0, Math.floor(probeBytes)));
    if (readLen === 0) {
      return { status: 'ok', probeBuffer: Buffer.alloc(0), byteLength: st.size };
    }

    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    const probeBuffer = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
    return { status: 'ok', probeBuffer, byteLength: st.size };
  } finally {
    await fh.close();
  }
}

/**
 * Reads the raw binary contents of either the `'old'` (at `baseSha`) or `'new'`
 * (at `headRef` or working tree when `includeUncommitted: true`) side of a file.
 *
 * @param {string} repoRoot
 * @param {string | null} baseSha
 * @param {string} headRef
 * @param {string} filePath
 * @param {{
 *   side: 'old' | 'new',
 *   oldPath?: string | null,
 *   status?: string,
 *   includeUncommitted?: boolean,
 *   maxBytes?: number,
 *   signal?: AbortSignal,
 * }} [opts]
 * @returns {Promise<
 *   | { status: 'ok', buffer: Buffer, byteLength: number }
 *   | { status: 'missing' }
 *   | { status: 'too_large', byteLength: number, maxBytes: number }
 *   | { status: 'non_regular' }
 * >}
 */
export async function readFileBlob(repoRoot, baseSha, headRef, filePath, opts = {}) {
  const {
    side,
    oldPath = null,
    status,
    includeUncommitted = false,
    maxBytes = MAX_IMAGE_BLOB_BYTES,
    signal,
  } = opts ?? {};

  if (side === 'old') {
    if (status === 'A' || status === 'U') {
      return { status: 'missing' };
    }
    const targetPath = oldPath || filePath;
    if (!targetPath) {
      return { status: 'missing' };
    }
    return readCommittedBlob(repoRoot, baseSha, targetPath, maxBytes, signal);
  }

  if (side === 'new') {
    if (status === 'D') {
      return { status: 'missing' };
    }
    if (!filePath) {
      return { status: 'missing' };
    }
    if (includeUncommitted) {
      return readWorkingTreeBlob(repoRoot, filePath, maxBytes);
    }
    return readCommittedBlob(repoRoot, headRef || 'HEAD', filePath, maxBytes, signal);
  }

  throw new Error(`Invalid blob side: ${String(side)}`);
}

function normalizeGitRelPath(relPath) {
  return path.posix.normalize(relPath.replaceAll('\\', '/')).replace(/^\.\//, '');
}

async function batchLsTreeCommitted(repoRoot, commitSha, relPaths, { signal } = {}) {
  const result = new Map();
  if (!commitSha || commitSha === EMPTY_TREE_SHA || relPaths.length === 0) {
    for (const relPath of relPaths) result.set(relPath, { status: 'missing' });
    return result;
  }
  assertSafeRef(commitSha, 'commitSha');

  const queryPaths = [];
  const expectedByRelPath = new Map();
  const seenQueryPaths = new Set();

  for (const relPath of relPaths) {
    if (relPath.endsWith('/') || relPath.endsWith('\\')) {
      result.set(relPath, { status: 'non_regular' });
      continue;
    }
    const expected = normalizeGitRelPath(relPath);
    expectedByRelPath.set(relPath, expected);
    if (!seenQueryPaths.has(relPath)) {
      seenQueryPaths.add(relPath);
      queryPaths.push(relPath);
    }
  }

  const entriesByPath = new Map();
  const dirPrefixes = new Set();

  for (let i = 0; i < queryPaths.length; i += SNAPSHOT_PATHSPEC_CHUNK) {
    if (signal?.aborted) throw makeAbortError(signal);
    const chunk = queryPaths.slice(i, i + SNAPSHOT_PATHSPEC_CHUNK);
    let stdout;
    try {
      ({ stdout } = await runGit(
        repoRoot,
        ['--literal-pathspecs', 'ls-tree', '-r', '-l', '-z', commitSha, '--', ...chunk],
        { signal },
      ));
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      if (
        err?.code === 128 &&
        /not a valid object name|not a tree object/i.test(err.stderr || err.message)
      ) {
        for (const relPath of relPaths) {
          if (!result.has(relPath)) result.set(relPath, { status: 'missing' });
        }
        return result;
      }
      throw err;
    }
    if (!stdout) continue;
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx);
      const entryPath = record.slice(tabIdx + 1);
      let slashIdx = entryPath.indexOf('/');
      while (slashIdx !== -1) {
        dirPrefixes.add(entryPath.slice(0, slashIdx));
        slashIdx = entryPath.indexOf('/', slashIdx + 1);
      }
      const match = LS_TREE_LONG_RE.exec(meta);
      if (!match) {
        entriesByPath.set(entryPath, { status: 'non_regular' });
        continue;
      }
      const [, mode, type, blobSha, sizeStr] = match;
      if (type !== 'blob') {
        entriesByPath.set(entryPath, { status: 'non_regular' });
        continue;
      }
      if (mode === '120000') {
        entriesByPath.set(entryPath, {
          status: 'symlink',
          blobSha: blobSha.toLowerCase(),
          mode,
        });
        continue;
      }
      if (mode !== '100644' && mode !== '100755') {
        entriesByPath.set(entryPath, { status: 'non_regular' });
        continue;
      }
      const size = Number(sizeStr);
      if (!Number.isFinite(size) || size < 0) {
        entriesByPath.set(entryPath, { status: 'non_regular' });
        continue;
      }
      entriesByPath.set(entryPath, {
        status: 'blob',
        blobSha: blobSha.toLowerCase(),
        size,
        mode,
      });
    }
  }

  for (const [relPath, expected] of expectedByRelPath) {
    const entry = entriesByPath.get(expected);
    if (entry) {
      result.set(relPath, entry);
    } else if (dirPrefixes.has(expected)) {
      result.set(relPath, { status: 'non_regular' });
    } else {
      result.set(relPath, { status: 'missing' });
    }
  }

  return result;
}

async function batchCatFileBlobs(
  repoRoot,
  blobShas,
  { maxBytes = MAX_TURN_BLOB_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {},
) {
  const results = new Map();
  const uniqueShas = [...new Set(blobShas.map((s) => s.toLowerCase()))].filter((s) =>
    FULL_SHA_RE.test(s),
  );
  if (uniqueShas.length === 0) return results;

  const MAX_STDERR_BYTES = 8192;

  await acquireGitSlot(signal);
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let onAbort = null;
      const stderrChunks = [];
      let stderrBytes = 0;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
          onAbort = null;
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const child = spawn('git', ['cat-file', '--batch'], {
        cwd: repoRoot,
        env: GIT_ENV,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      child.on('error', (err) => {
        if (signal?.aborted) {
          fail(makeAbortError(signal));
          return;
        }
        fail(err);
      });
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => {});

      onAbort = signal
        ? () => {
            child.kill('SIGKILL');
            fail(makeAbortError(signal));
          }
        : null;

      if (signal) {
        if (signal.aborted) {
          child.kill('SIGKILL');
          fail(makeAbortError(signal));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        child.kill('SIGKILL');
        const err = new Error(`git cat-file --batch timed out after ${timeoutMs}ms`);
        err.code = 'ETIMEDOUT';
        fail(err);
      }, timeoutMs);

      // Binary state machine for `git cat-file --batch`
      // State: 'header' | 'body' | 'trailing_nl'
      let state = 'header';
      let headerBuf = Buffer.alloc(0);
      let currentOid = '';
      let currentType = '';
      let currentSize = 0;
      let currentRemaining = 0;
      let currentSkip = false;
      let currentBody = null;
      let currentOffset = 0;

      const processChunk = (chunk) => {
        let pos = 0;
        while (pos < chunk.length) {
          if (state === 'header') {
            const nlIdx = chunk.indexOf(0x0a, pos);
            if (nlIdx === -1) {
              const part = chunk.subarray(pos);
              headerBuf =
                headerBuf.length === 0 ? Buffer.from(part) : Buffer.concat([headerBuf, part]);
              pos = chunk.length;
            } else {
              const part = chunk.subarray(pos, nlIdx);
              const lineBuf = headerBuf.length === 0 ? part : Buffer.concat([headerBuf, part]);
              headerBuf = Buffer.alloc(0);
              pos = nlIdx + 1;

              const line = lineBuf.toString('utf8');
              if (line.endsWith(' missing')) {
                const missingSha = line.slice(0, -' missing'.length).trim().toLowerCase();
                results.set(missingSha, { status: 'missing' });
                continue;
              }
              const match = CAT_FILE_HEADER_RE.exec(line);
              if (!match) {
                child.kill('SIGKILL');
                fail(new Error(`Unexpected git cat-file --batch header: ${line}`));
                return;
              }
              currentOid = match[1].toLowerCase();
              currentType = match[2];
              currentSize = Number(match[3]);
              currentRemaining = currentSize;
              currentOffset = 0;
              if (currentType !== 'blob' || currentSize > maxBytes) {
                currentSkip = true;
                currentBody = null;
              } else {
                currentSkip = false;
                currentBody = Buffer.allocUnsafe(currentSize);
              }
              state = currentSize > 0 ? 'body' : 'trailing_nl';
            }
          } else if (state === 'body') {
            const take = Math.min(currentRemaining, chunk.length - pos);
            if (!currentSkip && currentBody) {
              chunk.copy(currentBody, currentOffset, pos, pos + take);
              currentOffset += take;
            }
            pos += take;
            currentRemaining -= take;
            if (currentRemaining === 0) {
              state = 'trailing_nl';
            }
          } else if (state === 'trailing_nl') {
            // Consume the single '\n' delimiter after object content
            pos += 1;
            if (currentType !== 'blob') {
              results.set(currentOid, { status: 'non_regular' });
            } else if (currentSkip) {
              results.set(currentOid, { status: 'too_large', byteLength: currentSize, maxBytes });
            } else {
              results.set(currentOid, {
                status: 'ok',
                buffer: currentBody,
                byteLength: currentSize,
              });
            }
            currentBody = null;
            state = 'header';
          }
        }
      };

      child.stdout.on('data', (chunk) => {
        if (settled) return;
        processChunk(chunk);
      });

      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      });

      child.on('close', (code, exitSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (code !== 0 || exitSignal) {
          const stderrStr = Buffer.concat(stderrChunks).toString('utf8');
          const detail = stderrStr.trim() || 'git cat-file --batch failed';
          const wrapped = new Error(
            `git cat-file --batch failed (code ${code ?? exitSignal ?? 'UNKNOWN'}): ${detail}`,
          );
          wrapped.code = code ?? exitSignal ?? null;
          wrapped.stderr = stderrStr;
          reject(wrapped);
          return;
        }
        resolve();
      });

      child.stdin.end(`${uniqueShas.join('\n')}\n`);
    });
  } finally {
    releaseGitSlot();
  }

  return results;
}

function parseBatchCommitNumstatZ(stdout) {
  const stats = new Map();
  if (!stdout) return stats;
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const firstTab = record.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;
    const addStr = record.slice(0, firstTab);
    const delStr = record.slice(firstTab + 1, secondTab);
    const relPath = record.slice(secondTab + 1);
    if (!relPath) continue;
    if (addStr === '-' || delStr === '-') {
      stats.set(relPath, { additions: 0, deletions: 0, isBinary: true });
    } else {
      const additions = Number.parseInt(addStr, 10);
      const deletions = Number.parseInt(delStr, 10);
      stats.set(relPath, {
        additions: Number.isFinite(additions) ? additions : 0,
        deletions: Number.isFinite(deletions) ? deletions : 0,
        isBinary: false,
      });
    }
  }
  return stats;
}

function parseBatchNoIndexNumstatZ(stdout) {
  const stats = new Map();
  if (!stdout) return stats;
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token) continue;
    const firstTab = token.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = token.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;
    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    let pathToken = rest;
    if (rest.length === 0) {
      const oldPath = tokens[i++] ?? '';
      const newPath = tokens[i++] ?? '';
      pathToken = newPath && newPath !== '/dev/null' ? newPath : oldPath;
    }
    const idxMatch = /^(?:old|new)\/(\d+)$/.exec(pathToken);
    if (!idxMatch) continue;
    const idx = Number.parseInt(idxMatch[1], 10);
    if (!Number.isFinite(idx)) continue;
    if (addStr === '-' || delStr === '-') {
      stats.set(idx, { additions: 0, deletions: 0, isBinary: true });
    } else {
      const additions = Number.parseInt(addStr, 10);
      const deletions = Number.parseInt(delStr, 10);
      stats.set(idx, {
        additions: Number.isFinite(additions) ? additions : 0,
        deletions: Number.isFinite(deletions) ? deletions : 0,
        isBinary: false,
      });
    }
  }
  return stats;
}

function snapshotSideCacheId(state, filePath) {
  if (!state) return 'LIVE';
  const overlays = state.overlays;
  if (overlays && Object.hasOwn(overlays, filePath)) {
    return `overlay:${overlayIdentity(overlays[filePath])}`;
  }
  return `git:${state.headSha ?? EMPTY_TREE_SHA}`;
}

function wtResultToSide(wt) {
  if (wt.status === 'ok') return { kind: 'buffer', buffer: wt.buffer };
  if (wt.status === 'missing') return { kind: 'missing' };
  if (wt.status === 'too_large') return { kind: 'oversized', size: wt.byteLength };
  return { kind: 'non_regular' };
}

function liveSideCacheId(side) {
  if (side.kind === 'buffer') return `live:${computeGitBlobSha(side.buffer)}`;
  if (side.kind === 'missing') return 'live:missing';
  if (side.kind === 'oversized') return `live:oversized:${side.size}`;
  return `live:${side.kind}`;
}

async function resolveSnapshotSide(repoRoot, turnStore, state, filePath, maxBytes, signal) {
  if (state === null) {
    const wt = await readWorkingTreeBlob(repoRoot, filePath, maxBytes);
    return wtResultToSide(wt);
  }

  const overlays = state.overlays;
  if (overlays && Object.hasOwn(overlays, filePath)) {
    const entry = overlays[filePath];
    if (!entry || entry.kind === 'deleted') {
      return { kind: 'missing' };
    }
    if (entry.kind === 'oversized') {
      return { kind: 'oversized', size: entry.size ?? maxBytes + 1 };
    }
    if (entry.kind === 'symlink') {
      return { kind: 'symlink', target: entry.target ?? '' };
    }
    if (entry.kind === 'live') {
      const wt = await readWorkingTreeBlob(repoRoot, filePath, maxBytes);
      return wtResultToSide(wt);
    }
    if (entry.kind === 'blob') {
      if (!turnStore || typeof entry.sha256 !== 'string') {
        return { kind: 'expired' };
      }
      const buffer = await turnStore.readBlobBufferAsync(entry.sha256);
      if (!buffer) {
        return { kind: 'expired' };
      }
      if (buffer.byteLength > maxBytes) {
        return { kind: 'oversized', size: buffer.byteLength };
      }
      return { kind: 'buffer', buffer };
    }
    return { kind: 'missing' };
  }

  if (!state.headSha) {
    return { kind: 'missing' };
  }

  const resolvedCommit = await resolveCommitOrNull(repoRoot, state.headSha, { signal });
  if (!resolvedCommit) {
    return { kind: 'expired' };
  }

  const committed = await readCommittedBlob(repoRoot, resolvedCommit, filePath, maxBytes, signal);
  if (committed.status === 'ok') return { kind: 'buffer', buffer: committed.buffer };
  if (committed.status === 'missing') return { kind: 'missing' };
  if (committed.status === 'too_large') return { kind: 'oversized', size: committed.byteLength };
  return { kind: 'non_regular' };
}

/**
 * Batch-resolves snapshot sides across working-tree reads, async overlay blob reads,
 * chunked `ls-tree -r -l -z`, and a single `git cat-file --batch` call.
 *
 * Each request: `{ id, state, filePath, preResolved?, treeEntry?, knownCommitValid? }`
 */
async function resolveStateSidesBatch(
  repoRoot,
  turnStore,
  requests,
  { maxBytes = MAX_TURN_BLOB_BYTES, signal } = {},
) {
  const resolved = new Map();
  if (requests.length === 0) return resolved;

  const wtQueue = [];
  const blobOverlayQueue = [];
  const needLsTreeByCommit = new Map();
  const pendingCatFile = []; // { id, blobSha }
  const commitsToValidate = new Set();

  for (const req of requests) {
    if (req.preResolved) {
      resolved.set(req.id, req.preResolved);
      continue;
    }
    const { id, state, filePath } = req;
    if (state === null) {
      wtQueue.push(req);
      continue;
    }

    const overlays = state.overlays;
    if (overlays && Object.hasOwn(overlays, filePath)) {
      const entry = overlays[filePath];
      if (!entry || entry.kind === 'deleted') {
        resolved.set(id, { kind: 'missing' });
      } else if (entry.kind === 'oversized') {
        resolved.set(id, { kind: 'oversized', size: entry.size ?? maxBytes + 1 });
      } else if (entry.kind === 'symlink') {
        resolved.set(id, { kind: 'symlink', target: entry.target ?? '' });
      } else if (entry.kind === 'live') {
        wtQueue.push(req);
      } else if (entry.kind === 'blob') {
        if (!turnStore || typeof entry.sha256 !== 'string') {
          resolved.set(id, { kind: 'expired' });
        } else {
          blobOverlayQueue.push({ id, sha256: entry.sha256 });
        }
      } else {
        resolved.set(id, { kind: 'missing' });
      }
      continue;
    }

    if (!state.headSha) {
      resolved.set(id, { kind: 'missing' });
      continue;
    }

    if (req.knownCommitValid === false) {
      resolved.set(id, { kind: 'expired' });
      continue;
    }

    if (req.treeEntry) {
      const te = req.treeEntry;
      if (te.kind === 'missing') {
        resolved.set(id, { kind: 'missing' });
      } else if (te.kind === 'symlink') {
        resolved.set(id, { kind: 'symlink', target: '' });
      } else if (te.kind === 'git' && typeof te.gitBlobSha === 'string') {
        if (typeof te.size === 'number' && te.size > maxBytes) {
          resolved.set(id, { kind: 'oversized', size: te.size });
        } else {
          pendingCatFile.push({ id, blobSha: te.gitBlobSha.toLowerCase() });
        }
      } else {
        resolved.set(id, { kind: 'non_regular' });
      }
      continue;
    }

    if (req.knownCommitValid !== true) {
      commitsToValidate.add(state.headSha);
    }
    let list = needLsTreeByCommit.get(state.headSha);
    if (!list) {
      list = [];
      needLsTreeByCommit.set(state.headSha, list);
    }
    list.push(req);
  }

  // Validate distinct commits once (if not already validated)
  const validCommitByRef = new Map();
  if (commitsToValidate.size > 0) {
    await Promise.all(
      [...commitsToValidate].map(async (ref) => {
        const sha = await resolveCommitOrNull(repoRoot, ref, { signal });
        validCommitByRef.set(ref, sha);
      }),
    );
  }

  // Run working-tree reads, overlay blob reads, and batched ls-tree lookups in parallel
  const lsTreeTasks = [];
  for (const [commitRef, reqList] of needLsTreeByCommit) {
    const resolvedSha = commitsToValidate.has(commitRef)
      ? validCommitByRef.get(commitRef)
      : commitRef;
    if (!resolvedSha) {
      for (const req of reqList) resolved.set(req.id, { kind: 'expired' });
      continue;
    }
    lsTreeTasks.push({ resolvedSha, reqList });
  }

  await Promise.all([
    mapWithConcurrency(wtQueue, MAX_CONCURRENT_GIT, async (req) => {
      if (signal?.aborted) throw makeAbortError(signal);
      const wt = await readWorkingTreeBlob(repoRoot, req.filePath, maxBytes);
      resolved.set(req.id, wtResultToSide(wt));
    }),
    mapWithConcurrency(blobOverlayQueue, MAX_CONCURRENT_GIT, async (item) => {
      if (signal?.aborted) throw makeAbortError(signal);
      const buffer = await turnStore.readBlobBufferAsync(item.sha256);
      if (!buffer) {
        resolved.set(item.id, { kind: 'expired' });
      } else if (buffer.byteLength > maxBytes) {
        resolved.set(item.id, { kind: 'oversized', size: buffer.byteLength });
      } else {
        resolved.set(item.id, { kind: 'buffer', buffer });
      }
    }),
    ...lsTreeTasks.map(async ({ resolvedSha, reqList }) => {
      const paths = reqList.map((r) => r.filePath);
      const lsMap = await batchLsTreeCommitted(repoRoot, resolvedSha, paths, { signal });
      for (const req of reqList) {
        const entry = lsMap.get(req.filePath) ?? { status: 'missing' };
        if (entry.status === 'missing') {
          resolved.set(req.id, { kind: 'missing' });
        } else if (entry.status === 'symlink') {
          resolved.set(req.id, { kind: 'symlink', target: '' });
        } else if (entry.status === 'non_regular') {
          resolved.set(req.id, { kind: 'non_regular' });
        } else if (entry.size > maxBytes) {
          resolved.set(req.id, { kind: 'oversized', size: entry.size });
        } else {
          pendingCatFile.push({ id: req.id, blobSha: entry.blobSha });
        }
      }
    }),
  ]);

  if (pendingCatFile.length > 0) {
    const shas = pendingCatFile.map((p) => p.blobSha);
    const blobs = await batchCatFileBlobs(repoRoot, shas, { maxBytes, signal });
    for (const { id, blobSha } of pendingCatFile) {
      const blob = blobs.get(blobSha);
      if (!blob || blob.status === 'missing') {
        resolved.set(id, { kind: 'missing' });
      } else if (blob.status === 'too_large') {
        resolved.set(id, { kind: 'oversized', size: blob.byteLength });
      } else if (blob.status === 'ok') {
        resolved.set(id, { kind: 'buffer', buffer: blob.buffer });
      } else {
        resolved.set(id, { kind: 'non_regular' });
      }
    }
  }

  return resolved;
}

async function runNoIndexSnapshotDiff(
  repoRoot,
  beforeSide,
  afterSide,
  diffArgs,
  { maxBuffer, signal } = {},
) {
  if (signal?.aborted) throw makeAbortError(signal);
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-snap-diff-'));
  try {
    const oldArg = beforeSide.kind === 'missing' ? '/dev/null' : path.join(tmpDir, 'old');
    const newArg = afterSide.kind === 'missing' ? '/dev/null' : path.join(tmpDir, 'new');
    const writes = [];
    if (beforeSide.kind === 'buffer') writes.push(fs.promises.writeFile(oldArg, beforeSide.buffer));
    if (afterSide.kind === 'buffer') writes.push(fs.promises.writeFile(newArg, afterSide.buffer));
    if (writes.length > 0) await Promise.all(writes);

    const gitOpts = maxBuffer !== undefined ? { maxBuffer, signal } : { signal };
    try {
      const res = await runGit(
        repoRoot,
        [
          '-c',
          'core.quotepath=false',
          'diff',
          '--no-index',
          '--no-ext-diff',
          '--no-renames',
          ...diffArgs,
          '--',
          oldArg,
          newArg,
        ],
        gitOpts,
      );
      return { stdout: res.stdout, truncated: false };
    } catch (err) {
      if (err && err.code === 1 && typeof err.stdout === 'string') {
        return { stdout: err.stdout, truncated: false };
      }
      if (err && err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && maxBuffer !== undefined) {
        return { stdout: err.stdout || '', truncated: true };
      }
      throw err;
    }
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runNoIndexSnapshotNumstatBatch(pairs, { signal } = {}) {
  const statsByKey = new Map();
  if (pairs.length === 0) return statsByKey;
  if (signal?.aborted) throw makeAbortError(signal);

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-snap-diff-'));
  try {
    const oldDir = path.join(tmpDir, 'old');
    const newDir = path.join(tmpDir, 'new');
    await Promise.all([fs.promises.mkdir(oldDir), fs.promises.mkdir(newDir)]);

    await mapWithConcurrency(pairs, MAX_CONCURRENT_GIT, async (pair, idx) => {
      if (signal?.aborted) throw makeAbortError(signal);
      const writes = [];
      if (pair.beforeSide.kind === 'buffer') {
        writes.push(fs.promises.writeFile(path.join(oldDir, String(idx)), pair.beforeSide.buffer));
      }
      if (pair.afterSide.kind === 'buffer') {
        writes.push(fs.promises.writeFile(path.join(newDir, String(idx)), pair.afterSide.buffer));
      }
      if (writes.length > 0) await Promise.all(writes);
    });

    let stdout = '';
    try {
      const res = await runGit(
        tmpDir,
        [
          '-c',
          'core.quotepath=false',
          'diff',
          '--no-index',
          '--no-ext-diff',
          '--no-renames',
          '--numstat',
          '-z',
          '--',
          'old',
          'new',
        ],
        { signal },
      );
      stdout = res.stdout;
    } catch (err) {
      if (err && err.code === 1 && typeof err.stdout === 'string') {
        stdout = err.stdout;
      } else {
        throw err;
      }
    }

    const parsedByIdx = parseBatchNoIndexNumstatZ(stdout);
    for (let idx = 0; idx < pairs.length; idx += 1) {
      const hit = parsedByIdx.get(idx);
      if (hit) {
        statsByKey.set(pairs[idx].key, hit);
      }
    }
    return statsByKey;
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runNoIndexSnapshotPatchBatch(pairs, { maxPatchBytes, signal } = {}) {
  const resultsByKey = new Map();
  if (pairs.length === 0) return resultsByKey;
  if (signal?.aborted) throw makeAbortError(signal);

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-snap-diff-'));
  try {
    const oldDir = path.join(tmpDir, 'old');
    const newDir = path.join(tmpDir, 'new');
    await Promise.all([fs.promises.mkdir(oldDir), fs.promises.mkdir(newDir)]);

    const itemByHeader = new Map();
    await mapWithConcurrency(pairs, MAX_CONCURRENT_GIT, async (pair, idx) => {
      if (signal?.aborted) throw makeAbortError(signal);
      const writes = [];
      if (pair.beforeSide.kind === 'buffer') {
        writes.push(fs.promises.writeFile(path.join(oldDir, String(idx)), pair.beforeSide.buffer));
      }
      if (pair.afterSide.kind === 'buffer') {
        writes.push(fs.promises.writeFile(path.join(newDir, String(idx)), pair.afterSide.buffer));
      }
      if (writes.length > 0) await Promise.all(writes);

      const batchItem = { key: pair.key, filePath: pair.filePath };
      itemByHeader.set(`diff --git a/old/${idx} b/new/${idx}`, [batchItem]);
      itemByHeader.set(`diff --git a/new/${idx} b/new/${idx}`, [batchItem]);
      itemByHeader.set(`diff --git a/old/${idx} b/old/${idx}`, [batchItem]);
    });

    const matched = await runGitDiffBatch(
      tmpDir,
      [
        '-c',
        'core.quotepath=false',
        'diff',
        '--no-index',
        '--no-ext-diff',
        '--no-renames',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--',
        'old',
        'new',
      ],
      {
        itemByHeader,
        maxPatchBytes,
        signal,
        allowExitCode1: true,
        transformPatch: (rawPatch, item) => normalizeNoIndexPatchHeader(rawPatch, item.filePath),
      },
    );

    for (const pair of pairs) {
      const hit = matched.get(pair.key);
      resultsByKey.set(
        pair.key,
        hit ?? { path: pair.filePath, patch: '', isBinary: false, truncated: false },
      );
    }
    return resultsByKey;
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Reconciles two `StateSnapshot` objects (or live working tree when `afterState === null`)
 * and returns `DiffFileSummary[]` with optional lazy/cached batched numstats.
 *
 * @param {string} repoRoot
 * @param {string} dataDir
 * @param {{ headSha: string | null, overlays?: Record<string, any> }} beforeState
 * @param {{ headSha: string | null, overlays?: Record<string, any> } | null} afterState
 * @param {{ includeNumstat?: boolean, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ files: Array<any>, totalAdditions: number, totalDeletions: number, expiredHead: boolean }>}
 */
export async function getSnapshotDiffSummary(
  repoRoot,
  dataDir,
  beforeState,
  afterState,
  opts = {},
) {
  const includeNumstat = opts.includeNumstat !== false;
  const signal = opts.signal;
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  const isLiveRightSide = afterState === null;
  const knownValidCommits = new Set();
  const effectiveAfterState = isLiveRightSide
    ? (
        await captureRepoState(repoRoot, null, {
          writeBlobs: false,
          includeBranch: false,
          signal,
        })
      ).state
    : afterState;
  if (isLiveRightSide && effectiveAfterState?.headSha) {
    knownValidCommits.add(effectiveAfterState.headSha);
  }

  const {
    files: reconciled,
    expiredHead,
    sideMeta,
  } = await reconcileSnapshotDiff(repoRoot, beforeState, effectiveAfterState, {
    includeSideMeta: true,
    knownValidCommits,
    signal,
  });

  const turnStore =
    typeof dataDir === 'string' && dataDir.length > 0 ? createTurnStore(dataDir) : null;
  const stats = new Array(reconciled.length);

  if (includeNumstat && reconciled.length > 0) {
    const committedItems = [];
    const noIndexItems = [];

    for (let idx = 0; idx < reconciled.length; idx += 1) {
      const file = reconciled[idx];
      if (file.oversized) {
        stats[idx] = { additions: 0, deletions: 0, isBinary: Boolean(file.isBinary) };
        continue;
      }

      const meta = sideMeta?.get(file.path);
      const beforeId = meta?.beforeId ?? snapshotSideCacheId(beforeState, file.path);
      const afterId = meta?.afterId ?? snapshotSideCacheId(effectiveAfterState, file.path);
      const cacheKey = `${repoRoot}\0${beforeId}\0${afterId}\0${file.path}`;

      if (!expiredHead) {
        const cached = lruGet(snapshotNumstatCache, cacheKey);
        if (cached !== undefined) {
          stats[idx] = { ...cached };
          continue;
        }
      }

      const beforeInOverlay = Boolean(
        beforeState?.overlays && Object.hasOwn(beforeState.overlays, file.path),
      );
      const afterInOverlay = Boolean(
        effectiveAfterState?.overlays && Object.hasOwn(effectiveAfterState.overlays, file.path),
      );

      if (!beforeInOverlay && !afterInOverlay && !expiredHead) {
        committedItems.push({ idx, file, cacheKey });
      } else if (!file.isBinary) {
        noIndexItems.push({ idx, file, cacheKey, meta });
      } else {
        const binStat = { additions: 0, deletions: 0, isBinary: true };
        stats[idx] = binStat;
        if (!expiredHead && !signal?.aborted) {
          lruSet(snapshotNumstatCache, cacheKey, { ...binStat }, MAX_PATCH_CACHE);
        }
      }
    }

    const computeCommittedStats = async () => {
      if (committedItems.length === 0) return;
      const beforeTree = beforeState?.headSha ?? EMPTY_TREE_SHA;
      const afterTree = effectiveAfterState?.headSha ?? EMPTY_TREE_SHA;

      if (beforeTree === afterTree) {
        for (const item of committedItems) {
          const stat = { additions: 0, deletions: 0, isBinary: Boolean(item.file.isBinary) };
          stats[item.idx] = stat;
          if (!expiredHead && !signal?.aborted) {
            lruSet(snapshotNumstatCache, item.cacheKey, { ...stat }, MAX_PATCH_CACHE);
          }
        }
        return;
      }

      for (let i = 0; i < committedItems.length; i += SNAPSHOT_PATHSPEC_CHUNK) {
        if (signal?.aborted) throw makeAbortError(signal);
        const chunk = committedItems.slice(i, i + SNAPSHOT_PATHSPEC_CHUNK);
        const chunkPaths = chunk.map((c) => c.file.path);
        let parsedMap = null;
        let failed = false;
        try {
          const { stdout } = await runGit(
            repoRoot,
            [
              '--literal-pathspecs',
              '-c',
              'core.quotepath=false',
              'diff',
              '--no-ext-diff',
              '--no-renames',
              '--numstat',
              '-z',
              beforeTree,
              afterTree,
              '--',
              ...chunkPaths,
            ],
            { signal },
          );
          parsedMap = parseBatchCommitNumstatZ(stdout);
        } catch (err) {
          if (isAbortError(err, signal)) throw err;
          failed = true;
        }
        for (const item of chunk) {
          const stat = parsedMap?.get(item.file.path) ?? {
            additions: 0,
            deletions: 0,
            isBinary: Boolean(item.file.isBinary),
          };
          stats[item.idx] = stat;
          if (!failed && !expiredHead && !signal?.aborted) {
            lruSet(snapshotNumstatCache, item.cacheKey, { ...stat }, MAX_PATCH_CACHE);
          }
        }
      }
    };

    const computeNoIndexStats = async () => {
      if (noIndexItems.length === 0) return;
      const sideRequests = [];
      for (const item of noIndexItems) {
        sideRequests.push({
          id: `b:${item.idx}`,
          state: beforeState,
          filePath: item.file.path,
          treeEntry: item.meta?.beforeEntry,
          knownCommitValid: !expiredHead,
        });
        sideRequests.push({
          id: `a:${item.idx}`,
          state: effectiveAfterState,
          filePath: item.file.path,
          treeEntry: item.meta?.afterEntry,
          knownCommitValid: !expiredHead,
        });
      }

      const resolvedSides = await resolveStateSidesBatch(repoRoot, turnStore, sideRequests, {
        maxBytes: MAX_TURN_BLOB_BYTES,
        signal,
      });

      const diffPairs = [];
      for (const item of noIndexItems) {
        const beforeSide = resolvedSides.get(`b:${item.idx}`) ?? { kind: 'missing' };
        const afterSide = resolvedSides.get(`a:${item.idx}`) ?? { kind: 'missing' };
        if (
          (beforeSide.kind === 'buffer' || beforeSide.kind === 'missing') &&
          (afterSide.kind === 'buffer' || afterSide.kind === 'missing') &&
          !(beforeSide.kind === 'missing' && afterSide.kind === 'missing')
        ) {
          diffPairs.push({
            key: item.idx,
            filePath: item.file.path,
            beforeSide,
            afterSide,
          });
        }
      }

      const batchStats = await runNoIndexSnapshotNumstatBatch(diffPairs, { signal });
      for (const item of noIndexItems) {
        const stat = batchStats.get(item.idx) ?? {
          additions: 0,
          deletions: 0,
          isBinary: Boolean(item.file.isBinary),
        };
        stats[item.idx] = stat;
        if (!expiredHead && !signal?.aborted) {
          lruSet(snapshotNumstatCache, item.cacheKey, { ...stat }, MAX_PATCH_CACHE);
        }
      }
    };

    await Promise.all([computeCommittedStats(), computeNoIndexStats()]);
  }

  const files = new Array(reconciled.length);
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (let i = 0; i < reconciled.length; i += 1) {
    const file = reconciled[i];
    const stat = includeNumstat
      ? (stats[i] ?? { additions: 0, deletions: 0, isBinary: Boolean(file.isBinary) })
      : { additions: 0, deletions: 0, isBinary: file.isBinary };
    files[i] = {
      path: file.path,
      status: file.status,
      additions: stat.additions,
      deletions: stat.deletions,
      isBinary: stat.isBinary,
      isImage: file.isImage,
      ...(file.oversized ? { oversized: true } : {}),
      contentHash: file.contentHash,
      hasUncommitted: isLiveRightSide ? Boolean(effectiveAfterState.overlays?.[file.path]) : false,
    };
    totalAdditions += stat.additions;
    totalDeletions += stat.deletions;
  }

  return { files, totalAdditions, totalDeletions, expiredHead };
}

/**
 * Generates a unified diff patch for `filePath` between two `StateSnapshot` objects
 * (or against the live working tree when `afterState === null`, using content-keyed caching).
 *
 * @param {string} repoRoot
 * @param {string} dataDir
 * @param {{ headSha: string | null, overlays?: Record<string, any> }} beforeState
 * @param {{ headSha: string | null, overlays?: Record<string, any> } | null} afterState
 * @param {string} filePath
 * @param {{ maxPatchBytes?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ path: string, patch: string, isBinary: boolean, truncated: boolean, notice?: 'oversized' | 'expired' }>}
 */
export async function getSnapshotFilePatch(
  repoRoot,
  dataDir,
  beforeState,
  afterState,
  filePath,
  opts = {},
) {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new Error('Invalid filePath');
  }

  const maxPatchBytes = opts.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
  const maxBuffer = Math.max(DEFAULT_MAX_BUFFER, maxPatchBytes * 2);
  const signal = opts.signal;
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }

  const beforeInOverlay = Boolean(
    beforeState?.overlays && Object.hasOwn(beforeState.overlays, filePath),
  );
  const afterInOverlay = Boolean(
    afterState?.overlays && Object.hasOwn(afterState.overlays, filePath),
  );
  const beforeIsLive = beforeInOverlay && beforeState.overlays[filePath]?.kind === 'live';
  const afterIsLive =
    afterState === null || (afterInOverlay && afterState.overlays[filePath]?.kind === 'live');

  let preResolvedBefore = null;
  let preResolvedAfter = null;
  let beforeId;
  let afterId;

  if (beforeIsLive) {
    const wt = await readWorkingTreeBlob(repoRoot, filePath, MAX_TURN_BLOB_BYTES);
    preResolvedBefore = wtResultToSide(wt);
    beforeId = liveSideCacheId(preResolvedBefore);
  } else {
    beforeId = snapshotSideCacheId(beforeState, filePath);
  }

  if (afterIsLive) {
    const wt = await readWorkingTreeBlob(repoRoot, filePath, MAX_TURN_BLOB_BYTES);
    preResolvedAfter = wtResultToSide(wt);
    afterId = liveSideCacheId(preResolvedAfter);
  } else {
    afterId = snapshotSideCacheId(afterState, filePath);
  }

  const cacheKey = `${repoRoot}\0${beforeId}\0${afterId}\0${filePath}\0${maxPatchBytes}`;
  const cached = lruGet(snapshotPatchCache, cacheKey);
  if (cached !== undefined) {
    return { ...cached };
  }

  // Commit-to-commit fast path (neither side is an overlay, and afterState is not live)
  if (afterState !== null && !beforeInOverlay && !afterInOverlay) {
    const beforeHead = beforeState?.headSha ?? null;
    const afterHead = afterState?.headSha ?? null;

    if (beforeHead !== null) {
      const validBefore = await resolveCommitOrNull(repoRoot, beforeHead, { signal });
      if (!validBefore) {
        return { path: filePath, patch: '', isBinary: false, truncated: true, notice: 'expired' };
      }
    }
    if (afterHead !== null && afterHead !== beforeHead) {
      const validAfter = await resolveCommitOrNull(repoRoot, afterHead, { signal });
      if (!validAfter) {
        return { path: filePath, patch: '', isBinary: false, truncated: true, notice: 'expired' };
      }
    }

    const beforeTree = beforeHead ?? EMPTY_TREE_SHA;
    const afterTree = afterHead ?? EMPTY_TREE_SHA;
    if (beforeTree === afterTree) {
      const result = { path: filePath, patch: '', isBinary: false, truncated: false };
      if (!signal?.aborted) {
        lruSet(snapshotPatchCache, cacheKey, { ...result }, MAX_PATCH_CACHE);
      }
      return result;
    }

    let rawPatch = '';
    let bufferOverflowTruncated = false;
    try {
      const res = await runGit(
        repoRoot,
        [
          '--literal-pathspecs',
          '-c',
          'core.quotepath=false',
          'diff',
          '--no-ext-diff',
          '--no-renames',
          beforeTree,
          afterTree,
          '--',
          filePath,
        ],
        { maxBuffer, signal },
      );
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
    const result = {
      path: filePath,
      patch: truncatedResult.text,
      isBinary,
      truncated: bufferOverflowTruncated || truncatedResult.truncated,
    };
    if (!signal?.aborted) {
      lruSet(snapshotPatchCache, cacheKey, { ...result }, MAX_PATCH_CACHE);
    }
    return result;
  }

  const turnStore =
    typeof dataDir === 'string' && dataDir.length > 0 ? createTurnStore(dataDir) : null;
  const [beforeSide, afterSide] = await Promise.all([
    preResolvedBefore
      ? Promise.resolve(preResolvedBefore)
      : resolveSnapshotSide(
          repoRoot,
          turnStore,
          beforeState,
          filePath,
          MAX_TURN_BLOB_BYTES,
          signal,
        ),
    preResolvedAfter
      ? Promise.resolve(preResolvedAfter)
      : resolveSnapshotSide(repoRoot, turnStore, afterState, filePath, MAX_TURN_BLOB_BYTES, signal),
  ]);

  if (beforeSide.kind === 'expired' || afterSide.kind === 'expired') {
    return { path: filePath, patch: '', isBinary: false, truncated: true, notice: 'expired' };
  }
  if (beforeSide.kind === 'oversized' || afterSide.kind === 'oversized') {
    return { path: filePath, patch: '', isBinary: false, truncated: true, notice: 'oversized' };
  }
  if (beforeSide.kind === 'missing' && afterSide.kind === 'missing') {
    const result = { path: filePath, patch: '', isBinary: false, truncated: false };
    if (!signal?.aborted) {
      lruSet(snapshotPatchCache, cacheKey, { ...result }, MAX_PATCH_CACHE);
    }
    return result;
  }
  if (
    beforeSide.kind === 'symlink' ||
    afterSide.kind === 'symlink' ||
    beforeSide.kind === 'non_regular' ||
    afterSide.kind === 'non_regular'
  ) {
    const result = { path: filePath, patch: '', isBinary: false, truncated: false };
    if (!signal?.aborted) {
      lruSet(snapshotPatchCache, cacheKey, { ...result }, MAX_PATCH_CACHE);
    }
    return result;
  }

  const { stdout: rawPatchRaw, truncated: bufferOverflowTruncated } = await runNoIndexSnapshotDiff(
    repoRoot,
    beforeSide,
    afterSide,
    [],
    { maxBuffer, signal },
  );
  const rawPatch = normalizeNoIndexPatchHeader(rawPatchRaw, filePath);
  const isBinary = detectBinaryPatch(rawPatch);
  const truncatedResult = truncateUtf8(rawPatch, maxPatchBytes);
  const result = {
    path: filePath,
    patch: truncatedResult.text,
    isBinary,
    truncated: bufferOverflowTruncated || truncatedResult.truncated,
  };
  if (!signal?.aborted) {
    lruSet(snapshotPatchCache, cacheKey, { ...result }, MAX_PATCH_CACHE);
  }
  return result;
}

/**
 * Fetches unified patches for a batch of snapshot files using batched streaming `git diff`,
 * batched `ls-tree` + `cat-file --batch`, async shared temp-dir `--no-index` diffing,
 * and content-keyed caching.
 *
 * @param {string} repoRoot
 * @param {string} dataDir
 * @param {{ headSha: string | null, overlays?: Record<string, any> }} beforeState
 * @param {{ headSha: string | null, overlays?: Record<string, any> } | null} afterState
 * @param {Array<{ key: string, filePath: string }>} items
 * @param {{ maxPatchBytes?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<Record<string, { path: string, patch: string, isBinary: boolean, truncated: boolean, notice?: 'oversized' | 'expired' }>>}
 */
export async function getSnapshotFilePatchesBatch(
  repoRoot,
  dataDir,
  beforeState,
  afterState,
  items,
  opts = {},
) {
  const signal = opts.signal;
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  const results = {};
  if (!Array.isArray(items) || items.length === 0) return results;

  const maxPatchBytes = opts.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;

  for (const raw of items) {
    if (
      !raw ||
      typeof raw.filePath !== 'string' ||
      raw.filePath.length === 0 ||
      raw.filePath.includes('\0')
    ) {
      throw new Error('Invalid filePath');
    }
  }

  const commitItems = [];
  const overlayItems = [];

  for (const raw of items) {
    const filePath = raw.filePath;
    const beforeInOverlay = Boolean(
      beforeState?.overlays && Object.hasOwn(beforeState.overlays, filePath),
    );
    const afterInOverlay = Boolean(
      afterState?.overlays && Object.hasOwn(afterState.overlays, filePath),
    );

    if (afterState !== null && !beforeInOverlay && !afterInOverlay) {
      const cacheKey = `${repoRoot}\0${snapshotSideCacheId(beforeState, filePath)}\0${snapshotSideCacheId(afterState, filePath)}\0${filePath}\0${maxPatchBytes}`;
      const cached = lruGet(snapshotPatchCache, cacheKey);
      if (cached !== undefined) {
        results[raw.key] = { ...cached };
      } else {
        commitItems.push({ key: raw.key, filePath, cacheKey });
      }
    } else {
      overlayItems.push({
        key: raw.key,
        filePath,
        beforeInOverlay,
        afterInOverlay,
        beforeIsLive: beforeInOverlay && beforeState.overlays[filePath]?.kind === 'live',
        afterIsLive:
          afterState === null || (afterInOverlay && afterState.overlays[filePath]?.kind === 'live'),
      });
    }
  }

  // Deduplicated commit validation across both commitItems and overlayItems
  const beforeHead = beforeState?.headSha ?? null;
  const afterHead = afterState?.headSha ?? null;
  const needBeforeCommitCheck =
    (commitItems.length > 0 && beforeHead !== null) ||
    (overlayItems.some((it) => !it.beforeInOverlay) && beforeHead !== null);
  const needAfterCommitCheck =
    afterState !== null &&
    afterHead !== null &&
    (commitItems.length > 0 || overlayItems.some((it) => !it.afterInOverlay));

  let resolvedBeforeHead = beforeHead === null ? null : undefined;
  let resolvedAfterHead = afterHead === null ? null : undefined;

  if (needBeforeCommitCheck && needAfterCommitCheck && beforeHead === afterHead) {
    const sha = await resolveCommitOrNull(repoRoot, beforeHead, { signal });
    resolvedBeforeHead = sha;
    resolvedAfterHead = sha;
  } else {
    const [bSha, aSha] = await Promise.all([
      needBeforeCommitCheck
        ? resolveCommitOrNull(repoRoot, beforeHead, { signal })
        : resolvedBeforeHead,
      needAfterCommitCheck
        ? resolveCommitOrNull(repoRoot, afterHead, { signal })
        : resolvedAfterHead,
    ]);
    resolvedBeforeHead = bSha;
    resolvedAfterHead = aSha;
  }

  const beforeHeadExpired = needBeforeCommitCheck && !resolvedBeforeHead;
  const afterHeadExpired = needAfterCommitCheck && !resolvedAfterHead;

  const fallbackItems = [];

  // 1. Batched commit-to-commit patches
  const runCommitBatch = async () => {
    if (commitItems.length === 0) return;
    if (beforeHeadExpired || afterHeadExpired) {
      for (const item of commitItems) {
        results[item.key] = {
          path: item.filePath,
          patch: '',
          isBinary: false,
          truncated: true,
          notice: 'expired',
        };
      }
      return;
    }

    const beforeTree = beforeHead ?? EMPTY_TREE_SHA;
    const afterTree = afterHead ?? EMPTY_TREE_SHA;
    if (beforeTree === afterTree) {
      for (const item of commitItems) {
        const res = { path: item.filePath, patch: '', isBinary: false, truncated: false };
        results[item.key] = res;
        if (!signal?.aborted) {
          lruSet(snapshotPatchCache, item.cacheKey, { ...res }, MAX_PATCH_CACHE);
        }
      }
      return;
    }

    for (let i = 0; i < commitItems.length; i += SNAPSHOT_PATHSPEC_CHUNK) {
      if (signal?.aborted) throw makeAbortError(signal);
      const chunk = commitItems.slice(i, i + SNAPSHOT_PATHSPEC_CHUNK);
      const pathspecSet = new Set();
      const itemByHeader = new Map();
      for (const item of chunk) {
        pathspecSet.add(item.filePath);
        const header = `diff --git a/${item.filePath} b/${item.filePath}`;
        let list = itemByHeader.get(header);
        if (!list) {
          list = [];
          itemByHeader.set(header, list);
        }
        list.push(item);
      }

      const matched = await runGitDiffBatch(
        repoRoot,
        [
          '--literal-pathspecs',
          '-c',
          'core.quotepath=false',
          'diff',
          '--no-ext-diff',
          '--no-renames',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          beforeTree,
          afterTree,
          '--',
          ...pathspecSet,
        ],
        { itemByHeader, maxPatchBytes, signal },
      );

      for (const item of chunk) {
        const hit = matched.get(item.key);
        if (hit) {
          results[item.key] = hit;
          if (!signal?.aborted) {
            lruSet(snapshotPatchCache, item.cacheKey, { ...hit }, MAX_PATCH_CACHE);
          }
        } else if (GIT_QUOTED_PATH_RE.test(item.filePath)) {
          fallbackItems.push(item);
        } else {
          const emptyRes = { path: item.filePath, patch: '', isBinary: false, truncated: false };
          results[item.key] = emptyRes;
          if (!signal?.aborted) {
            lruSet(snapshotPatchCache, item.cacheKey, { ...emptyRes }, MAX_PATCH_CACHE);
          }
        }
      }
    }
  };

  // 2. Batched overlay & live patches with content-keyed cache lookup before fetching committed blobs
  const runOverlayBatch = async () => {
    if (overlayItems.length === 0) return;

    // Pre-read live working-tree blobs in parallel so we have content-based cache keys
    const liveReads = new Map();
    const livePathsNeeded = [
      ...new Set(
        overlayItems.filter((it) => it.beforeIsLive || it.afterIsLive).map((it) => it.filePath),
      ),
    ];
    if (livePathsNeeded.length > 0) {
      await mapWithConcurrency(livePathsNeeded, MAX_CONCURRENT_GIT, async (filePath) => {
        if (signal?.aborted) throw makeAbortError(signal);
        const wt = await readWorkingTreeBlob(repoRoot, filePath, MAX_TURN_BLOB_BYTES);
        liveReads.set(filePath, wtResultToSide(wt));
      });
    }

    const uncached = [];
    for (const item of overlayItems) {
      const preBefore = item.beforeIsLive ? liveReads.get(item.filePath) : null;
      const preAfter = item.afterIsLive ? liveReads.get(item.filePath) : null;

      // Check expired committed heads before serving cache
      if (
        (!item.beforeInOverlay && beforeHeadExpired) ||
        (!item.afterInOverlay && afterHeadExpired)
      ) {
        results[item.key] = {
          path: item.filePath,
          patch: '',
          isBinary: false,
          truncated: true,
          notice: 'expired',
        };
        continue;
      }

      const beforeId = preBefore
        ? liveSideCacheId(preBefore)
        : snapshotSideCacheId(beforeState, item.filePath);
      const afterId = preAfter
        ? liveSideCacheId(preAfter)
        : snapshotSideCacheId(afterState, item.filePath);
      const cacheKey = `${repoRoot}\0${beforeId}\0${afterId}\0${item.filePath}\0${maxPatchBytes}`;
      const cached = lruGet(snapshotPatchCache, cacheKey);
      if (cached !== undefined) {
        results[item.key] = { ...cached };
        continue;
      }
      uncached.push({ ...item, preBefore, preAfter, cacheKey });
    }

    if (uncached.length === 0) return;

    const turnStore =
      typeof dataDir === 'string' && dataDir.length > 0 ? createTurnStore(dataDir) : null;
    const sideRequests = [];
    for (const item of uncached) {
      sideRequests.push({
        id: `b:${item.key}`,
        state: beforeState,
        filePath: item.filePath,
        preResolved: item.preBefore,
        knownCommitValid: !item.beforeInOverlay ? !beforeHeadExpired : undefined,
      });
      sideRequests.push({
        id: `a:${item.key}`,
        state: afterState,
        filePath: item.filePath,
        preResolved: item.preAfter,
        knownCommitValid: !item.afterInOverlay ? !afterHeadExpired : undefined,
      });
    }

    const resolvedSides = await resolveStateSidesBatch(repoRoot, turnStore, sideRequests, {
      maxBytes: MAX_TURN_BLOB_BYTES,
      signal,
    });

    const diffPairs = [];
    for (const item of uncached) {
      const beforeSide = resolvedSides.get(`b:${item.key}`) ?? { kind: 'missing' };
      const afterSide = resolvedSides.get(`a:${item.key}`) ?? { kind: 'missing' };

      if (beforeSide.kind === 'expired' || afterSide.kind === 'expired') {
        results[item.key] = {
          path: item.filePath,
          patch: '',
          isBinary: false,
          truncated: true,
          notice: 'expired',
        };
        continue;
      }
      if (beforeSide.kind === 'oversized' || afterSide.kind === 'oversized') {
        results[item.key] = {
          path: item.filePath,
          patch: '',
          isBinary: false,
          truncated: true,
          notice: 'oversized',
        };
        continue;
      }
      if (
        (beforeSide.kind === 'missing' && afterSide.kind === 'missing') ||
        beforeSide.kind === 'symlink' ||
        afterSide.kind === 'symlink' ||
        beforeSide.kind === 'non_regular' ||
        afterSide.kind === 'non_regular'
      ) {
        const emptyRes = { path: item.filePath, patch: '', isBinary: false, truncated: false };
        results[item.key] = emptyRes;
        if (!signal?.aborted) {
          lruSet(snapshotPatchCache, item.cacheKey, { ...emptyRes }, MAX_PATCH_CACHE);
        }
        continue;
      }
      diffPairs.push({
        key: item.key,
        filePath: item.filePath,
        beforeSide,
        afterSide,
        cacheKey: item.cacheKey,
      });
    }

    if (diffPairs.length > 0) {
      const patched = await runNoIndexSnapshotPatchBatch(diffPairs, { maxPatchBytes, signal });
      for (const pair of diffPairs) {
        const res = patched.get(pair.key) ?? {
          path: pair.filePath,
          patch: '',
          isBinary: false,
          truncated: false,
        };
        results[pair.key] = res;
        if (!signal?.aborted) {
          lruSet(snapshotPatchCache, pair.cacheKey, { ...res }, MAX_PATCH_CACHE);
        }
      }
    }
  };

  await Promise.all([runCommitBatch(), runOverlayBatch()]);

  // 3. Fallback for quoted/unmatched edge-case paths
  if (fallbackItems.length > 0) {
    await mapWithConcurrency(fallbackItems, MAX_CONCURRENT_GIT, async (item) => {
      results[item.key] = await getSnapshotFilePatch(
        repoRoot,
        dataDir,
        beforeState,
        afterState,
        item.filePath,
        opts,
      );
    });
  }

  return results;
}

/**
 * Reads the raw binary contents of `filePath` from a `StateSnapshot` (or from the live
 * working tree when `state === null`).
 *
 * @param {string} repoRoot
 * @param {string} dataDir
 * @param {{ headSha: string | null, overlays?: Record<string, any> } | null} state
 * @param {string} filePath
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<
 *   | { status: 'ok', buffer: Buffer, byteLength: number }
 *   | { status: 'missing' }
 *   | { status: 'expired' }
 *   | { status: 'too_large', byteLength: number, maxBytes: number }
 *   | { status: 'non_regular' }
 * >}
 */
export async function readSnapshotFileBlob(repoRoot, dataDir, state, filePath, opts = {}) {
  const maxBytes = opts?.maxBytes ?? MAX_IMAGE_BLOB_BYTES;
  const signal = opts?.signal;

  if (!filePath) {
    return { status: 'missing' };
  }

  const turnStore =
    typeof dataDir === 'string' && dataDir.length > 0 ? createTurnStore(dataDir) : null;
  const side = await resolveSnapshotSide(repoRoot, turnStore, state, filePath, maxBytes, signal);
  if (side.kind === 'buffer') {
    return { status: 'ok', buffer: side.buffer, byteLength: side.buffer.byteLength };
  }
  if (side.kind === 'oversized') {
    return { status: 'too_large', byteLength: side.size, maxBytes };
  }
  if (side.kind === 'symlink' || side.kind === 'non_regular') {
    return { status: 'non_regular' };
  }
  if (side.kind === 'expired') {
    return { status: 'expired' };
  }
  return { status: 'missing' };
}
