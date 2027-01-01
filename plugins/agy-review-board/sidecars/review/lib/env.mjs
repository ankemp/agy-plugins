import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWithinRoot, sha256Prefix, tryRealpath } from '@agy/plugin-utils';

export { tryRealpath };

const FLAT_CONVERSATION_ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const MAX_SYMLINK_DEPTH = 40;
const ALLOWED_SCOPES = new Set(['workspace', 'brain', 'worktree', 'any']);

export function makePathAccessError(message) {
  const err = new Error(message);
  err.code = 'EACCES_PATH';
  return err;
}

export function fileStatKey(filePath) {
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

export function makeAbortError(signal) {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isCleanAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('\0') || value.includes(',') || value.includes(';')) return false;
  return path.isAbsolute(value);
}

function hasBrainDir(candidate) {
  try {
    return fs.statSync(path.join(candidate, 'brain')).isDirectory();
  } catch {
    return false;
  }
}

function resolveRealTarget(targetPath, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw makePathAccessError('Path resolution exceeded maximum symlink depth');
  }
  try {
    return fs.realpathSync(targetPath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      let lstat = null;
      try {
        lstat = fs.lstatSync(targetPath);
      } catch (lstatErr) {
        if (!lstatErr || (lstatErr.code !== 'ENOENT' && lstatErr.code !== 'ENOTDIR')) {
          throw makePathAccessError(`Unable to inspect path: ${targetPath}`);
        }
      }

      if (lstat && lstat.isSymbolicLink()) {
        let linkTarget;
        try {
          linkTarget = fs.readlinkSync(targetPath);
        } catch {
          throw makePathAccessError(`Unable to read symlink: ${targetPath}`);
        }
        const parent = path.dirname(targetPath);
        const realParent = parent === targetPath ? targetPath : resolveRealTarget(parent, depth);
        const resolvedLink = path.resolve(realParent, linkTarget);
        return resolveRealTarget(resolvedLink, depth + 1);
      }

      const parent = path.dirname(targetPath);
      if (parent === targetPath) {
        return targetPath;
      }
      const realParent = resolveRealTarget(parent, depth);
      return path.join(realParent, path.basename(targetPath));
    }
    throw makePathAccessError(`Unable to resolve path: ${targetPath}`);
  }
}

function resolveCanonicalBrainConvDir(appDataDir, conversationId) {
  if (typeof appDataDir !== 'string' || appDataDir.length === 0 || appDataDir.includes('\0')) {
    return null;
  }
  if (!isValidConversationId(conversationId)) {
    return null;
  }
  const brainBase = path.join(path.resolve(appDataDir), 'brain');
  const realBrainBase = tryRealpath(brainBase);
  if (!realBrainBase) {
    return null;
  }
  const convDir = path.join(realBrainBase, conversationId);
  const realConvDir = tryRealpath(convDir);
  if (!realConvDir || !isWithinRoot(realConvDir, realBrainBase)) {
    return null;
  }
  return realConvDir;
}

/**
 * Validates a conversation ID, aligned with host swarm_board/main.mjs.
 * Accepts flat UUID/hex-dash IDs or 4-segment `v1/<realm>/<actor>/<leaf>`.
 *
 * @param {string} id
 * @returns {boolean}
 */
export function isValidConversationId(id) {
  if (typeof id !== 'string' || id.length === 0) return false;
  if (id.includes('\0') || id.includes('\\') || id.includes('..')) return false;

  if (FLAT_CONVERSATION_ID_RE.test(id)) {
    return true;
  }

  const parts = id.split('/');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    return false;
  }
  const [, realm, actor, leaf] = parts;
  return V1_REALM_RE.test(realm) && V1_ACTOR_RE.test(actor) && V1_LEAF_RE.test(leaf);
}

/**
 * Resolves the Antigravity app data directory containing `brain/`.
 * Checks `ANTIGRAVITY_SIDECAR_APP_DATA_DIR` first, then walks up
 * `ANTIGRAVITY_EXECUTABLE_DATA_DIR` looking for `sidecar_data`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveAppDataDir(env = process.env) {
  const direct = env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (isCleanAbsolutePath(direct)) {
    const resolved = path.resolve(direct);
    if (hasBrainDir(resolved)) {
      return resolved;
    }
  }

  const execDataDir = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (isCleanAbsolutePath(execDataDir)) {
    let cur = path.resolve(execDataDir);
    while (true) {
      if (path.basename(cur) === 'sidecar_data') {
        const candidate = path.dirname(cur);
        if (hasBrainDir(candidate)) {
          return candidate;
        }
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  return null;
}

/**
 * Resolves the sidecar's writable data directory.
 * Precedence: `options.dataDir` → `AGY_REVIEW_BOARD_DATA_DIR` →
 * `ANTIGRAVITY_EXECUTABLE_DATA_DIR` →
 * `~/.gemini/antigravity/sidecar_data/agy-review-board/review/data`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ dataDir?: string }} [options]
 * @returns {string}
 */
export function resolveDataDir(env = process.env, { dataDir } = {}) {
  for (const candidate of [
    dataDir,
    env?.AGY_REVIEW_BOARD_DATA_DIR,
    env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
  ]) {
    if (typeof candidate === 'string' && candidate.length > 0 && !candidate.includes('\0')) {
      return path.resolve(candidate);
    }
  }
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'agy-review-board',
    'review',
    'data',
  );
}

/**
 * Converts a `file://` URI or existing absolute filesystem path into a filesystem path.
 * Rejects invalid or non-file schemes.
 *
 * @param {string} uri
 * @returns {string | null}
 */
export function workspaceUriToPath(uri) {
  if (typeof uri !== 'string' || uri.length === 0 || uri.includes('\0')) {
    return null;
  }
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(uri)) {
    try {
      if (fs.existsSync(uri)) {
        return path.resolve(uri);
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Produces a deterministic, collision-free key for a `(repoRoot, branch)` pair.
 *
 * @param {string} repoRoot
 * @param {string} branch
 * @returns {{ repoHash: string, branchSlug: string, key: string }}
 */
export function normalizeRepoKey(repoRoot, branch) {
  const rawRepo = typeof repoRoot === 'string' ? repoRoot : '';
  const canonicalRepo = tryRealpath(rawRepo) ?? path.resolve(rawRepo);
  const repoHash = sha256Prefix(canonicalRepo, 12);

  const rawBranch = typeof branch === 'string' && branch.length > 0 ? branch : 'HEAD';
  const branchHash = sha256Prefix(rawBranch, 6);
  const sanitized = rawBranch
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  const stem = sanitized || 'branch';
  const branchSlug = `${stem}-${branchHash}`;

  return {
    repoHash,
    branchSlug,
    key: `${repoHash}-${branchSlug}`,
  };
}

/**
 * Safely resolves a relative path strictly inside `<appDataDir>/brain/<conversationId>`.
 * Throws an Error with `code = 'EACCES_PATH'` on invalid conversation IDs, escapes, or symlink breakouts.
 *
 * @param {string} appDataDir
 * @param {string} conversationId
 * @param {string} relPath
 * @returns {string}
 */
export function resolveBrainFile(appDataDir, conversationId, relPath) {
  if (!isValidConversationId(conversationId)) {
    throw makePathAccessError('Invalid conversationId');
  }
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\0')) {
    throw makePathAccessError('Invalid relative brain path');
  }
  if (path.isAbsolute(relPath)) {
    throw makePathAccessError('Brain file path must be relative');
  }

  const realBrainDir = resolveCanonicalBrainConvDir(appDataDir, conversationId);
  if (!realBrainDir) {
    throw makePathAccessError('Conversation brain directory does not exist or is inaccessible');
  }

  const candidate = path.resolve(realBrainDir, relPath);
  const realTarget = resolveRealTarget(candidate);
  if (!isWithinRoot(realTarget, realBrainDir)) {
    throw makePathAccessError('Brain file path escapes conversation directory');
  }
  return realTarget;
}

/**
 * Creates a path-containment guard bound to workspace roots, an optional conversation brain dir,
 * and verified live worktree roots.
 *
 * @param {{
 *   workspaceRoots?: string[],
 *   appDataDir?: string | null,
 *   conversationId?: string | null,
 *   worktreeRoots?: string[],
 * }} [options]
 */
export function createPathGuard({
  workspaceRoots = [],
  appDataDir = null,
  conversationId = null,
  worktreeRoots = [],
} = {}) {
  const realWorkspaceRoots = workspaceRoots.map((p) => tryRealpath(p)).filter(Boolean);
  const realWorktreeRoots = worktreeRoots.map((p) => tryRealpath(p)).filter(Boolean);
  const realBrainRoot =
    appDataDir && conversationId ? resolveCanonicalBrainConvDir(appDataDir, conversationId) : null;

  function rootsForScope(scope) {
    if (!ALLOWED_SCOPES.has(scope)) {
      throw makePathAccessError(`Unknown path guard scope: ${scope}`);
    }
    if (scope === 'workspace') return realWorkspaceRoots;
    if (scope === 'worktree') return realWorktreeRoots;
    if (scope === 'brain') return realBrainRoot ? [realBrainRoot] : [];
    const all = [...realWorkspaceRoots, ...realWorktreeRoots];
    if (realBrainRoot) all.push(realBrainRoot);
    return all;
  }

  return {
    assertAllowedPath(targetPath, scope = 'any') {
      if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
        throw makePathAccessError('Invalid target path');
      }
      if (!path.isAbsolute(targetPath)) {
        throw makePathAccessError('Target path must be absolute');
      }
      const allowedRoots = rootsForScope(scope);
      if (allowedRoots.length === 0) {
        throw makePathAccessError(`No allowed roots configured for scope '${scope}'`);
      }
      const realTarget = resolveRealTarget(path.resolve(targetPath));
      for (const root of allowedRoots) {
        if (isWithinRoot(realTarget, root)) {
          return realTarget;
        }
      }
      throw makePathAccessError(`Path is outside allowed roots for scope '${scope}'`);
    },

    resolveBrainFile(relPath) {
      return resolveBrainFile(appDataDir, conversationId, relPath);
    },
  };
}
