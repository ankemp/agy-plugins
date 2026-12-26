import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectWorktree } from './git-worktree.mjs';

export const IGNORED_WORKTREE_ENTRIES = new Set(['.DS_Store', '.pnpm-store']);
export const BACKUP_FILE_RE = /\.json\.bak\.[^/\\]+$/;

async function safeReaddir(dirPath) {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return [];
    }
    throw err;
  }
}

async function tryRealpath(targetPath) {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Scan projectsDir for `.json.bak.<timestamp>` backup files.
 * @param {string} projectsDir
 * @param {{ includeDetails?: boolean }} [options]
 * @returns {Promise<{
 *   items: Array<{ name: string, path: string, sizeBytes: number, mtimeMs: number }>,
 *   count: number,
 * }>}
 */
async function scanBackupFiles(projectsDir, { includeDetails = true } = {}) {
  const entries = await safeReaddir(projectsDir);
  const backups = [];
  let count = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !BACKUP_FILE_RE.test(entry.name)) {
      continue;
    }
    if (!includeDetails) {
      count += 1;
      continue;
    }
    const filePath = path.join(projectsDir, entry.name);
    try {
      const stat = await fs.stat(filePath);
      backups.push({
        name: entry.name,
        path: filePath,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      });
      count += 1;
    } catch {
      // Ignore files deleted concurrently during scan.
    }
  }

  if (includeDetails) {
    backups.sort((a, b) => a.name.localeCompare(b.name));
  }
  return { items: backups, count };
}

/**
 * Scan projectsDir and worktreesDir for backup files, empty directories, and unreferenced worktrees.
 * Ignores `.DS_Store` and `.pnpm-store`, and never follows symlinks outside containment.
 *
 * When `includeDetails` is `false`, classifies and counts items using filesystem entries only
 * without invoking `inspectWorktree` (avoiding git subprocesses on unreferenced worktrees).
 *
 * @param {{
 *   projectsDir: string,
 *   worktreesDir: string,
 *   referencedWorktreePaths?: Set<string>,
 *   projectRepos?: Array<{ fsPath: string | null, defaultBranch: string | null }>,
 *   includeDetails?: boolean,
 *   inspectWorktreeFn?: typeof inspectWorktree,
 * }} params
 * @returns {Promise<{
 *   unreferencedWorktrees: Array<Record<string, unknown>>,
 *   backupFiles: Array<{ name: string, path: string, sizeBytes: number, mtimeMs: number }>,
 *   emptyDirs: Array<{ name: string, path: string }>,
 *   counts?: {
 *     unreferencedWorktrees: number,
 *     backupFiles: number,
 *     emptyDirs: number,
 *     total: number,
 *   },
 * }>}
 */
export async function scanCruft({
  projectsDir,
  worktreesDir,
  referencedWorktreePaths = new Set(),
  projectRepos = [],
  includeDetails = true,
  inspectWorktreeFn = inspectWorktree,
}) {
  const referenced = referencedWorktreePaths instanceof Set ? referencedWorktreePaths : new Set();
  const [backupResult, topEntries] = await Promise.all([
    scanBackupFiles(projectsDir, { includeDetails }),
    safeReaddir(worktreesDir),
  ]);

  const emptyDirs = [];
  const unreferencedWorktrees = [];
  let emptyDirCount = 0;
  let unreferencedWorktreeCount = 0;

  for (const entry of topEntries) {
    if (!entry.isDirectory() || IGNORED_WORKTREE_ENTRIES.has(entry.name)) {
      continue;
    }

    const topPath = path.join(worktreesDir, entry.name);
    const topChildren = await safeReaddir(topPath);
    const nonDsChildren = topChildren.filter((child) => child.name !== '.DS_Store');

    if (nonDsChildren.length === 0) {
      emptyDirCount += 1;
      if (includeDetails) {
        emptyDirs.push({ name: entry.name, path: topPath });
      }
      continue;
    }

    for (const child of nonDsChildren) {
      if (!child.isDirectory()) {
        continue;
      }

      const envPath = path.join(topPath, child.name);
      const [envRealPath, envResolvedPath] = await Promise.all([
        tryRealpath(envPath),
        Promise.resolve(path.resolve(envPath)),
      ]);

      if (referenced.has(envRealPath) || referenced.has(envResolvedPath)) {
        continue;
      }

      const envChildren = await safeReaddir(envPath);
      const envNonDs = envChildren.filter((c) => c.name !== '.DS_Store');

      if (envNonDs.length === 0) {
        emptyDirCount += 1;
        if (includeDetails) {
          emptyDirs.push({ name: `${entry.name}/${child.name}`, path: envPath });
        }
        continue;
      }

      unreferencedWorktreeCount += 1;
      if (includeDetails) {
        const status = await inspectWorktreeFn(envPath, { worktreesDir, projectRepos });
        unreferencedWorktrees.push({
          ...status,
          repoDirName: entry.name,
          envDirName: child.name,
        });
      }
    }
  }

  if (!includeDetails) {
    return {
      unreferencedWorktrees: [],
      backupFiles: [],
      emptyDirs: [],
      counts: {
        unreferencedWorktrees: unreferencedWorktreeCount,
        backupFiles: backupResult.count,
        emptyDirs: emptyDirCount,
        total: unreferencedWorktreeCount + backupResult.count + emptyDirCount,
      },
    };
  }

  emptyDirs.sort((a, b) => a.name.localeCompare(b.name));
  unreferencedWorktrees.sort(
    (a, b) =>
      String(a.repoDirName).localeCompare(String(b.repoDirName)) ||
      String(a.envDirName).localeCompare(String(b.envDirName)),
  );

  return {
    unreferencedWorktrees,
    backupFiles: backupResult.items,
    emptyDirs,
  };
}
