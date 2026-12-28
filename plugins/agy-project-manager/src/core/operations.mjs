import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fileUriToPath,
  assertSafeContainedPathAsync,
  resolveRealOrResolved,
  tryRealpath,
} from './paths.mjs';
import { mapPool } from './async-utils.mjs';
import {
  loadProjectsAndReferencedPaths,
  listUserProjects,
  listAllReferencedWorktreePaths,
  readProjectFile,
  atomicUpdateProjectEnvironments,
} from './projects-store.mjs';
import {
  DEFAULT_GIT_CONCURRENCY,
  buildStatus,
  createRepoPathIndex,
  isRepoPathIndex,
  inspectWorktree,
  removeWorktree,
  pruneRepoWorktrees,
  deleteLocalBranch,
} from './git-worktree.mjs';
import { scanCruft, IGNORED_WORKTREE_ENTRIES, BACKUP_FILE_RE } from './cruft-scanner.mjs';
import {
  createEmptyProjectConversationSummary,
  loadProjectConversations,
} from './conversations-store.mjs';
import { purgeArchivedConversations } from './conversations-purge.mjs';

export { purgeArchivedConversations };

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function buildProjectConversationPayload(rawConv) {
  if (!rawConv) {
    return createEmptyProjectConversationSummary();
  }
  return {
    totalCount: rawConv.totalCount,
    activeCount: rawConv.activeCount,
    archivedCount: rawConv.archivedCount,
    archivedBytes: rawConv.archivedBytes,
    lastUpdatedMs: rawConv.lastUpdatedMs,
    lastPromptedMs: rawConv.lastPromptedMs,
    archivedConversations: rawConv.archivedConversations.map(
      ({ archivedAtMs, diskBytes, isRunning }) => ({ archivedAtMs, diskBytes, isRunning }),
    ),
  };
}

function collectGitReposFromProject(project) {
  return (project.projectResources || []).filter((r) => r.type === 'git');
}

function collectAllGitRepos(projects) {
  return projects.flatMap((project) => collectGitReposFromProject(project));
}

function buildInvalidUriStatus(folderUri) {
  return buildStatus(folderUri, false, 'error', {
    exists: false,
    error: `Invalid or non-file folderUri: ${folderUri}`,
    folderUri,
  });
}

function memberRequiresForce(wt) {
  if (!wt.inContainment) {
    return false;
  }
  return Boolean(
    wt.state === 'dirty' ||
      wt.state === 'unpushed' ||
      wt.state === 'non-git' ||
      wt.state === 'error' ||
      (wt.exists && !wt.parentRepoPath),
  );
}

function aggregateEnvironmentState(worktrees) {
  if (worktrees.length === 0) {
    return { state: 'clean', requiresForce: false };
  }

  const missingCount = worktrees.filter((w) => w.state === 'missing').length;
  if (missingCount === worktrees.length) {
    return { state: 'missing', requiresForce: false };
  }

  let state = 'clean';
  if (missingCount > 0) {
    state = 'partial-missing';
  } else if (worktrees.some((w) => w.state === 'dirty')) {
    state = 'dirty';
  } else if (worktrees.some((w) => w.state === 'unpushed')) {
    state = 'unpushed';
  } else if (worktrees.some((w) => w.state === 'non-git')) {
    state = 'non-git';
  } else if (worktrees.some((w) => w.state === 'error')) {
    state = 'error';
  }

  return {
    state,
    requiresForce: worktrees.some(memberRequiresForce),
  };
}

async function inspectEnvironmentMembers(
  folderUris,
  worktreesDir,
  projectRepos,
  referencedSet = null,
  worktreesRootRealpath = undefined,
) {
  const repoPathIndex = isRepoPathIndex(projectRepos) ? projectRepos : null;
  const rawProjectRepos = repoPathIndex ? [] : projectRepos;
  const worktrees = new Array(folderUris.length);
  const resolvedWorktreesRoot =
    worktreesRootRealpath !== undefined
      ? worktreesRootRealpath
      : worktreesDir && folderUris.length > 0
        ? await tryRealpath(worktreesDir)
        : null;

  await mapPool(folderUris, DEFAULT_GIT_CONCURRENCY, async (folderUri, idx) => {
    const fsPath = fileUriToPath(folderUri);
    if (!fsPath) {
      worktrees[idx] = buildInvalidUriStatus(folderUri);
      return;
    }

    if (referencedSet) {
      const resolved = path.resolve(fsPath);
      if (!referencedSet.has(resolved)) {
        referencedSet.add(resolved);
        const real = await resolveRealOrResolved(fsPath);
        referencedSet.add(real);
      }
    }

    const status = await inspectWorktree(fsPath, {
      worktreesDir,
      worktreesRootRealpath: resolvedWorktreesRoot,
      projectRepos: rawProjectRepos,
      repoPathIndex,
    });
    worktrees[idx] = {
      ...status,
      folderUri,
    };
  });

  return worktrees;
}

async function updateProjectEnvResources(filePath, expectedMtimeMs, envId, urisToRemove) {
  let envRemoved = false;
  try {
    const updateRes = await atomicUpdateProjectEnvironments(filePath, expectedMtimeMs, (envs) => {
      const nextEnvs = [];
      for (const item of envs) {
        if (!item || typeof item !== 'object' || String(item.id ?? '') !== envId) {
          nextEnvs.push(item);
          continue;
        }

        const currentResources = Array.isArray(item?.resources?.resources)
          ? item.resources.resources
          : [];
        const remainingResources = currentResources.filter((res) => {
          const uri = res?.folderUri ?? res?.gitFolder?.folderUri;
          return !(typeof uri === 'string' && urisToRemove.has(uri));
        });

        if (remainingResources.length === 0) {
          envRemoved = true;
          continue;
        }

        nextEnvs.push({
          ...item,
          resources: {
            ...(item.resources && typeof item.resources === 'object' ? item.resources : {}),
            resources: remainingResources,
          },
        });
      }
      return nextEnvs;
    });

    return {
      ok: true,
      envRemoved,
      newMtimeMs: updateRes.newMtimeMs,
    };
  } catch (err) {
    if (err?.code === 'MTIME_CONFLICT') {
      return { ok: false, envRemoved: false, error: 'MTIME_CONFLICT' };
    }
    throw err;
  }
}

async function resolveProjectEnvironment(projectsDir, projectId, envId, expectedMtimeMs) {
  const projects = await listUserProjects(projectsDir);
  const project = projects.find((p) => p.id === projectId);
  if (!project) {
    return { ok: false, error: `Project not found: ${projectId}` };
  }

  let currentFile;
  try {
    currentFile = await readProjectFile(project.filePath);
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to read project file' };
  }

  if (!Number.isFinite(expectedMtimeMs) || Math.abs(currentFile.mtimeMs - expectedMtimeMs) > 1) {
    return { ok: false, error: 'MTIME_CONFLICT' };
  }

  const env = project.environments.find((e) => e.id === envId);
  if (!env) {
    return { ok: false, error: `Environment not found: ${envId}` };
  }

  return { ok: true, project, env };
}

async function deleteBranchForWorktree(wt, { force }) {
  if (!wt.branch || wt.isDetached || !wt.parentRepoPath) {
    return null;
  }
  const bRes = await deleteLocalBranch(wt.parentRepoPath, wt.branch, {
    force: Boolean(force),
    defaultBranch: wt.defaultBranch ?? null,
  });
  if (bRes.deleted) {
    return null;
  }
  return {
    code: bRes.errorCode || 'GIT_ERROR',
    branch: wt.branch,
    repoPath: wt.parentRepoPath,
    defaultBranch: wt.defaultBranch ?? null,
    message: bRes.message || 'Failed to delete local branch',
  };
}

async function resolveRegisteredRepoForPath(projectsDir, repoPath, targetBranch) {
  if (
    typeof projectsDir !== 'string' ||
    !projectsDir.trim() ||
    typeof repoPath !== 'string' ||
    !repoPath.trim()
  ) {
    return { registered: false, repoPath: null, defaultBranch: null };
  }

  const projects = await listUserProjects(projectsDir);
  const targetReal = await resolveRealOrResolved(repoPath);
  let matchedRepoPath = null;
  let fallbackDefault = null;

  for (const project of projects) {
    for (const res of collectGitReposFromProject(project)) {
      if (!res.fsPath) continue;
      const resReal = await resolveRealOrResolved(res.fsPath);
      if (resReal === targetReal) {
        if (!matchedRepoPath) {
          matchedRepoPath = resReal;
        }
        if (res.defaultBranch) {
          if (targetBranch && res.defaultBranch === targetBranch) {
            return {
              registered: true,
              repoPath: resReal,
              defaultBranch: res.defaultBranch,
            };
          }
          if (!fallbackDefault) {
            fallbackDefault = res.defaultBranch;
          }
        }
      }
    }
  }

  return {
    registered: Boolean(matchedRepoPath),
    repoPath: matchedRepoPath,
    defaultBranch: fallbackDefault,
  };
}

/**
 * Inspect all user projects, environments, worktrees, conversations, and cruft across AGY directories.
 * @param {{ projectsDir: string, worktreesDir: string, antigravityDir?: string, includeCruftDetails?: boolean }} config
 * @param {{ includeCruftDetails?: boolean }} [options]
 */
export async function getFullState(
  { projectsDir, worktreesDir, antigravityDir, includeCruftDetails: configIncludeCruftDetails },
  options = {},
) {
  const includeCruftDetails = options?.includeCruftDetails ?? configIncludeCruftDetails ?? true;
  const resolvedAntigravityDir =
    antigravityDir || (worktreesDir ? path.dirname(worktreesDir) : null);
  const { projects: rawProjects, referencedWorktreePaths } =
    await loadProjectsAndReferencedPaths(projectsDir);
  const userProjectIds = new Set(rawProjects.map((p) => p.id));
  const allProjectRepos = includeCruftDetails ? collectAllGitRepos(rawProjects) : [];
  const realpathCache = new Map();
  let allRepoPathIndex = null;

  if (includeCruftDetails) {
    allRepoPathIndex = await createRepoPathIndex(allProjectRepos, { realpathCache });
  } else {
    const envProjectRepos = rawProjects.flatMap((project) =>
      project.environments.some((env) => env.folderUris.length > 0)
        ? collectGitReposFromProject(project)
        : [],
    );
    if (envProjectRepos.length > 0) {
      await createRepoPathIndex(envProjectRepos, { realpathCache });
    }
  }

  const worktreesRootRealpath = worktreesDir ? await tryRealpath(worktreesDir) : null;

  const [conversationMap, inspectedProjects, cruftResult] = await Promise.all([
    loadProjectConversations(resolvedAntigravityDir, {
      projectIds: userProjectIds,
      includeBrainBytes: false,
    }),
    Promise.all(
      rawProjects.map(async (project) => {
        const hasEnvFolders = project.environments.some((env) => env.folderUris.length > 0);
        const projectRepoIndex = hasEnvFolders
          ? await createRepoPathIndex(collectGitReposFromProject(project), { realpathCache })
          : null;
        const environments = await Promise.all(
          project.environments.map(async (env) => {
            const worktrees = await inspectEnvironmentMembers(
              env.folderUris,
              worktreesDir,
              projectRepoIndex,
              null,
              worktreesRootRealpath,
            );
            const { state, requiresForce } = aggregateEnvironmentState(worktrees);
            return {
              id: env.id,
              name: env.name,
              state,
              requiresForce,
              worktrees,
            };
          }),
        );
        return { project, environments };
      }),
    ),
    scanCruft({
      projectsDir,
      worktreesDir,
      worktreesRootRealpath,
      referencedWorktreePaths,
      projectRepos: allProjectRepos,
      repoPathIndex: allRepoPathIndex,
      includeDetails: includeCruftDetails,
    }),
  ]);

  const projects = [];

  let environmentCount = 0;
  let dirtyCount = 0;
  let unpushedCount = 0;
  let missingCount = 0;
  let archivedConversationCount = 0;
  let archivedConversationBytes = 0;

  for (const { project, environments } of inspectedProjects) {
    for (const env of environments) {
      environmentCount += 1;
      if (env.state === 'dirty') dirtyCount += 1;
      else if (env.state === 'unpushed') unpushedCount += 1;
      else if (env.state === 'missing' || env.state === 'partial-missing') missingCount += 1;
    }

    const conversations = buildProjectConversationPayload(conversationMap.get(project.id));
    archivedConversationCount += conversations.archivedCount;
    archivedConversationBytes += conversations.archivedBytes;

    const lastUpdatedMs =
      conversations.lastUpdatedMs ?? parseIsoMs(project.raw?.updatedAt) ?? project.mtimeMs;
    const lastPromptedMs = conversations.lastPromptedMs;
    const hasCleanup =
      conversations.archivedCount > 0 || environments.some((e) => e.state !== 'clean');

    projects.push({
      id: project.id,
      name: project.name,
      filePath: project.filePath,
      mtimeMs: project.mtimeMs,
      projectResources: project.projectResources,
      environments,
      conversations,
      lastUpdatedMs,
      lastPromptedMs,
      hasCleanup,
    });
  }

  const counts = includeCruftDetails
    ? {
        unreferencedWorktrees: cruftResult.unreferencedWorktrees.length,
        backupFiles: cruftResult.backupFiles.length,
        emptyDirs: cruftResult.emptyDirs.length,
        total:
          cruftResult.unreferencedWorktrees.length +
          cruftResult.backupFiles.length +
          cruftResult.emptyDirs.length,
      }
    : (cruftResult.counts ?? {
        unreferencedWorktrees: 0,
        backupFiles: 0,
        emptyDirs: 0,
        total: 0,
      });

  const cruft = {
    unreferencedWorktrees: cruftResult.unreferencedWorktrees,
    backupFiles: cruftResult.backupFiles,
    emptyDirs: cruftResult.emptyDirs,
    counts,
    detailsLoaded: Boolean(includeCruftDetails),
  };

  const cruftCount = counts.total;

  return {
    projects,
    cruft,
    summary: {
      projectCount: projects.length,
      environmentCount,
      dirtyCount,
      unpushedCount,
      missingCount,
      cruftCount,
      archivedConversationCount,
      archivedConversationBytes,
    },
  };
}

/**
 * Inspect detailed disk cruft (unreferenced worktrees, backup files, empty directories)
 * without re-inspecting active project environments or conversation stores.
 * @param {{ projectsDir: string, worktreesDir: string }} config
 */
export async function getCruftDetails({ projectsDir, worktreesDir }) {
  const { projects: rawProjects, referencedWorktreePaths } =
    await loadProjectsAndReferencedPaths(projectsDir);
  const allProjectRepos = collectAllGitRepos(rawProjects);
  const cruftResult = await scanCruft({
    projectsDir,
    worktreesDir,
    referencedWorktreePaths,
    projectRepos: allProjectRepos,
    includeDetails: true,
  });

  const counts = {
    unreferencedWorktrees: cruftResult.unreferencedWorktrees.length,
    backupFiles: cruftResult.backupFiles.length,
    emptyDirs: cruftResult.emptyDirs.length,
    total:
      cruftResult.unreferencedWorktrees.length +
      cruftResult.backupFiles.length +
      cruftResult.emptyDirs.length,
  };

  return {
    unreferencedWorktrees: cruftResult.unreferencedWorktrees,
    backupFiles: cruftResult.backupFiles,
    emptyDirs: cruftResult.emptyDirs,
    counts,
    detailsLoaded: true,
  };
}

/**
 * Delete an environment's worktrees (or unlink out-of-containment folders), update project JSON atomically,
 * and optionally delete local branches without rolling back completed worktree/JSON removals.
 *
 * @param {{ projectsDir: string, worktreesDir: string }} config
 * @param {{ projectId: string, envId: string, expectedMtimeMs: number, force?: boolean, deleteBranch?: boolean }} params
 */
export async function deleteEnvironment(config, params) {
  const { projectsDir, worktreesDir } = config;
  const { projectId, envId, expectedMtimeMs, force = false, deleteBranch = false } = params;

  const resolved = await resolveProjectEnvironment(projectsDir, projectId, envId, expectedMtimeMs);
  if (!resolved.ok) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved: false,
      jsonUpdated: false,
      results: [],
      branchDeleteErrors: [],
      error: resolved.error,
    };
  }
  const { project, env } = resolved;

  const projectRepos = collectGitReposFromProject(project);
  const worktreesRootRealpath = worktreesDir ? await tryRealpath(worktreesDir) : null;
  const worktrees = await inspectEnvironmentMembers(
    env.folderUris,
    worktreesDir,
    projectRepos,
    null,
    worktreesRootRealpath,
  );

  if (worktrees.some(memberRequiresForce) && !force) {
    return {
      ok: false,
      requiresForce: true,
      envRemoved: false,
      worktreeRemoved: false,
      jsonUpdated: false,
      results: [],
      branchDeleteErrors: [],
      worktrees,
    };
  }

  const results = [];
  const succeededUris = new Set();
  const removedGitMembers = [];
  let worktreeRemoved = false;

  for (const wt of worktrees) {
    if (wt.state === 'missing') {
      if (wt.parentRepoPath) {
        await pruneRepoWorktrees(wt.parentRepoPath);
      }
      succeededUris.add(wt.folderUri);
      results.push({ folderUri: wt.folderUri, path: wt.path, succeeded: true });
      continue;
    }

    const fsPath = fileUriToPath(wt.folderUri);
    if (!fsPath) {
      results.push({
        folderUri: wt.folderUri,
        path: null,
        succeeded: false,
        error: wt.error || 'Unsupported folderUri',
      });
      continue;
    }

    if (!wt.inContainment) {
      succeededUris.add(wt.folderUri);
      results.push({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: true,
        unlinkedOnly: true,
      });
      continue;
    }

    let containedPath;
    try {
      containedPath = await assertSafeContainedPathAsync(wt.path, worktreesDir, {
        rootRealpath: worktreesRootRealpath,
      });
    } catch (err) {
      results.push({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: false,
        error: err?.message || 'Path outside containment',
      });
      continue;
    }

    if (wt.state === 'non-git' || !wt.parentRepoPath) {
      try {
        await fs.rm(containedPath, { recursive: true, force: true });
        succeededUris.add(wt.folderUri);
        worktreeRemoved = true;
        results.push({ folderUri: wt.folderUri, path: wt.path, succeeded: true });
      } catch (err) {
        results.push({
          folderUri: wt.folderUri,
          path: wt.path,
          succeeded: false,
          error: err?.message || String(err),
        });
      }
      continue;
    }

    const rmRes = await removeWorktree(containedPath, {
      parentRepoPath: wt.parentRepoPath,
      force: Boolean(force),
    });

    if (!rmRes.removed) {
      results.push({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: false,
        error: rmRes.error || 'Failed to remove worktree',
      });
      continue;
    }

    succeededUris.add(wt.folderUri);
    worktreeRemoved = true;
    removedGitMembers.push(wt);
    results.push({ folderUri: wt.folderUri, path: wt.path, succeeded: true });
  }

  if (succeededUris.size === 0 && env.folderUris.length > 0) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved,
      jsonUpdated: false,
      results,
      branchDeleteErrors: [],
      error: results.find((r) => !r.succeeded)?.error || 'Failed to remove worktree(s)',
    };
  }

  const jsonRes = await updateProjectEnvResources(
    project.filePath,
    expectedMtimeMs,
    envId,
    succeededUris,
  );

  if (!jsonRes.ok) {
    return {
      ok: false,
      envRemoved: false,
      worktreeRemoved,
      jsonUpdated: false,
      results,
      branchDeleteErrors: [],
      error: jsonRes.error,
    };
  }

  const branchDeleteErrors = [];
  if (deleteBranch) {
    for (const wt of removedGitMembers) {
      const err = await deleteBranchForWorktree(wt, { force });
      if (err) {
        branchDeleteErrors.push(err);
      }
    }
  }

  const allSucceeded = results.every((r) => r.succeeded);
  return {
    ok: allSucceeded,
    envRemoved: jsonRes.envRemoved,
    worktreeRemoved,
    jsonUpdated: true,
    newMtimeMs: jsonRes.newMtimeMs,
    results,
    branchDeleteErrors,
    ...(allSucceeded
      ? {}
      : { error: results.find((r) => !r.succeeded)?.error || 'Partial failure' }),
  };
}

/**
 * Force delete a local branch (`git branch -D`) after an UNMERGED_BRANCH error,
 * requiring repoPath to resolve to a registered project repository and enforcing
 * protected-branch checks including project defaultBranch lookup when omitted.
 *
 * @param {{ projectsDir: string, worktreesDir?: string }} config
 * @param {{ repoPath: string, branch: string, defaultBranch?: string | null }} params
 */
export async function forceDeleteBranch(config, params) {
  const { repoPath, branch, defaultBranch } = params;
  const registration = await resolveRegisteredRepoForPath(config?.projectsDir, repoPath, branch);

  if (!registration.registered || !registration.repoPath) {
    return {
      deleted: false,
      errorCode: 'UNREGISTERED_REPO',
      message: 'Repository path is not a registered project repository.',
    };
  }

  if (branch && registration.defaultBranch && branch === registration.defaultBranch) {
    return {
      deleted: false,
      errorCode: 'PROTECTED_BRANCH',
      message: `Cannot delete protected branch "${branch}"`,
    };
  }

  return deleteLocalBranch(registration.repoPath, branch, {
    force: true,
    defaultBranch: defaultBranch ?? registration.defaultBranch,
  });
}

async function pruneMissingEnv(config, params) {
  const { projectsDir, worktreesDir } = config;
  const { projectId, envId, expectedMtimeMs } = params;

  const resolved = await resolveProjectEnvironment(projectsDir, projectId, envId, expectedMtimeMs);
  if (!resolved.ok) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: resolved.error,
    };
  }
  const { project, env } = resolved;

  const projectRepos = collectGitReposFromProject(project);
  const worktrees = await inspectEnvironmentMembers(env.folderUris, worktreesDir, projectRepos);
  const missingMembers = worktrees.filter((w) => w.state === 'missing');

  if (env.folderUris.length > 0 && missingMembers.length === 0) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: 'Environment has no missing paths to prune',
    };
  }

  const missingUris = new Set(missingMembers.map((w) => w.folderUri));
  const jsonRes = await updateProjectEnvResources(
    project.filePath,
    expectedMtimeMs,
    envId,
    missingUris,
  );

  if (!jsonRes.ok) {
    return {
      ok: false,
      removed: false,
      jsonUpdated: false,
      branchDeleteErrors: [],
      error: jsonRes.error,
    };
  }

  const reposToPrune = new Set(missingMembers.map((w) => w.parentRepoPath).filter(Boolean));
  for (const repoPath of reposToPrune) {
    await pruneRepoWorktrees(repoPath);
  }

  return {
    ok: true,
    removed: true,
    jsonUpdated: true,
    newMtimeMs: jsonRes.newMtimeMs,
    branchDeleteErrors: [],
  };
}

async function pruneUnreferencedWorktree(config, params) {
  const { projectsDir, worktreesDir } = config;
  const { worktreePath, force = false, deleteBranch = false } = params;
  const worktreesRootRealpath = worktreesDir ? await tryRealpath(worktreesDir) : null;

  let containedPath;
  try {
    containedPath = await assertSafeContainedPathAsync(worktreePath, worktreesDir, {
      rootRealpath: worktreesRootRealpath,
    });
  } catch (err) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      error: err?.message || 'Path outside containment',
    };
  }

  const allRefs = await listAllReferencedWorktreePaths(projectsDir);
  if (allRefs.has(containedPath) || allRefs.has(path.resolve(worktreePath))) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      error: 'Worktree is referenced by an active environment',
    };
  }

  const projects = await listUserProjects(projectsDir);
  const allProjectRepos = collectAllGitRepos(projects);
  const status = await inspectWorktree(containedPath, {
    worktreesDir,
    worktreesRootRealpath,
    projectRepos: allProjectRepos,
  });

  if (!status.exists) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      status,
      error: 'Worktree path does not exist',
    };
  }

  if (memberRequiresForce(status) && !force) {
    return {
      ok: false,
      requiresForce: true,
      removed: false,
      branchDeleteErrors: [],
      status,
    };
  }

  if (status.parentRepoPath && status.state !== 'non-git') {
    const rmRes = await removeWorktree(containedPath, {
      parentRepoPath: status.parentRepoPath,
      force: Boolean(force),
    });

    if (!rmRes.removed) {
      return {
        ok: false,
        removed: false,
        branchDeleteErrors: [],
        status,
        error: rmRes.error || 'Failed to remove worktree',
      };
    }

    const branchDeleteErrors = [];
    if (deleteBranch) {
      const err = await deleteBranchForWorktree(status, { force });
      if (err) {
        branchDeleteErrors.push(err);
      }
    }

    return {
      ok: true,
      removed: true,
      branchDeleteErrors,
      status,
    };
  }

  // Fallback to contained rm -rf only when parent repo is missing or directory is non-git (force already verified).
  try {
    const verifiedPath = await assertSafeContainedPathAsync(containedPath, worktreesDir, {
      rootRealpath: worktreesRootRealpath,
    });
    await fs.rm(verifiedPath, { recursive: true, force: true });
  } catch (err) {
    return {
      ok: false,
      removed: false,
      branchDeleteErrors: [],
      status,
      error: err?.message || String(err),
    };
  }

  return {
    ok: true,
    removed: true,
    branchDeleteErrors: [],
    status,
  };
}

/**
 * Prune stale missing-path environment references or remove unreferenced worktrees on disk.
 * @param {{ projectsDir: string, worktreesDir: string }} config
 * @param {
 *   | { mode: 'missing-env', projectId: string, envId: string, expectedMtimeMs: number }
 *   | { mode: 'unreferenced-worktree', worktreePath: string, force?: boolean, deleteBranch?: boolean }
 * } params
 */
export async function pruneOrphans(config, params) {
  if (params?.mode === 'missing-env') {
    return pruneMissingEnv(config, params);
  }
  if (params?.mode === 'unreferenced-worktree') {
    return pruneUnreferencedWorktree(config, params);
  }
  return {
    ok: false,
    removed: false,
    branchDeleteErrors: [],
    error: `Unsupported pruneOrphans mode: ${String(params?.mode)}`,
  };
}

/**
 * Delete selected `.json.bak.<timestamp>` files in projectsDir and verified-empty directories in worktreesDir.
 * @param {{ projectsDir: string, worktreesDir: string }} config
 * @param {{ backupPaths?: string[], emptyDirPaths?: string[] }} params
 */
export async function cleanupCruft(config, params = {}) {
  const { projectsDir, worktreesDir } = config;
  const { backupPaths = [], emptyDirPaths = [] } = params || {};

  const deleted = [];
  const errors = [];

  const projectsRootRealpath = backupPaths.length > 0 ? await tryRealpath(projectsDir) : null;
  for (const backupPath of backupPaths) {
    try {
      const safePath = await assertSafeContainedPathAsync(backupPath, projectsDir, {
        rootRealpath: projectsRootRealpath,
      });
      if (!BACKUP_FILE_RE.test(path.basename(safePath))) {
        throw new Error(`Refusing to delete non-backup file: ${backupPath}`);
      }
      const stat = await fs.lstat(safePath);
      if (!stat.isFile()) {
        throw new Error(`Backup path is not a regular file: ${backupPath}`);
      }
      await fs.unlink(safePath);
      deleted.push(backupPath);
    } catch (err) {
      errors.push({ path: backupPath, message: err?.message || 'Failed to delete backup file' });
    }
  }

  const worktreesRootRealpath = emptyDirPaths.length > 0 ? await tryRealpath(worktreesDir) : null;
  for (const emptyDirPath of emptyDirPaths) {
    try {
      const safePath = await assertSafeContainedPathAsync(emptyDirPath, worktreesDir, {
        rootRealpath: worktreesRootRealpath,
      });
      const relSegments = path.relative(worktreesRootRealpath, safePath).split(path.sep);
      const protectedSegment = relSegments.find((seg) => IGNORED_WORKTREE_ENTRIES.has(seg));
      if (protectedSegment) {
        throw new Error(`Refusing to delete protected entry: ${protectedSegment}`);
      }
      const stat = await fs.lstat(safePath);
      if (!stat.isDirectory()) {
        throw new Error(`Path is not a directory: ${emptyDirPath}`);
      }

      const entries = await fs.readdir(safePath, { withFileTypes: true });
      const nonDs = entries.filter((entry) => entry.name !== '.DS_Store');
      if (nonDs.length > 0) {
        throw new Error(`Directory is not empty: ${emptyDirPath}`);
      }

      const dsEntry = entries.find((entry) => entry.name === '.DS_Store');
      if (dsEntry && !dsEntry.isDirectory()) {
        await fs.unlink(path.join(safePath, '.DS_Store'));
      }

      await fs.rmdir(safePath);
      deleted.push(emptyDirPath);
    } catch (err) {
      errors.push({
        path: emptyDirPath,
        message: err?.message || 'Failed to remove empty directory',
      });
    }
  }

  return { deleted, errors };
}
