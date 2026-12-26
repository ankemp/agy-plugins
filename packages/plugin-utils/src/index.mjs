import { execFileSync } from 'node:child_process';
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

/**
 * Return the canonical main git repository root for `dirPath` (unifying linked worktrees
 * under their main repo root when `--git-common-dir` ends with `.git`), or `null` if not in git.
 * @param {string} dirPath
 * @returns {string | null}
 */
export function resolveGitRepoRoot(dirPath) {
  try {
    const out = execFileSync(
      'git',
      ['-C', dirPath, 'rev-parse', '--show-toplevel', '--git-common-dir'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    const lines = out.split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) return null;
    const topLevel = path.resolve(dirPath, lines[0]);
    const commonDir = lines[1] ? path.resolve(dirPath, lines[1]) : null;
    const candidate =
      commonDir && path.basename(commonDir) === '.git' ? path.dirname(commonDir) : topLevel;
    return tryRealpath(candidate, candidate);
  } catch {
    return null;
  }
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
 * Enforce strict realpath containment of `targetPath` within `rootDir`.
 * Throws an Error with `code = 'EACCES_PATH'` if containment fails.
 * @param {string} rootDir
 * @param {string} targetPath
 * @param {{ mustBeFile?: boolean, allowRoot?: boolean }} [options]
 * @returns {string} canonical resolved target path
 */
export function assertContainedPath(
  rootDir,
  targetPath,
  { mustBeFile = false, allowRoot = false } = {},
) {
  const realRoot = fs.realpathSync(rootDir);
  const st = fs.lstatSync(targetPath);
  const realTarget = fs.realpathSync(targetPath);
  const inside = allowRoot
    ? realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)
    : realTarget.startsWith(realRoot + path.sep);
  if (!inside) {
    const err = new Error(`Path escapes allowed root: ${targetPath}`);
    err.code = 'EACCES_PATH';
    throw err;
  }
  if (mustBeFile && !st.isFile()) {
    const err = new Error(`Path is not a regular file: ${targetPath}`);
    err.code = 'EACCES_PATH';
    throw err;
  }
  return realTarget;
}
