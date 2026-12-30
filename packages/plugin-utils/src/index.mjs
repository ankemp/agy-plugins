import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/**
 * Compute a hex SHA-256 digest prefix for canonical keys.
 * @param {string} input
 * @param {number} [length=16]
 * @returns {string}
 */
export function sha256Prefix(input, length = 16) {
  return createHash('sha256').update(input).digest('hex').slice(0, length);
}

/**
 * Atomically write a UTF-8 string or Buffer via temp file + rename.
 * @param {string} filePath
 * @param {string | Buffer} content
 */
export function writeBufferAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Atomically write UTF-8 text via temp file + rename.
 * @param {string} filePath
 * @param {string} text
 */
export function writeTextAtomic(filePath, text) {
  writeBufferAtomic(filePath, Buffer.from(text, 'utf8'));
}

/**
 * Atomically serialize and write JSON via temp file + rename.
 * @param {string} filePath
 * @param {unknown} data
 * @param {number} [spaces=2]
 */
export function writeJsonAtomic(filePath, data, spaces = 2) {
  const serialized = `${JSON.stringify(data, null, spaces)}\n`;
  writeTextAtomic(filePath, serialized);
}

/**
 * Atomically write a UTF-8 string or Buffer via async temp file + rename.
 * @param {string} filePath
 * @param {string | Buffer} content
 * @returns {Promise<void>}
 */
export async function writeBufferAtomicAsync(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    await fs.promises.writeFile(tmpPath, content);
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Atomically write UTF-8 text via async temp file + rename.
 * @param {string} filePath
 * @param {string} text
 * @returns {Promise<void>}
 */
export async function writeTextAtomicAsync(filePath, text) {
  await writeBufferAtomicAsync(filePath, Buffer.from(text, 'utf8'));
}

/**
 * Atomically serialize and write JSON via async temp file + rename.
 * @param {string} filePath
 * @param {unknown} data
 * @param {number} [spaces=2]
 * @returns {Promise<void>}
 */
export async function writeJsonAtomicAsync(filePath, data, spaces = 2) {
  const serialized = `${JSON.stringify(data, null, spaces)}\n`;
  await writeTextAtomicAsync(filePath, serialized);
}

/**
 * Acquire an exclusive advisory lockfile with stale eviction and inode-verified release.
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T> | T} fn
 * @param {{ timeoutMs?: number, staleMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let handle = null;
  let acquiredIno = null;

  while (handle === null) {
    try {
      handle = await fs.promises.open(lockPath, 'wx');
      acquiredIno = (await handle.stat()).ino;
    } catch (err) {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // ignore close errors
        }
        handle = null;
      }
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = await fs.promises.stat(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          await fs.promises.unlink(lockPath);
          continue;
        }
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock: ${lockPath}`);
      }
      await delay(10 + Math.floor(Math.random() * 16));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      await handle.close();
    } catch {
      // ignore close errors
    }
    try {
      const current = await fs.promises.stat(lockPath);
      if (current.ino === acquiredIno) {
        await fs.promises.unlink(lockPath);
      }
    } catch {
      // already unlinked
    }
  }
}

/**
 * Resolve realpath safely, returning `fallback` (default null) on failure.
 * @param {string} targetPath
 * @param {string | null} [fallback=null]
 * @returns {string | null}
 */
export function tryRealpath(targetPath, fallback = null) {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    return fallback;
  }
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return fallback;
  }
}

/**
 * Convert a `file://` URI or filesystem path string to a normalized path.
 * Rejects non-file URI schemes (while allowing Windows drive letters like `C:\`).
 * @param {string} rawInput
 * @returns {string}
 */
export function workspaceUriToPath(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw) return '';
  if (/^file:/i.test(raw)) {
    return fileURLToPath(raw);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z]:[\\/]/i.test(raw)) {
    throw new Error(`Unsupported workspace URI scheme: ${raw}`);
  }
  return raw;
}

const DEFAULT_GIT_ROOT_CACHE_TTL_MS = 30_000;
const DEFAULT_GIT_ROOT_CACHE_MAX_ENTRIES = 256;

/** @type {Map<string, { value: string | null, cachedAt: number }>} */
const gitRepoRootCache = new Map();
/** @type {Map<string, Promise<string | null>>} */
const gitRepoRootInFlight = new Map();
let gitRepoRootCacheGeneration = 0;

/**
 * Resolve realpath safely (async), returning `fallback` (default null) on failure.
 * @param {string} targetPath
 * @param {string | null} [fallback=null]
 * @returns {Promise<string | null>}
 */
async function tryRealpathAsync(targetPath, fallback = null) {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return fallback;
  }
}

/**
 * Parse `git rev-parse --show-toplevel --git-common-dir` stdout into the canonical candidate path.
 * @param {string} dirPath
 * @param {string} stdout
 * @returns {string | null}
 */
function parseGitRevParseCandidate(dirPath, stdout) {
  const lines = String(stdout ?? '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length === 0) return null;
  const topLevel = path.resolve(dirPath, lines[0]);
  const commonDir = lines[1] ? path.resolve(dirPath, lines[1]) : null;
  return commonDir && path.basename(commonDir) === '.git' ? path.dirname(commonDir) : topLevel;
}

/**
 * Determine whether a failed `git rev-parse` error explicitly indicates a non-git directory
 * rather than a transient process/OS error (e.g., ENOENT, EAGAIN, signal/kill, missing dir).
 * @param {any} err
 * @param {string} [stderr='']
 * @returns {boolean}
 */
function isNonGitDirectoryError(err, stderr = '') {
  if (!err || err.killed || err.signal) return false;
  if (typeof err.code !== 'number' || err.code === 0) return false;
  if (err.code === 128) {
    return /not a git repository/i.test(stderr) || !/cannot change to/i.test(stderr);
  }
  return false;
}

/**
 * Run `execFile` asynchronously and return `{ err, stdout, stderr }`.
 * @param {typeof execFile} execFileFn
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<{ err: Error | null, stdout: string, stderr: string }>}
 */
function execFileResult(execFileFn, file, args) {
  return new Promise((resolvePromise) => {
    execFileFn(file, args, { encoding: 'utf8' }, (err, stdout = '', stderr = '') => {
      resolvePromise({
        err: err ?? null,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

/**
 * Clear the in-memory git repo root resolution cache and in-flight map.
 */
export function clearGitRepoRootCache() {
  gitRepoRootCache.clear();
  gitRepoRootInFlight.clear();
  gitRepoRootCacheGeneration += 1;
}

/**
 * Asynchronously return the canonical main git repository root for `dirPath` using non-blocking
 * `execFile` and `fs.promises.realpath`, with bounded LRU + TTL caching and in-flight deduplication.
 * @param {string} dirPath
 * @param {{ ttlMs?: number, maxEntries?: number, now?: () => number, execFileImpl?: typeof execFile }} [options]
 * @returns {Promise<string | null>}
 */
export async function resolveGitRepoRootAsync(dirPath, options = {}) {
  if (typeof dirPath !== 'string' || dirPath.trim() === '') {
    return null;
  }

  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : DEFAULT_GIT_ROOT_CACHE_TTL_MS;
  const maxEntries =
    typeof options.maxEntries === 'number' &&
    Number.isInteger(options.maxEntries) &&
    options.maxEntries >= 0
      ? options.maxEntries
      : DEFAULT_GIT_ROOT_CACHE_MAX_ENTRIES;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const execFileFn = typeof options.execFileImpl === 'function' ? options.execFileImpl : execFile;

  const cacheKey = await tryRealpathAsync(dirPath, path.resolve(dirPath));
  if (!cacheKey) return null;

  if (ttlMs > 0) {
    const cached = gitRepoRootCache.get(cacheKey);
    if (cached !== undefined) {
      if (now() - cached.cachedAt < ttlMs) {
        // Refresh LRU recency by reinserting at the tail of the Map.
        gitRepoRootCache.delete(cacheKey);
        gitRepoRootCache.set(cacheKey, cached);
        return cached.value;
      }
      gitRepoRootCache.delete(cacheKey);
    }
  }

  const existingInFlight = gitRepoRootInFlight.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const generation = gitRepoRootCacheGeneration;
  const lookupPromise = (async () => {
    const { err, stdout, stderr } = await execFileResult(execFileFn, 'git', [
      '-C',
      cacheKey,
      'rev-parse',
      '--show-toplevel',
      '--git-common-dir',
    ]);

    let resolved = null;
    let shouldCache = false;

    if (!err) {
      const candidate = parseGitRevParseCandidate(cacheKey, stdout);
      resolved = candidate ? await tryRealpathAsync(candidate, candidate) : null;
      shouldCache = true;
    } else if (isNonGitDirectoryError(err, stderr)) {
      resolved = null;
      shouldCache = true;
    }

    if (shouldCache && generation === gitRepoRootCacheGeneration && ttlMs > 0 && maxEntries > 0) {
      gitRepoRootCache.delete(cacheKey);
      gitRepoRootCache.set(cacheKey, { value: resolved, cachedAt: now() });
      while (gitRepoRootCache.size > maxEntries) {
        const oldestKey = gitRepoRootCache.keys().next().value;
        gitRepoRootCache.delete(oldestKey);
      }
    }

    return resolved;
  })().finally(() => {
    if (gitRepoRootInFlight.get(cacheKey) === lookupPromise) {
      gitRepoRootInFlight.delete(cacheKey);
    }
  });

  gitRepoRootInFlight.set(cacheKey, lookupPromise);
  return lookupPromise;
}

/**
 * Check whether `candidate` is equal to or nested inside `rootDir`.
 * @param {string} candidate
 * @param {string} rootDir
 * @returns {boolean}
 */
export function isWithinRoot(candidate, rootDir) {
  const normRoot = path.resolve(rootDir);
  const normCandidate = path.resolve(candidate);
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate === normRoot || normCandidate.startsWith(prefix);
}

/**
 * Execute an async worker across items with a pre-normalized positive integer concurrency limit.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<void>} worker
 * @returns {Promise<void>}
 */
async function runWorkerPool(items, limit, worker) {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.min(limit, items.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await worker(items[idx], idx);
      }
    }),
  );
}

/**
 * Normalize a concurrency value by flooring finite numbers >= 1, falling back to defaultLimit.
 * @param {unknown} value
 * @param {number} [defaultLimit=1]
 * @returns {number}
 */
export function normalizeConcurrency(value, defaultLimit = 1) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return defaultLimit;
}

/**
 * Run an async worker function over items with bounded concurrency.
 * Non-integer or non-positive limits fall back to 1.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<void>} fn
 * @returns {Promise<void>}
 */
export async function mapPool(items, limit, fn) {
  const normalizedLimit = Number.isInteger(limit) && limit > 0 ? limit : 1;
  await runWorkerPool(items, normalizedLimit, fn);
}

/**
 * Map an async worker over items with bounded concurrency, preserving input order.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {number} [defaultLimit=1]
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, worker, defaultLimit = 1) {
  if (items.length === 0) {
    return [];
  }
  const normalizedLimit = normalizeConcurrency(concurrency, defaultLimit);
  const results = new Array(items.length);
  await runWorkerPool(items, normalizedLimit, async (item, idx) => {
    results[idx] = await worker(item, idx);
  });
  return results;
}
