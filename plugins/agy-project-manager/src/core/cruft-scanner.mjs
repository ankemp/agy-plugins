import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectWorktree, createRepoPathIndex, isRepoPathIndex } from './git-worktree.mjs';

export const IGNORED_WORKTREE_ENTRIES = new Set(['.DS_Store', '.pnpm-store']);
export const BACKUP_FILE_RE = /\.json\.bak\.[^/\\]+$/;
export const DEFAULT_SCAN_CONCURRENCY = 8;

function normalizeConcurrency(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return DEFAULT_SCAN_CONCURRENCY;
}

async function mapWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) {
    return [];
  }

  const limit = Math.min(normalizeConcurrency(concurrency), items.length);
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) {
        return;
      }
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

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
 * @param {{ includeDetails?: boolean, concurrency?: number }} [options]
 * @returns {Promise<{
 *   items: Array<{ name: string, path: string, sizeBytes: number, mtimeMs: number }>,
 *   count: number,
 * }>}
 */
async function scanBackupFiles(
  projectsDir,
  { includeDetails = true, concurrency = DEFAULT_SCAN_CONCURRENCY } = {},
) {
  const entries = await safeReaddir(projectsDir);
  const matchingEntries = entries.filter(
    (entry) => entry.isFile() && BACKUP_FILE_RE.test(entry.name),
  );

  if (!includeDetails) {
    return { items: [], count: matchingEntries.length };
  }

  const stats = await mapWithConcurrency(matchingEntries, concurrency, async (entry) => {
    const filePath = path.join(projectsDir, entry.name);
    try {
      const stat = await fs.stat(filePath);
      return {
        name: entry.name,
        path: filePath,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    } catch {
      // Ignore files deleted concurrently during scan.
      return null;
    }
  });

  const backups = stats.filter(Boolean);
  backups.sort((a, b) => a.name.localeCompare(b.name));
  return { items: backups, count: backups.length };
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
 *   repoPathIndex?: Awaited<ReturnType<typeof createRepoPathIndex>> | null,
 *   concurrency?: number,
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
  repoPathIndex = null,
  concurrency = DEFAULT_SCAN_CONCURRENCY,
  includeDetails = true,
  inspectWorktreeFn = inspectWorktree,
}) {
  const limit = normalizeConcurrency(concurrency);
  const referenced = referencedWorktreePaths instanceof Set ? referencedWorktreePaths : new Set();
  const [backupResult, topEntries] = await Promise.all([
    scanBackupFiles(projectsDir, { includeDetails, concurrency: limit }),
    safeReaddir(worktreesDir),
  ]);

  const emptyDirs = [];
  const repoDirs = topEntries.filter(
    (entry) => entry.isDirectory() && !IGNORED_WORKTREE_ENTRIES.has(entry.name),
  );

  const topResults = await mapWithConcurrency(repoDirs, limit, async (entry) => {
    const topPath = path.join(worktreesDir, entry.name);
    const topChildren = await safeReaddir(topPath);
    const nonDsChildren = topChildren.filter((child) => child.name !== '.DS_Store');

    if (nonDsChildren.length === 0) {
      return {
        emptyDir: { name: entry.name, path: topPath },
        childDirs: [],
      };
    }

    const childDirs = nonDsChildren
      .filter((child) => child.isDirectory())
      .map((child) => ({
        repoDirName: entry.name,
        envDirName: child.name,
        envPath: path.join(topPath, child.name),
      }));

    return { emptyDir: null, childDirs };
  });

  const candidateChildren = [];
  for (const result of topResults) {
    if (result.emptyDir) {
      emptyDirs.push(result.emptyDir);
    }
    for (const childDir of result.childDirs) {
      candidateChildren.push(childDir);
    }
  }

  const childClassifications = await mapWithConcurrency(
    candidateChildren,
    limit,
    async ({ repoDirName, envDirName, envPath }) => {
      const [envRealPath, envResolvedPath] = await Promise.all([
        tryRealpath(envPath),
        Promise.resolve(path.resolve(envPath)),
      ]);

      if (referenced.has(envRealPath) || referenced.has(envResolvedPath)) {
        return null;
      }

      const envChildren = await safeReaddir(envPath);
      const envNonDs = envChildren.filter((c) => c.name !== '.DS_Store');

      if (envNonDs.length === 0) {
        return {
          type: 'empty',
          emptyDir: { name: `${repoDirName}/${envDirName}`, path: envPath },
        };
      }

      return {
        type: 'worktree',
        repoDirName,
        envDirName,
        envPath,
      };
    },
  );

  const worktreeCandidates = [];
  for (const classification of childClassifications) {
    if (!classification) {
      continue;
    }
    if (classification.type === 'empty') {
      emptyDirs.push(classification.emptyDir);
    } else {
      worktreeCandidates.push(classification);
    }
  }

  if (!includeDetails) {
    return {
      unreferencedWorktrees: [],
      backupFiles: [],
      emptyDirs: [],
      counts: {
        unreferencedWorktrees: worktreeCandidates.length,
        backupFiles: backupResult.count,
        emptyDirs: emptyDirs.length,
        total: worktreeCandidates.length + backupResult.count + emptyDirs.length,
      },
    };
  }

  const resolvedRepoPathIndex =
    worktreeCandidates.length > 0
      ? isRepoPathIndex(repoPathIndex)
        ? repoPathIndex
        : await createRepoPathIndex(projectRepos)
      : null;

  const unreferencedWorktrees = await mapWithConcurrency(
    worktreeCandidates,
    limit,
    async ({ repoDirName, envDirName, envPath }) => {
      const status = await inspectWorktreeFn(envPath, {
        worktreesDir,
        projectRepos,
        repoPathIndex: resolvedRepoPathIndex,
      });
      return {
        ...status,
        repoDirName,
        envDirName,
      };
    },
  );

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
