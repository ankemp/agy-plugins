/**
 * Pure UI state reconciliation helpers and mutation handler controller for AGY Project Manager.
 *
 * Applies structured mutation responses directly to client `state.data` and recomputes
 * `project.hasCleanup` and `state.data.summary` using the exact formulas from
 * `src/core/operations.mjs:L393-L455` and `src/core/conversations-purge.mjs:L314-L323`.
 */

import { getCruftCounts } from './cruft-loader.mjs';

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Compute whether a project still has cleanup work (archived conversations or non-clean environments).
 * Matches `src/core/operations.mjs:L415-L416`.
 *
 * @param {object} project
 * @returns {boolean}
 */
export function computeProjectHasCleanup(project) {
  const archivedCount = project?.conversations?.archivedCount ?? 0;
  const environments = Array.isArray(project?.environments) ? project.environments : [];
  return archivedCount > 0 || environments.some((env) => env?.state !== 'clean');
}

/**
 * Recompute top-level summary counters from `projects` and `cruft`.
 * Matches `src/core/operations.mjs:L393-L455`.
 *
 * @param {Array<object>} projects
 * @param {object} cruft
 * @returns {{
 *   projectCount: number,
 *   environmentCount: number,
 *   dirtyCount: number,
 *   unpushedCount: number,
 *   missingCount: number,
 *   cruftCount: number,
 *   archivedConversationCount: number,
 *   archivedConversationBytes: number,
 * }}
 */
export function recomputeStateSummary(projects, cruft) {
  const projectList = Array.isArray(projects) ? projects : [];

  let environmentCount = 0;
  let dirtyCount = 0;
  let unpushedCount = 0;
  let missingCount = 0;
  let archivedConversationCount = 0;
  let archivedConversationBytes = 0;

  for (const project of projectList) {
    const environments = Array.isArray(project?.environments) ? project.environments : [];
    for (const env of environments) {
      environmentCount += 1;
      if (env?.state === 'dirty') dirtyCount += 1;
      else if (env?.state === 'unpushed') unpushedCount += 1;
      else if (env?.state === 'missing' || env?.state === 'partial-missing') missingCount += 1;
    }

    archivedConversationCount += project?.conversations?.archivedCount ?? 0;
    archivedConversationBytes += project?.conversations?.archivedBytes ?? 0;
  }

  const cruftCount = getCruftCounts(cruft).total;

  return {
    projectCount: projectList.length,
    environmentCount,
    dirtyCount,
    unpushedCount,
    missingCount,
    cruftCount,
    archivedConversationCount,
    archivedConversationBytes,
  };
}

function removeProjectEnvironment(data, { projectId, envId, newMtimeMs }) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.projects)) {
    return data;
  }

  const nextProjects = data.projects.map((project) => {
    if (!project || project.id !== projectId) {
      return project;
    }

    const prevEnvs = Array.isArray(project.environments) ? project.environments : [];
    const nextEnvs = prevEnvs.filter((env) => env?.id !== envId);
    const hasNewMtime = isFiniteNumber(newMtimeMs);
    const nextMtimeMs = hasNewMtime ? newMtimeMs : project.mtimeMs;
    const convLastUpdatedMs = project.conversations?.lastUpdatedMs ?? null;
    const nextLastUpdatedMs =
      hasNewMtime && convLastUpdatedMs === null ? newMtimeMs : project.lastUpdatedMs;

    const nextProject = {
      ...project,
      mtimeMs: nextMtimeMs,
      lastUpdatedMs: nextLastUpdatedMs,
      environments: nextEnvs,
    };
    nextProject.hasCleanup = computeProjectHasCleanup(nextProject);
    return nextProject;
  });

  return {
    ...data,
    projects: nextProjects,
    summary: recomputeStateSummary(nextProjects, data.cruft),
  };
}

/**
 * Reconcile a successful `app_prune_orphans` (`mode: 'missing-env'`) response into `state.data`.
 *
 * @param {object | null} data
 * @param {{ projectId: string, envId: string, newMtimeMs?: number }} params
 */
export function reconcilePruneMissingEnv(data, { projectId, envId, newMtimeMs }) {
  return removeProjectEnvironment(data, { projectId, envId, newMtimeMs });
}

/**
 * Reconcile a successful `app_delete_environment` (`sc.ok && sc.envRemoved`) response into `state.data`.
 *
 * @param {object | null} data
 * @param {{ projectId: string, envId: string, newMtimeMs?: number }} params
 */
export function reconcileDeleteEnvironment(data, { projectId, envId, newMtimeMs }) {
  return removeProjectEnvironment(data, { projectId, envId, newMtimeMs });
}

/**
 * Reconcile a successful `app_prune_orphans` (`mode: 'unreferenced-worktree'`) response into `state.data`.
 *
 * @param {object | null} data
 * @param {{ worktreePath: string }} params
 */
export function reconcileDeleteUnreferencedWorktree(data, { worktreePath }) {
  if (!data || typeof data !== 'object' || !data.cruft || typeof data.cruft !== 'object') {
    return data;
  }

  const prevUnreferenced = Array.isArray(data.cruft.unreferencedWorktrees)
    ? data.cruft.unreferencedWorktrees
    : [];
  const nextUnreferenced = prevUnreferenced.filter((wt) => wt?.path !== worktreePath);
  const removedCount = prevUnreferenced.length - nextUnreferenced.length;
  const nextCruft = {
    ...data.cruft,
    unreferencedWorktrees: nextUnreferenced,
  };
  if (data.cruft.counts && typeof data.cruft.counts === 'object') {
    const prevCounts = getCruftCounts(data.cruft);
    const nextUnreferencedCount = Math.max(0, prevCounts.unreferencedWorktrees - removedCount);
    nextCruft.counts = {
      unreferencedWorktrees: nextUnreferencedCount,
      backupFiles: prevCounts.backupFiles,
      emptyDirs: prevCounts.emptyDirs,
      total: nextUnreferencedCount + prevCounts.backupFiles + prevCounts.emptyDirs,
    };
  }

  return {
    ...data,
    cruft: nextCruft,
    summary: recomputeStateSummary(data.projects, nextCruft),
  };
}

/**
 * Reconcile a successful `app_cleanup_cruft` (zero errors) response into `state.data`.
 *
 * @param {object | null} data
 * @param {{ deleted?: string[] }} params
 */
export function reconcileCleanupCruft(data, { deleted }) {
  if (!data || typeof data !== 'object' || !data.cruft || typeof data.cruft !== 'object') {
    return data;
  }

  const deletedSet = new Set(Array.isArray(deleted) ? deleted : []);
  const prevBackups = Array.isArray(data.cruft.backupFiles) ? data.cruft.backupFiles : [];
  const prevEmptyDirs = Array.isArray(data.cruft.emptyDirs) ? data.cruft.emptyDirs : [];
  const nextBackups = prevBackups.filter((item) => !deletedSet.has(item?.path));
  const nextEmptyDirs = prevEmptyDirs.filter((item) => !deletedSet.has(item?.path));
  const removedBackups = prevBackups.length - nextBackups.length;
  const removedEmptyDirs = prevEmptyDirs.length - nextEmptyDirs.length;

  const nextCruft = {
    ...data.cruft,
    backupFiles: nextBackups,
    emptyDirs: nextEmptyDirs,
  };
  if (data.cruft.counts && typeof data.cruft.counts === 'object') {
    const prevCounts = getCruftCounts(data.cruft);
    const nextBackupCount = Math.max(0, prevCounts.backupFiles - removedBackups);
    const nextEmptyDirCount = Math.max(0, prevCounts.emptyDirs - removedEmptyDirs);
    nextCruft.counts = {
      unreferencedWorktrees: prevCounts.unreferencedWorktrees,
      backupFiles: nextBackupCount,
      emptyDirs: nextEmptyDirCount,
      total: prevCounts.unreferencedWorktrees + nextBackupCount + nextEmptyDirCount,
    };
  }

  return {
    ...data,
    cruft: nextCruft,
    summary: recomputeStateSummary(data.projects, nextCruft),
  };
}

/**
 * Reconcile a successful `app_purge_archived_chats` (`sc.ok && errors.length === 0`) response into `state.data`.
 * Matches the cutoff predicate in `src/core/conversations-purge.mjs:L314-L323`.
 *
 * @param {object | null} data
 * @param {{ projectId: string, cutoffMs?: number, deletedCount?: number, freedBytes?: number }} params
 */
export function reconcilePurgeArchived(data, { projectId, cutoffMs, deletedCount, freedBytes }) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.projects)) {
    return data;
  }

  const safeDeletedCount = isFiniteNumber(deletedCount) ? Math.max(0, deletedCount) : 0;
  const safeFreedBytes = isFiniteNumber(freedBytes) ? Math.max(0, freedBytes) : 0;
  const hasCutoff = isFiniteNumber(cutoffMs);

  const nextProjects = data.projects.map((project) => {
    if (!project || project.id !== projectId) {
      return project;
    }

    const prevConvs = project.conversations || {
      totalCount: 0,
      activeCount: 0,
      archivedCount: 0,
      archivedBytes: 0,
      lastUpdatedMs: null,
      lastPromptedMs: null,
      archivedConversations: [],
    };
    const prevArchivedList = Array.isArray(prevConvs.archivedConversations)
      ? prevConvs.archivedConversations
      : [];

    const nextArchivedConversations = hasCutoff
      ? prevArchivedList.filter(
          (conv) =>
            !conv ||
            !isFiniteNumber(conv.archivedAtMs) ||
            conv.archivedAtMs > cutoffMs ||
            Boolean(conv.isRunning),
        )
      : prevArchivedList;

    const nextArchivedCount = Math.max(0, (prevConvs.archivedCount ?? 0) - safeDeletedCount);
    const nextTotalCount = Math.max(0, (prevConvs.totalCount ?? 0) - safeDeletedCount);
    const nextArchivedBytes = Math.max(0, (prevConvs.archivedBytes ?? 0) - safeFreedBytes);

    const nextProject = {
      ...project,
      conversations: {
        ...prevConvs,
        totalCount: nextTotalCount,
        archivedCount: nextArchivedCount,
        archivedBytes: nextArchivedBytes,
        archivedConversations: nextArchivedConversations,
      },
    };
    nextProject.hasCleanup = computeProjectHasCleanup(nextProject);
    return nextProject;
  });

  return {
    ...data,
    projects: nextProjects,
    summary: recomputeStateSummary(nextProjects, data.cruft),
  };
}

/**
 * Create the five workspace mutation handlers wired to local reconciliation on normal success
 * and `fetchState({ silent: true, preserveError: true })` fallback on conflicts or partial failures.
 *
 * @param {{
 *   state: object,
 *   callServerTool: (req: { name: string, arguments: object }) => Promise<object>,
 *   fetchState: (opts?: { silent?: boolean, preserveError?: boolean }) => Promise<void>,
 *   syncCruftSelections: (cruft: object | undefined) => void,
 *   addBranchErrors: (errors: unknown) => void,
 *   showToast: (text: string, tone?: string) => void,
 *   openModal: (modalData: object, triggerEl?: HTMLElement | null) => void,
 *   closeModal?: (opts?: { restoreFocus?: boolean }) => void,
 *   render: () => void,
 *   renderModal?: () => void,
 *   focusModalCancel?: () => void,
 *   formatBytes: (bytes: number) => string,
 *   parsePurgeAmount: (rawValue: unknown) => number | null,
 * }} deps
 */
export function createMutationHandlers({
  state,
  callServerTool,
  fetchState,
  syncCruftSelections,
  addBranchErrors,
  showToast,
  openModal,
  closeModal = () => {
    state.modal = null;
    state.lastFocusEl = null;
    renderModal?.();
  },
  render,
  renderModal,
  focusModalCancel = () => {},
  formatBytes,
  parsePurgeAmount,
}) {
  async function handleMtimeConflict({ clearInlineConfirm = false } = {}) {
    if (clearInlineConfirm) {
      state.inlineConfirm = null;
    }
    state.error = 'Project JSON was modified externally. Refreshed latest state — please retry.';
    await fetchState({ silent: true, preserveError: true });
  }

  async function runMutation(
    {
      busyKey,
      fallbackError,
      manageModal = false,
      focusModalCancelOnOpen = false,
      refreshOnError = false,
    },
    task,
  ) {
    const hadModal = manageModal && Boolean(state.modal);
    let keepModalOpen = false;
    state.busyKey = busyKey;
    state.error = null;
    render();

    try {
      await task({
        keepModalOpen: () => {
          keepModalOpen = true;
        },
      });
    } catch (err) {
      state.error = err?.message || fallbackError;
      if (refreshOnError) {
        await fetchState({ silent: true, preserveError: true });
      }
    } finally {
      state.busyKey = null;
      render();
      if (hadModal && !keepModalOpen) {
        closeModal();
      } else if (focusModalCancelOnOpen && state.modal) {
        focusModalCancel();
      }
    }
  }

  async function handlePruneMissingEnv(project, env) {
    await runMutation(
      {
        busyKey: `prune-env:${project.id}:${env.id}`,
        fallbackError: 'Failed to prune missing environment',
      },
      async () => {
        const res = await callServerTool({
          name: 'app_prune_orphans',
          arguments: {
            mode: 'missing-env',
            projectId: project.id,
            envId: env.id,
            expectedMtimeMs: project.mtimeMs,
          },
        });
        const sc = res?.structuredContent || {};
        if (sc.error === 'MTIME_CONFLICT') {
          await handleMtimeConflict();
          return;
        }
        if (res?.isError || !sc.ok) {
          state.error =
            sc.error || res?.content?.[0]?.text || 'Failed to prune missing environment';
          return;
        }
        addBranchErrors(sc.branchDeleteErrors);
        state.data = reconcilePruneMissingEnv(state.data, {
          projectId: project.id,
          envId: env.id,
          newMtimeMs: sc.newMtimeMs,
        });
        showToast(`Pruned missing environment '${env.name}'.`);
      },
    );
  }

  async function submitDeleteEnvironment({
    projectId,
    envId,
    envName,
    expectedMtimeMs,
    force,
    deleteBranch,
    triggerEl = null,
  }) {
    await runMutation(
      {
        busyKey: `del-env:${projectId}:${envId}`,
        fallbackError: `Failed to delete environment '${envName}'.`,
        manageModal: true,
        focusModalCancelOnOpen: true,
      },
      async ({ keepModalOpen }) => {
        const res = await callServerTool({
          name: 'app_delete_environment',
          arguments: {
            projectId,
            envId,
            expectedMtimeMs,
            force: Boolean(force),
            deleteBranch: Boolean(deleteBranch),
          },
        });
        const sc = res?.structuredContent || {};

        if (sc.error === 'MTIME_CONFLICT') {
          await handleMtimeConflict({ clearInlineConfirm: true });
          return;
        }

        if (sc.requiresForce) {
          const project = state.data?.projects?.find((p) => p.id === projectId);
          const env = project?.environments?.find((e) => e.id === envId);
          state.busyKey = null;
          keepModalOpen();
          openModal(
            {
              kind: 'env',
              projectId,
              envId,
              projectName: project?.name || '',
              envName: envName || env?.name || envId,
              expectedMtimeMs,
              worktrees: sc.worktrees || env?.worktrees || [],
              deleteBranch: Boolean(deleteBranch),
            },
            triggerEl,
          );
          return;
        }

        addBranchErrors(sc.branchDeleteErrors);

        if (res?.isError || (!sc.ok && !sc.jsonUpdated)) {
          state.error =
            sc.error || res?.content?.[0]?.text || `Failed to delete environment '${envName}'.`;
          return;
        }

        state.inlineConfirm = null;

        if (sc.ok && sc.envRemoved) {
          state.data = reconcileDeleteEnvironment(state.data, {
            projectId,
            envId,
            newMtimeMs: sc.newMtimeMs,
          });
          if (sc.branchDeleteErrors?.length) {
            showToast(
              `Removed environment '${envName}'; branch deletion needs attention.`,
              'warning',
            );
          } else {
            showToast(`Deleted environment '${envName}'.`);
          }
          return;
        }

        if (!sc.ok && sc.error) {
          state.error = `Partial failure: ${sc.error}`;
        } else if (!sc.ok) {
          state.error = `Partial failure deleting environment '${envName}'.`;
        } else if (sc.branchDeleteErrors?.length) {
          showToast(
            `Removed environment '${envName}'; branch deletion needs attention.`,
            'warning',
          );
        } else {
          showToast(`Deleted environment '${envName}'.`);
        }
        await fetchState({ silent: true, preserveError: true });
      },
    );
  }

  async function submitDeleteUnreferencedWorktree({
    worktree,
    force,
    deleteBranch,
    triggerEl = null,
  }) {
    await runMutation(
      {
        busyKey: `del-orphan:${worktree.path}`,
        fallbackError: 'Failed to remove unreferenced worktree',
        manageModal: true,
        focusModalCancelOnOpen: true,
      },
      async ({ keepModalOpen }) => {
        const res = await callServerTool({
          name: 'app_prune_orphans',
          arguments: {
            mode: 'unreferenced-worktree',
            worktreePath: worktree.path,
            force: Boolean(force),
            deleteBranch: Boolean(deleteBranch),
          },
        });
        const sc = res?.structuredContent || {};

        if (sc.requiresForce) {
          state.busyKey = null;
          keepModalOpen();
          openModal(
            {
              kind: 'unreferenced',
              worktree: { ...worktree, ...(sc.status || {}) },
              deleteBranch: Boolean(deleteBranch),
            },
            triggerEl,
          );
          return;
        }

        addBranchErrors(sc.branchDeleteErrors);

        if (res?.isError || !sc.ok) {
          state.error =
            sc.error || res?.content?.[0]?.text || 'Failed to remove unreferenced worktree';
          return;
        }

        state.inlineConfirm = null;
        state.data = reconcileDeleteUnreferencedWorktree(state.data, {
          worktreePath: worktree.path,
        });
        const label = `${worktree.repoDirName}/${worktree.envDirName}`;
        if (sc.branchDeleteErrors?.length) {
          showToast(`Removed worktree '${label}'; branch deletion needs attention.`, 'warning');
        } else {
          showToast(`Removed unreferenced worktree '${label}'.`);
        }
      },
    );
  }

  async function handleCleanupCruft(backupPaths, emptyDirPaths) {
    if (backupPaths.length === 0 && emptyDirPaths.length === 0) return;
    await runMutation(
      {
        busyKey: 'cleanup-cruft',
        fallbackError: 'Failed to clean cruft items',
      },
      async () => {
        const res = await callServerTool({
          name: 'app_cleanup_cruft',
          arguments: {
            backupPaths,
            emptyDirPaths,
          },
        });
        const sc = res?.structuredContent || {};
        if (res?.isError) {
          state.error = sc.error || res?.content?.[0]?.text || 'Failed to clean cruft items';
          return;
        }

        const deleted = Array.isArray(sc.deleted) ? sc.deleted : [];
        const deletedCount = deleted.length;
        const errors = Array.isArray(sc.errors) ? sc.errors : [];
        if (errors.length > 0) {
          state.error = `Cleaned ${deletedCount} item(s), with ${errors.length} error(s): ${errors
            .map((e) => e.message)
            .join('; ')}`;
          await fetchState({ silent: true, preserveError: true });
          return;
        }

        state.data = reconcileCleanupCruft(state.data, { deleted });
        syncCruftSelections(state.data?.cruft);
        showToast(`Cleaned ${deletedCount} cruft item(s).`);
      },
    );
  }

  async function submitPurgeArchived(project, amount, unit) {
    if (!project?.id) return;
    const parsedAmount = parsePurgeAmount(amount);
    if (parsedAmount === null || !['days', 'weeks', 'months'].includes(unit)) {
      return;
    }

    await runMutation(
      {
        busyKey: `purge:${project.id}`,
        fallbackError: 'Failed to purge archived conversations',
        manageModal: true,
        refreshOnError: true,
      },
      async () => {
        const res = await callServerTool({
          name: 'app_purge_archived_chats',
          arguments: {
            projectId: project.id,
            amount: parsedAmount,
            unit,
            dryRun: false,
          },
        });
        const sc = res?.structuredContent || {};
        const errorMsgs = Array.isArray(sc.errors)
          ? sc.errors.map((e) => e?.message).filter(Boolean)
          : [];

        if (res?.isError || !sc.ok || errorMsgs.length > 0) {
          const deletedCount = sc.deletedCount ?? 0;
          const freedBytes = sc.freedBytes ?? 0;
          state.error =
            errorMsgs.length > 0
              ? deletedCount > 0
                ? `Purged ${deletedCount} archived conversation(s) (${formatBytes(freedBytes)} freed), with ${errorMsgs.length} error(s): ${errorMsgs.join('; ')}`
                : `Failed to purge archived conversations: ${errorMsgs.join('; ')}`
              : sc.error || res?.content?.[0]?.text || 'Failed to purge archived conversations';
          await fetchState({ silent: true, preserveError: true });
          return;
        }

        const deletedCount = sc.deletedCount ?? 0;
        const freedBytes = sc.freedBytes ?? 0;
        state.data = reconcilePurgeArchived(state.data, {
          projectId: project.id,
          cutoffMs: sc.cutoffMs,
          deletedCount,
          freedBytes,
        });
        showToast(
          `Purged ${deletedCount} archived conversation(s) (${formatBytes(freedBytes)} freed).`,
          'success',
        );
      },
    );
  }

  return {
    handlePruneMissingEnv,
    submitDeleteEnvironment,
    submitDeleteUnreferencedWorktree,
    handleCleanupCruft,
    submitPurgeArchived,
  };
}
