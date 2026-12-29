import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Resolve default AGY configuration directories, allowing env overrides.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ projectsDir: string, worktreesDir: string, antigravityDir: string }}
 */
export function getDefaultConfigPaths(env = process.env) {
  const home = os.homedir();
  return {
    projectsDir: env.AGY_PROJECTS_DIR || path.join(home, '.gemini', 'config', 'projects'),
    worktreesDir: env.AGY_WORKTREES_DIR || path.join(home, '.gemini', 'antigravity', 'worktrees'),
    antigravityDir: env.AGY_ANTIGRAVITY_DIR || path.join(home, '.gemini', 'antigravity'),
  };
}

/**
 * Convert a file:// URI into a filesystem path, returning null for non-file URIs.
 * @param {string} uri
 * @returns {string | null}
 */
export function fileUriToPath(uri) {
  if (typeof uri !== 'string' || !uri) {
    return null;
  }
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'file:') {
      return null;
    }
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

/**
 * Convert a filesystem path into a canonical file:// URI.
 * @param {string} fsPath
 * @returns {string}
 */
export function pathToFileUri(fsPath) {
  return pathToFileURL(path.resolve(fsPath)).href;
}

/**
 * Resolve realpath if target exists on disk; return null on non-string, empty, or error.
 * @param {string | null | undefined} targetPath
 * @returns {Promise<string | null>}
 */
export async function tryRealpath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') {
    return null;
  }
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return null;
  }
}

/**
 * Resolve realpath if target exists on disk; otherwise fall back to path.resolve(targetPath).
 * @param {string} targetPath
 * @returns {Promise<string>}
 */
export async function resolveRealOrResolved(targetPath) {
  return (await tryRealpath(targetPath)) ?? path.resolve(targetPath);
}

/**
 * Resolve the realpath of targetPath or its deepest existing ancestor.
 * Fails closed (returns null) on dangling symlinks or unresolvable ancestors.
 * @param {string} targetPath
 * @returns {string | null}
 */
function resolveTargetRealpath(targetPath) {
  let current = path.resolve(targetPath);
  const trailing = [];

  while (true) {
    try {
      const realAncestor = fs.realpathSync(current);
      return trailing.length > 0 ? path.join(realAncestor, ...trailing) : realAncestor;
    } catch (err) {
      // Do not walk past a dangling symlink; fail closed so symlink escapes cannot hide behind ENOENT.
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          return null;
        }
      } catch {
        // Segment does not exist on disk yet.
      }

      if (err?.code !== 'ENOENT') {
        return null;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve the realpath of targetPath or its deepest existing ancestor asynchronously.
 * Fails closed (returns null) on dangling symlinks or unresolvable ancestors.
 * @param {string} targetPath
 * @returns {Promise<string | null>}
 */
async function resolveTargetRealpathAsync(targetPath) {
  let current = path.resolve(targetPath);
  const trailing = [];

  while (true) {
    try {
      const realAncestor = await fs.promises.realpath(current);
      return trailing.length > 0 ? path.join(realAncestor, ...trailing) : realAncestor;
    } catch (err) {
      // Do not walk past a dangling symlink; fail closed so symlink escapes cannot hide behind ENOENT.
      try {
        if ((await fs.promises.lstat(current)).isSymbolicLink()) {
          return null;
        }
      } catch {
        // Segment does not exist on disk yet.
      }

      if (err?.code !== 'ENOENT') {
        return null;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Check strict containment of resolvedTarget inside resolvedRoot.
 * @param {string | null} resolvedTarget
 * @param {string | null} resolvedRoot
 * @returns {string | null}
 */
function checkStrictContainment(resolvedTarget, resolvedRoot) {
  if (!resolvedTarget || !resolvedRoot || resolvedTarget === resolvedRoot) {
    return null;
  }
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return resolvedTarget.startsWith(rootPrefix) ? resolvedTarget : null;
}

/**
 * Resolve and validate targetPath containment within rootDir synchronously.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {string | null}
 */
function resolveContainedPathSync(targetPath, rootDir, options) {
  if (typeof targetPath !== 'string' || !targetPath) {
    return null;
  }

  let resolvedRoot;
  if (options && Object.hasOwn(options, 'rootRealpath') && options.rootRealpath !== undefined) {
    if (typeof options.rootRealpath !== 'string' || !options.rootRealpath) {
      return null;
    }
    resolvedRoot = path.resolve(options.rootRealpath);
  } else {
    if (typeof rootDir !== 'string' || !rootDir) {
      return null;
    }
    try {
      resolvedRoot = fs.realpathSync(path.resolve(rootDir));
    } catch {
      return null;
    }
  }

  const resolvedTarget = resolveTargetRealpath(targetPath);
  return checkStrictContainment(resolvedTarget, resolvedRoot);
}

/**
 * Resolve and validate targetPath containment within rootDir asynchronously.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {Promise<string | null>}
 */
async function resolveContainedPathAsync(targetPath, rootDir, options) {
  if (typeof targetPath !== 'string' || !targetPath) {
    return null;
  }

  let resolvedRoot;
  if (options && Object.hasOwn(options, 'rootRealpath') && options.rootRealpath !== undefined) {
    if (typeof options.rootRealpath !== 'string' || !options.rootRealpath) {
      return null;
    }
    resolvedRoot = path.resolve(options.rootRealpath);
  } else {
    if (typeof rootDir !== 'string' || !rootDir) {
      return null;
    }
    try {
      resolvedRoot = await fs.promises.realpath(path.resolve(rootDir));
    } catch {
      return null;
    }
  }

  const resolvedTarget = await resolveTargetRealpathAsync(targetPath);
  return checkStrictContainment(resolvedTarget, resolvedRoot);
}

/**
 * Check whether targetPath is strictly contained inside rootDir after realpath resolution.
 * Rejects rootDir itself, prefix collisions (e.g. /worktrees-other), and symlink escapes.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {boolean}
 */
export function isPathContained(targetPath, rootDir, options) {
  return resolveContainedPathSync(targetPath, rootDir, options) !== null;
}

/**
 * Assert that targetPath is strictly contained within rootDir and return its resolved path.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {string}
 */
export function assertSafeContainedPath(targetPath, rootDir, options) {
  const resolvedTarget = resolveContainedPathSync(targetPath, rootDir, options);
  if (!resolvedTarget) {
    const err = new Error(`Path is outside containment root: ${targetPath}`);
    err.code = 'PATH_OUTSIDE_ROOT';
    throw err;
  }
  return resolvedTarget;
}

/**
 * Asynchronously check whether targetPath is strictly contained inside rootDir after realpath resolution.
 * Rejects rootDir itself, prefix collisions (e.g. /worktrees-other), and symlink escapes.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {Promise<boolean>}
 */
export async function isPathContainedAsync(targetPath, rootDir, options) {
  return (await resolveContainedPathAsync(targetPath, rootDir, options)) !== null;
}

/**
 * Asynchronously assert that targetPath is strictly contained within rootDir and return its resolved path.
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {Promise<string>}
 */
export async function assertSafeContainedPathAsync(targetPath, rootDir, options) {
  const resolvedTarget = await resolveContainedPathAsync(targetPath, rootDir, options);
  if (!resolvedTarget) {
    const err = new Error(`Path is outside containment root: ${targetPath}`);
    err.code = 'PATH_OUTSIDE_ROOT';
    throw err;
  }
  return resolvedTarget;
}
