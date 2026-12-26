import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { isPathContained } from './paths.mjs';

const execFile = promisify(execFileCb);
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

export const DEFAULT_GIT_CONCURRENCY = 8;
export const PROTECTED_BRANCHES = new Set(['main', 'master']);

let maxGitConcurrency = DEFAULT_GIT_CONCURRENCY;
let activeGitCalls = 0;
const gitWaitQueue = [];

function normalizeGitConcurrency(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return DEFAULT_GIT_CONCURRENCY;
}

function drainGitQueue() {
  while (activeGitCalls < maxGitConcurrency && gitWaitQueue.length > 0) {
    activeGitCalls += 1;
    const next = gitWaitQueue.shift();
    next();
  }
}

function acquireGitSlot() {
  if (activeGitCalls < maxGitConcurrency) {
    activeGitCalls += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    gitWaitQueue.push(resolve);
  });
}

function releaseGitSlot() {
  activeGitCalls = Math.max(0, activeGitCalls - 1);
  drainGitQueue();
}

/**
 * Get the current global maximum concurrent git subprocess limit.
 * @returns {number}
 */
export function getGitConcurrency() {
  return maxGitConcurrency;
}

/**
 * Set the global maximum concurrent git subprocess limit.
 * Invalid values fall back to DEFAULT_GIT_CONCURRENCY.
 * @param {number} limit
 * @returns {number}
 */
export function setGitConcurrency(limit) {
  maxGitConcurrency = normalizeGitConcurrency(limit);
  drainGitQueue();
  return maxGitConcurrency;
}

/**
 * Resolve realpath if target exists on disk; otherwise return null.
 * @param {string | null | undefined} targetPath
 * @returns {Promise<string | null>}
 */
async function tryRealpath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') {
    return null;
  }
  try {
    return await fs.realpath(targetPath);
  } catch {
    return null;
  }
}

/**
 * Run git with argument array (no shell interpolation).
 * @param {string[]} args
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
async function runGit(args) {
  await acquireGitSlot();
  try {
    return await execFile('git', args, {
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
    });
  } finally {
    releaseGitSlot();
  }
}

const REPO_PATH_INDEX_TAG = Symbol('RepoPathIndex');

/**
 * Check whether a value is an immutable repository path lookup index created by `createRepoPathIndex`.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRepoPathIndex(value) {
  return Boolean(value && typeof value === 'object' && value[REPO_PATH_INDEX_TAG] === true);
}

/**
 * Pre-index registered repository paths once per state load or cruft scan into an immutable lookup index.
 * Resolves each unique `fsPath` at most once with `tryRealpath` and `path.resolve` while preserving
 * first-match precedence for both path-based defaultBranch lookups and basename-based missing-worktree lookups.
 *
 * @param {Array<{ fsPath: string | null, defaultBranch: string | null }> | ReturnType<typeof createRepoPathIndex>} [projectRepos]
 * @param {{ realpathCache?: Map<string, string | null> }} [options]
 * @returns {Promise<{
 *   readonly size: number,
 *   getDefaultBranch: (repoRealPath: string | null | undefined) => string | null,
 *   getByBasename: (baseName: string | null | undefined) => { readonly parentRepoPath: string | null, readonly defaultBranch: string | null } | null,
 * }>}
 */
export async function createRepoPathIndex(projectRepos = [], options = {}) {
  if (isRepoPathIndex(projectRepos)) {
    return projectRepos;
  }

  const repos = Array.isArray(projectRepos) ? projectRepos : [];
  const realpathCache = options?.realpathCache instanceof Map ? options.realpathCache : null;

  const uniqueFsPathsToResolve = [];
  const seenFsPaths = new Set();
  for (const repo of repos) {
    if (repo?.fsPath && typeof repo.fsPath === 'string' && !seenFsPaths.has(repo.fsPath)) {
      seenFsPaths.add(repo.fsPath);
      if (!realpathCache?.has(repo.fsPath)) {
        uniqueFsPathsToResolve.push(repo.fsPath);
      }
    }
  }

  const resolvedMap = realpathCache ?? new Map();
  if (uniqueFsPathsToResolve.length > 0) {
    const resolvedEntries = await Promise.all(
      uniqueFsPathsToResolve.map(async (fsPath) => [fsPath, await tryRealpath(fsPath)]),
    );
    for (const [fsPath, realPath] of resolvedEntries) {
      resolvedMap.set(fsPath, realPath);
    }
  }

  const defaultBranchByPath = new Map();
  const byBasename = new Map();

  for (const repo of repos) {
    if (!repo?.fsPath || typeof repo.fsPath !== 'string') {
      continue;
    }

    const resolvedPath = path.resolve(repo.fsPath);
    const realPath = resolvedMap.get(repo.fsPath) ?? null;
    const defaultBranch = repo.defaultBranch ?? null;

    if (realPath && !defaultBranchByPath.has(realPath)) {
      defaultBranchByPath.set(realPath, defaultBranch);
    }
    if (!defaultBranchByPath.has(resolvedPath)) {
      defaultBranchByPath.set(resolvedPath, defaultBranch);
    }

    const baseName = path.basename(repo.fsPath);
    if (baseName && !byBasename.has(baseName)) {
      byBasename.set(baseName, Object.freeze({ parentRepoPath: realPath, defaultBranch }));
    }
  }

  return Object.freeze({
    [REPO_PATH_INDEX_TAG]: true,
    size: seenFsPaths.size,
    getDefaultBranch(repoRealPath) {
      if (!repoRealPath || typeof repoRealPath !== 'string') {
        return null;
      }
      return defaultBranchByPath.has(repoRealPath) ? defaultBranchByPath.get(repoRealPath) : null;
    },
    getByBasename(baseName) {
      if (!baseName || typeof baseName !== 'string') {
        return null;
      }
      return byBasename.get(baseName) ?? null;
    },
  });
}

/**
 * Find a matching project repo entry by realpath (or resolved path) to retrieve defaultBranch.
 * @param {string} repoRealPath
 * @param {Array<{ fsPath: string | null, defaultBranch: string | null }>} projectRepos
 * @returns {Promise<string | null>}
 */
async function findDefaultBranchForRepo(repoRealPath, projectRepos) {
  for (const repo of projectRepos) {
    if (!repo?.fsPath) continue;
    const candidateReal = await tryRealpath(repo.fsPath);
    if (candidateReal === repoRealPath || path.resolve(repo.fsPath) === repoRealPath) {
      return repo.defaultBranch ?? null;
    }
  }
  return null;
}

/**
 * Resolve the parent repository path and defaultBranch for a git worktree.
 * Reads `<worktreePath>/.git` (`gitdir: ...`) when present, verifying it points to a
 * `.../worktrees/<name>` directory, walking up 3 levels for standard `.git` repos or
 * 2 levels for bare repos, and verifying `HEAD` exists in the parent repo.
 * Falls back to matching `projectRepos` by parent directory basename when missing on disk.
 *
 * @param {string} worktreePath
 * @param {Array<{ fsPath: string | null, defaultBranch: string | null }> | Awaited<ReturnType<typeof createRepoPathIndex>>} [projectRepos]
 * @returns {Promise<{ parentRepoPath: string | null, defaultBranch: string | null }>}
 */
export async function resolveParentRepo(worktreePath, projectRepos = []) {
  const repoIndex = isRepoPathIndex(projectRepos) ? projectRepos : null;
  const repos = repoIndex ? [] : Array.isArray(projectRepos) ? projectRepos : [];

  let worktreeStat;
  try {
    worktreeStat = await fs.stat(worktreePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      const parentDirName = path.basename(path.dirname(path.resolve(worktreePath)));
      if (repoIndex) {
        const matched = repoIndex.getByBasename(parentDirName);
        if (!matched) {
          return { parentRepoPath: null, defaultBranch: null };
        }
        return {
          parentRepoPath: matched.parentRepoPath,
          defaultBranch: matched.defaultBranch,
        };
      }
      const matched = repos.find(
        (repo) => repo?.fsPath && path.basename(repo.fsPath) === parentDirName,
      );
      if (!matched) {
        return { parentRepoPath: null, defaultBranch: null };
      }
      const matchedRealPath = await tryRealpath(matched.fsPath);
      return {
        parentRepoPath: matchedRealPath,
        defaultBranch: matched.defaultBranch ?? null,
      };
    }
    return { parentRepoPath: null, defaultBranch: null };
  }

  if (!worktreeStat.isDirectory()) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const dotGitPath = path.join(worktreePath, '.git');
  let dotGitStat;
  try {
    dotGitStat = await fs.lstat(dotGitPath);
  } catch {
    return { parentRepoPath: null, defaultBranch: null };
  }

  if (!dotGitStat.isFile()) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  let content;
  try {
    content = await fs.readFile(dotGitPath, 'utf8');
  } catch {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const match = content.match(/^gitdir:\s*(.+)$/m);
  if (!match) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const rawGitDir = match[1].trim();
  if (!rawGitDir) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const resolvedGitDir = path.isAbsolute(rawGitDir)
    ? path.resolve(rawGitDir)
    : path.resolve(worktreePath, rawGitDir);

  try {
    await fs.access(resolvedGitDir);
  } catch {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const worktreesParentDir = path.dirname(resolvedGitDir);
  if (path.basename(worktreesParentDir) !== 'worktrees') {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const gitCommonDir = path.dirname(worktreesParentDir);
  const isStandardRepo = path.basename(gitCommonDir) === '.git';
  const parentCandidate = isStandardRepo
    ? path.resolve(resolvedGitDir, '..', '..', '..')
    : path.resolve(resolvedGitDir, '..', '..');

  const parentRepoPath = await tryRealpath(parentCandidate);
  if (!parentRepoPath) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const headCandidates = isStandardRepo
    ? [path.join(parentRepoPath, '.git', 'HEAD'), path.join(parentRepoPath, 'HEAD')]
    : [path.join(parentRepoPath, 'HEAD'), path.join(parentRepoPath, '.git', 'HEAD')];

  let hasHead = false;
  for (const headPath of headCandidates) {
    try {
      await fs.access(headPath);
      hasHead = true;
      break;
    } catch {
      // Try next candidate
    }
  }
  if (!hasHead) {
    return { parentRepoPath: null, defaultBranch: null };
  }

  const defaultBranch = repoIndex
    ? repoIndex.getDefaultBranch(parentRepoPath)
    : await findDefaultBranchForRepo(parentRepoPath, repos);
  return { parentRepoPath, defaultBranch };
}

/**
 * Parse `git status --porcelain=v2 --branch` stdout.
 * @param {string} stdout
 */
function parseGitStatusPorcelainV2(stdout) {
  let branch = null;
  let isDetached = false;
  let hasUpstream = false;
  let aheadCount = 0;
  let behindCount = 0;
  let modifiedCount = 0;
  let untrackedCount = 0;
  let isInitial = false;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      if (line.slice('# branch.oid '.length).trim() === '(initial)') {
        isInitial = true;
      }
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      if (head === '(detached)') {
        isDetached = true;
        branch = null;
      } else {
        isDetached = false;
        branch = head;
      }
    } else if (line.startsWith('# branch.upstream ')) {
      hasUpstream = true;
    } else if (line.startsWith('# branch.ab ')) {
      const abMatch = line.match(/\+(\d+)\s+-(\d+)/);
      if (abMatch) {
        aheadCount = Number(abMatch[1]);
        behindCount = Number(abMatch[2]);
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      modifiedCount += 1;
    } else if (line.startsWith('? ')) {
      untrackedCount += 1;
    }
  }

  return {
    branch,
    isDetached,
    hasUpstream,
    aheadCount,
    behindCount,
    modifiedCount,
    untrackedCount,
    isInitial,
  };
}

/**
 * Build a default WorktreeStatus object for a given state and overrides.
 * @param {string} resolvedPath
 * @param {boolean} inContainment
 * @param {'clean' | 'dirty' | 'unpushed' | 'missing' | 'non-git' | 'error'} state
 * @param {Partial<Record<string, unknown>>} [overrides]
 */
function buildStatus(resolvedPath, inContainment, state, overrides = {}) {
  return {
    path: resolvedPath,
    exists: true,
    inContainment,
    state,
    branch: null,
    isDetached: false,
    isProtectedBranch: false,
    modifiedCount: 0,
    untrackedCount: 0,
    aheadCount: 0,
    behindCount: 0,
    hasUpstream: false,
    parentRepoPath: null,
    defaultBranch: null,
    ...overrides,
  };
}

/**
 * Inspect a worktree path and classify its git/filesystem status.
 * @param {string} worktreePath
 * @param {{
 *   worktreesDir: string,
 *   projectRepos?: Array<{ fsPath: string | null, defaultBranch: string | null }> | Awaited<ReturnType<typeof createRepoPathIndex>>,
 *   repoPathIndex?: Awaited<ReturnType<typeof createRepoPathIndex>> | null,
 * }} [options]
 */
export async function inspectWorktree(worktreePath, options = {}) {
  const { worktreesDir = '', projectRepos = [], repoPathIndex = null } = options;
  const repoLookup = isRepoPathIndex(repoPathIndex) ? repoPathIndex : projectRepos;
  const resolvedPath = path.resolve(worktreePath);
  const inContainment = Boolean(worktreesDir && isPathContained(resolvedPath, worktreesDir));

  let stat;
  try {
    stat = await fs.stat(resolvedPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      const { parentRepoPath, defaultBranch } = await resolveParentRepo(resolvedPath, repoLookup);
      return buildStatus(resolvedPath, inContainment, 'missing', {
        exists: false,
        parentRepoPath,
        defaultBranch,
      });
    }

    return buildStatus(resolvedPath, inContainment, 'error', {
      exists: false,
      error: err?.message || 'Failed to stat worktree path',
    });
  }

  if (!stat.isDirectory()) {
    return buildStatus(resolvedPath, inContainment, 'non-git');
  }

  // Require an explicit .git entry inside worktreePath so parent git repos are never matched accidentally.
  try {
    await fs.lstat(path.join(resolvedPath, '.git'));
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return buildStatus(resolvedPath, inContainment, 'non-git');
    }
  }

  const [parentInfo, statusResult] = await Promise.all([
    resolveParentRepo(resolvedPath, repoLookup),
    runGit(['-C', resolvedPath, 'status', '--porcelain=v2', '--branch']).then(
      ({ stdout }) => ({ ok: true, stdout }),
      (err) => ({ ok: false, err }),
    ),
  ]);
  const { parentRepoPath, defaultBranch } = parentInfo;

  if (!statusResult.ok) {
    const errMsg = (
      statusResult.err?.stderr ||
      statusResult.err?.message ||
      'git status failed'
    ).trim();
    return buildStatus(resolvedPath, inContainment, 'error', {
      parentRepoPath,
      defaultBranch,
      error: errMsg,
    });
  }

  const statusStdout = statusResult.stdout;

  const parsed = parseGitStatusPorcelainV2(statusStdout);
  let aheadCount = parsed.aheadCount;

  if (!parsed.hasUpstream && !parsed.isInitial) {
    try {
      const { stdout: revStdout } = await runGit([
        '-C',
        resolvedPath,
        'rev-list',
        '--count',
        'HEAD',
        '--not',
        '--remotes',
      ]);
      const count = Number.parseInt(revStdout.trim(), 10);
      aheadCount = Number.isFinite(count) && count >= 0 ? count : 0;
    } catch {
      aheadCount = 0;
    }
  }

  const isProtectedBranch = Boolean(
    !parsed.isDetached &&
      parsed.branch &&
      (PROTECTED_BRANCHES.has(parsed.branch) || (defaultBranch && parsed.branch === defaultBranch)),
  );

  let state = 'clean';
  if (parsed.modifiedCount + parsed.untrackedCount > 0) {
    state = 'dirty';
  } else if (aheadCount > 0) {
    state = 'unpushed';
  }

  return buildStatus(resolvedPath, inContainment, state, {
    branch: parsed.branch,
    isDetached: parsed.isDetached,
    isProtectedBranch,
    modifiedCount: parsed.modifiedCount,
    untrackedCount: parsed.untrackedCount,
    aheadCount,
    behindCount: parsed.behindCount,
    hasUpstream: parsed.hasUpstream,
    parentRepoPath,
    defaultBranch,
  });
}

/**
 * Remove a git worktree via its parent repository.
 * @param {string} worktreePath
 * @param {{ parentRepoPath: string, force?: boolean }} options
 * @returns {Promise<{ removed: boolean, error?: string }>}
 */
export async function removeWorktree(worktreePath, options) {
  const { parentRepoPath, force = false } = options || {};
  if (!parentRepoPath) {
    return { removed: false, error: 'Missing parentRepoPath' };
  }
  try {
    await runGit([
      '-C',
      parentRepoPath,
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      worktreePath,
    ]);
    return { removed: true };
  } catch (err) {
    return {
      removed: false,
      error: (err?.stderr || err?.message || 'Failed to remove worktree').trim(),
    };
  }
}

/**
 * Prune stale worktree administrative metadata in a parent repository.
 * @param {string} parentRepoPath
 * @returns {Promise<{ pruned: boolean, error?: string }>}
 */
export async function pruneRepoWorktrees(parentRepoPath) {
  if (!parentRepoPath) {
    return { pruned: false, error: 'Missing parentRepoPath' };
  }
  try {
    await runGit(['-C', parentRepoPath, 'worktree', 'prune']);
    return { pruned: true };
  } catch (err) {
    return {
      pruned: false,
      error: (err?.stderr || err?.message || 'Failed to prune worktrees').trim(),
    };
  }
}

/**
 * Safely delete a local branch in parentRepoPath.
 * Never permits deleting `main`, `master`, `defaultBranch`, or detached HEAD.
 * Distinguishes `not fully merged` errors as `UNMERGED_BRANCH`.
 *
 * @param {string} parentRepoPath
 * @param {string} branch
 * @param {{ force?: boolean, defaultBranch?: string | null }} [options]
 * @returns {Promise<{ deleted: boolean, errorCode?: 'PROTECTED_BRANCH' | 'UNMERGED_BRANCH' | 'GIT_ERROR', message?: string }>}
 */
export async function deleteLocalBranch(parentRepoPath, branch, options = {}) {
  const { force = false, defaultBranch = null } = options;

  if (!branch || typeof branch !== 'string' || branch === '(detached)') {
    return {
      deleted: false,
      errorCode: 'PROTECTED_BRANCH',
      message: 'Cannot delete detached HEAD or empty branch name',
    };
  }

  if (PROTECTED_BRANCHES.has(branch) || (defaultBranch && branch === defaultBranch)) {
    return {
      deleted: false,
      errorCode: 'PROTECTED_BRANCH',
      message: `Cannot delete protected branch "${branch}"`,
    };
  }

  if (!parentRepoPath) {
    return {
      deleted: false,
      errorCode: 'GIT_ERROR',
      message: 'Missing parentRepoPath',
    };
  }

  try {
    await runGit(['-C', parentRepoPath, 'branch', force ? '-D' : '-d', '--', branch]);
    return { deleted: true };
  } catch (err) {
    const message = (err?.stderr || err?.message || 'Failed to delete branch').trim();
    if (/not fully merged/i.test(message)) {
      return {
        deleted: false,
        errorCode: 'UNMERGED_BRANCH',
        message,
      };
    }
    return {
      deleted: false,
      errorCode: 'GIT_ERROR',
      message,
    };
  }
}
