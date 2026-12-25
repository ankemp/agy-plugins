import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_PORT = 4820;
const BIND_HOST = '127.0.0.1';
const DAY_MS = 86_400_000;
const UNIT_MS = {
  days: DAY_MS,
  weeks: 7 * DAY_MS,
  months: 30 * DAY_MS,
};
const MAX_RPC_BODY_BYTES = 1_048_576;
const DEFAULT_PROTOCOL_VERSION = '2026-01-26';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '../..');
const DEFAULT_APP_HTML_PATH = path.join(REPO_ROOT, 'dist/plugins/agy-project-manager/ui/app.html');

const FONT_SANS = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

/**
 * Exact 31 Antigravity MCP App host variables injected into `hostContext.styles.variables`.
 * Intentionally omits `--font-mono` so `src/ui/styles.css` exercises its `--pm-font-mono` fallback.
 */
export const HOST_THEME_VARS = Object.freeze({
  light: Object.freeze({
    '--color-background-primary': '#ffffff',
    '--color-background-secondary': '#f6f7f8',
    '--color-background-tertiary': '#eceef1',
    '--color-background-inverse': '#14171a',
    '--color-background-disabled': '#f1f3f5',
    '--color-background-info': '#eff6ff',
    '--color-background-danger': '#fef2f2',
    '--color-background-success': '#ecfdf5',
    '--color-background-warning': '#fffbeb',
    '--color-text-primary': '#14171a',
    '--color-text-secondary': '#53606e',
    '--color-text-tertiary': '#637180',
    '--color-text-inverse': '#ffffff',
    '--color-text-disabled': '#6c7785',
    '--color-text-info': '#1d4ed8',
    '--color-text-danger': '#b91c1c',
    '--color-text-success': '#047857',
    '--color-text-warning': '#b45309',
    '--color-border-primary': '#d8dee4',
    '--color-border-secondary': '#e7ebf0',
    '--color-border-inverse': '#2f353e',
    '--color-border-info': '#93c5fd',
    '--color-border-danger': '#fca5a5',
    '--color-border-success': '#6ee7b7',
    '--color-border-warning': '#fcd34d',
    '--color-ring-primary': '#0d9488',
    '--color-ring-info': '#2563eb',
    '--color-ring-danger': '#dc2626',
    '--color-ring-success': '#059669',
    '--color-ring-warning': '#d97706',
    '--font-sans': FONT_SANS,
  }),
  dark: Object.freeze({
    '--color-background-primary': '#141619',
    '--color-background-secondary': '#1c1f24',
    '--color-background-tertiary': '#252930',
    '--color-background-inverse': '#eef1f4',
    '--color-background-disabled': '#1a1d22',
    '--color-background-info': '#172554',
    '--color-background-danger': '#2c1719',
    '--color-background-success': '#122921',
    '--color-background-warning': '#2b2214',
    '--color-text-primary': '#eef1f4',
    '--color-text-secondary': '#a1aab5',
    '--color-text-tertiary': '#8b95a3',
    '--color-text-inverse': '#141619',
    '--color-text-disabled': '#7b8490',
    '--color-text-info': '#93c5fd',
    '--color-text-danger': '#f87171',
    '--color-text-success': '#34d399',
    '--color-text-warning': '#fbbf24',
    '--color-border-primary': '#2f353e',
    '--color-border-secondary': '#252a32',
    '--color-border-inverse': '#d8dee4',
    '--color-border-info': '#1d4ed8',
    '--color-border-danger': '#991b1b',
    '--color-border-success': '#065f46',
    '--color-border-warning': '#92400e',
    '--color-ring-primary': '#2dd4bf',
    '--color-ring-info': '#60a5fa',
    '--color-ring-danger': '#f87171',
    '--color-ring-success': '#34d399',
    '--color-ring-warning': '#fbbf24',
    '--font-sans': FONT_SANS,
  }),
});

function normalizeTheme(value) {
  return value === 'dark' ? 'dark' : 'light';
}

function recomputeSummary(state) {
  let environmentCount = 0;
  let dirtyCount = 0;
  let unpushedCount = 0;
  let missingCount = 0;
  let archivedConversationCount = 0;
  let archivedConversationBytes = 0;

  for (const project of state.projects) {
    const convs = project.conversations || {
      totalCount: 0,
      activeCount: 0,
      archivedCount: 0,
      archivedBytes: 0,
      archivedConversations: [],
    };
    const archivedList = Array.isArray(convs.archivedConversations)
      ? convs.archivedConversations
      : [];
    convs.archivedCount = archivedList.length;
    convs.archivedBytes = archivedList.reduce((sum, c) => sum + (c.diskBytes || 0), 0);
    archivedConversationCount += convs.archivedCount;
    archivedConversationBytes += convs.archivedBytes;
    project.conversations = convs;

    for (const env of project.environments) {
      environmentCount += 1;
      if (env.state === 'dirty') dirtyCount += 1;
      else if (env.state === 'unpushed') unpushedCount += 1;
      else if (env.state === 'missing' || env.state === 'partial-missing') missingCount += 1;
    }

    project.hasCleanup =
      convs.archivedCount > 0 || project.environments.some((env) => env.state !== 'clean');
  }

  const cruftCount =
    state.cruft.unreferencedWorktrees.length +
    state.cruft.backupFiles.length +
    state.cruft.emptyDirs.length;

  state.summary = {
    projectCount: state.projects.length,
    environmentCount,
    dirtyCount,
    unpushedCount,
    missingCount,
    cruftCount,
    archivedConversationCount,
    archivedConversationBytes,
  };
  return state;
}

function formatSummaryText(summary) {
  const archivedSuffix =
    (summary.archivedConversationCount ?? 0) > 0
      ? `, ${summary.archivedConversationCount} archived chats`
      : '';
  return (
    `AGY Project Manager: ${summary.projectCount} projects, ` +
    `${summary.environmentCount} environments ` +
    `(${summary.dirtyCount} dirty, ${summary.unpushedCount} unpushed, ${summary.missingCount} missing), ` +
    `${summary.cruftCount} cruft items${archivedSuffix}.`
  );
}

/**
 * Create a fresh, deep-cloned seeded project state matching `getFullState()` output.
 */
export function createPreviewFixtureState() {
  const now = Date.now();

  const rawState = {
    projects: [
      {
        id: 'agy-plugins',
        name: 'agy-plugins',
        filePath: '/tmp/preview/projects/agy-plugins.json',
        mtimeMs: 1_735_100_000_000,
        projectResources: [
          { type: 'git', fsPath: '/tmp/preview/agy-plugins', defaultBranch: 'main' },
        ],
        environments: [
          {
            id: 'main-wt',
            name: 'main-wt',
            state: 'clean',
            requiresForce: false,
            worktrees: [
              {
                path: '/tmp/preview/worktrees/agy-plugins/main-wt',
                folderUri: 'file:///tmp/preview/worktrees/agy-plugins/main-wt',
                exists: true,
                inContainment: true,
                state: 'clean',
                branch: 'main',
                isDetached: false,
                isProtectedBranch: true,
                modifiedCount: 0,
                untrackedCount: 0,
                aheadCount: 0,
                behindCount: 0,
                hasUpstream: true,
                parentRepoPath: '/tmp/preview/agy-plugins',
                defaultBranch: 'main',
                error: null,
              },
            ],
          },
          {
            id: 'feat-ui-audit',
            name: 'feat-ui-audit',
            state: 'dirty',
            requiresForce: true,
            worktrees: [
              {
                path: '/tmp/preview/worktrees/agy-plugins/feat-ui-audit',
                folderUri: 'file:///tmp/preview/worktrees/agy-plugins/feat-ui-audit',
                exists: true,
                inContainment: true,
                state: 'dirty',
                branch: 'feat/ui-audit',
                isDetached: false,
                isProtectedBranch: false,
                modifiedCount: 3,
                untrackedCount: 1,
                aheadCount: 0,
                behindCount: 0,
                hasUpstream: true,
                parentRepoPath: '/tmp/preview/agy-plugins',
                defaultBranch: 'main',
                error: null,
              },
            ],
          },
        ],
        conversations: {
          totalCount: 12,
          activeCount: 10,
          archivedCount: 2,
          archivedBytes: 12_845_056,
          lastUpdatedMs: now - 2 * 3_600_000,
          lastPromptedMs: now - 4 * 3_600_000,
          archivedConversations: [
            { archivedAtMs: now - 45 * DAY_MS, diskBytes: 8_388_608, isRunning: false },
            { archivedAtMs: now - 12 * DAY_MS, diskBytes: 4_456_448, isRunning: false },
          ],
        },
        lastUpdatedMs: now - 2 * 3_600_000,
        lastPromptedMs: now - 4 * 3_600_000,
        hasCleanup: true,
      },
      {
        id: 'out-of-mana',
        name: 'out-of-mana',
        filePath: '/tmp/preview/projects/out-of-mana.json',
        mtimeMs: 1_735_090_000_000,
        projectResources: [
          { type: 'git', fsPath: '/tmp/preview/out-of-mana', defaultBranch: 'main' },
        ],
        environments: [
          {
            id: 'combat-pass',
            name: 'combat-pass',
            state: 'unpushed',
            requiresForce: true,
            worktrees: [
              {
                path: '/tmp/preview/worktrees/out-of-mana/combat-pass',
                folderUri: 'file:///tmp/preview/worktrees/out-of-mana/combat-pass',
                exists: true,
                inContainment: true,
                state: 'unpushed',
                branch: 'feat/combat-pass',
                isDetached: false,
                isProtectedBranch: false,
                modifiedCount: 0,
                untrackedCount: 0,
                aheadCount: 2,
                behindCount: 0,
                hasUpstream: true,
                parentRepoPath: '/tmp/preview/out-of-mana',
                defaultBranch: 'main',
                error: null,
              },
            ],
          },
          {
            id: 'stale-branch',
            name: 'stale-branch',
            state: 'missing',
            requiresForce: false,
            worktrees: [
              {
                path: '/tmp/preview/worktrees/out-of-mana/stale-branch',
                folderUri: 'file:///tmp/preview/worktrees/out-of-mana/stale-branch',
                exists: false,
                inContainment: true,
                state: 'missing',
                branch: 'chore/old-spike',
                isDetached: false,
                isProtectedBranch: false,
                modifiedCount: 0,
                untrackedCount: 0,
                aheadCount: 0,
                behindCount: 0,
                hasUpstream: false,
                parentRepoPath: '/tmp/preview/out-of-mana',
                defaultBranch: 'main',
                error: null,
              },
            ],
          },
        ],
        conversations: {
          totalCount: 6,
          activeCount: 6,
          archivedCount: 0,
          archivedBytes: 0,
          lastUpdatedMs: now - 1 * DAY_MS,
          lastPromptedMs: now - 3 * DAY_MS,
          archivedConversations: [],
        },
        lastUpdatedMs: now - 1 * DAY_MS,
        lastPromptedMs: now - 3 * DAY_MS,
        hasCleanup: true,
      },
      {
        id: 'design-sandbox',
        name: 'design-sandbox',
        filePath: '/tmp/preview/projects/design-sandbox.json',
        mtimeMs: 1_735_080_000_000,
        projectResources: [
          { type: 'git', fsPath: '/tmp/preview/design-sandbox', defaultBranch: 'main' },
        ],
        environments: [
          {
            id: 'tokens-refresh',
            name: 'tokens-refresh',
            state: 'clean',
            requiresForce: false,
            worktrees: [
              {
                path: '/tmp/preview/worktrees/design-sandbox/tokens-refresh',
                folderUri: 'file:///tmp/preview/worktrees/design-sandbox/tokens-refresh',
                exists: true,
                inContainment: true,
                state: 'clean',
                branch: 'chore/tokens-refresh',
                isDetached: false,
                isProtectedBranch: false,
                modifiedCount: 0,
                untrackedCount: 0,
                aheadCount: 0,
                behindCount: 0,
                hasUpstream: true,
                parentRepoPath: '/tmp/preview/design-sandbox',
                defaultBranch: 'main',
                error: null,
              },
            ],
          },
        ],
        conversations: {
          totalCount: 4,
          activeCount: 3,
          archivedCount: 1,
          archivedBytes: 2_359_296,
          lastUpdatedMs: now - 6 * DAY_MS,
          lastPromptedMs: now - 9 * DAY_MS,
          archivedConversations: [
            { archivedAtMs: now - 95 * DAY_MS, diskBytes: 2_359_296, isRunning: false },
          ],
        },
        lastUpdatedMs: now - 6 * DAY_MS,
        lastPromptedMs: now - 9 * DAY_MS,
        hasCleanup: true,
      },
    ],
    cruft: {
      unreferencedWorktrees: [
        {
          repoDirName: 'agy-plugins',
          envDirName: 'orphan-spike',
          path: '/tmp/preview/worktrees/agy-plugins/orphan-spike',
          exists: true,
          inContainment: true,
          state: 'dirty',
          branch: 'spike/old-layout',
          isDetached: false,
          isProtectedBranch: false,
          modifiedCount: 1,
          untrackedCount: 0,
          aheadCount: 0,
          behindCount: 0,
          hasUpstream: false,
          parentRepoPath: '/tmp/preview/agy-plugins',
          defaultBranch: 'main',
          error: null,
        },
      ],
      backupFiles: [
        {
          name: 'agy-plugins.json.bak.1735000000000',
          path: '/tmp/preview/projects/agy-plugins.json.bak.1735000000000',
          sizeBytes: 4096,
          mtimeMs: now - 14 * DAY_MS,
        },
      ],
      emptyDirs: [
        {
          name: 'design-sandbox/stale-empty',
          path: '/tmp/preview/worktrees/design-sandbox/stale-empty',
        },
      ],
    },
    summary: {
      projectCount: 0,
      environmentCount: 0,
      dirtyCount: 0,
      unpushedCount: 0,
      missingCount: 0,
      cruftCount: 0,
      archivedConversationCount: 0,
      archivedConversationBytes: 0,
    },
  };

  return recomputeSummary(structuredClone(rawState));
}

function makeToolResponse(id, text, structuredContent, isError = false) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text }],
      structuredContent,
      isError,
    },
  };
}

function unreferencedNeedsForce(wt) {
  return Boolean(
    !wt.parentRepoPath ||
      wt.state === 'dirty' ||
      wt.state === 'unpushed' ||
      wt.state === 'non-git' ||
      wt.state === 'error',
  );
}

/**
 * Create an in-memory JSON-RPC handler implementing the MCP Apps host subset used by agy-project-manager.
 *
 * @param {ReturnType<typeof createPreviewFixtureState>} [initialState]
 */
export function createPreviewRpcHandler(initialState = createPreviewFixtureState()) {
  const state = structuredClone(initialState);
  recomputeSummary(state);

  function handleDeleteEnvironment(id, args = {}) {
    if (args.forceBranchOnly === true) {
      if (!args.repoPath || !args.branch) {
        return makeToolResponse(
          id,
          'forceBranchOnly requires non-empty repoPath and branch.',
          { ok: false, error: 'forceBranchOnly requires non-empty repoPath and branch.' },
          true,
        );
      }
      return makeToolResponse(id, `Force deleted branch "${args.branch}".`, {
        ok: true,
        deleted: true,
      });
    }

    const project = state.projects.find((p) => p.id === args.projectId);
    if (!project) {
      return makeToolResponse(id, `Project not found: ${args.projectId}`, {
        ok: false,
        envRemoved: false,
        worktreeRemoved: false,
        jsonUpdated: false,
        results: [],
        branchDeleteErrors: [],
        error: `Project not found: ${args.projectId}`,
      });
    }

    const envIndex = project.environments.findIndex((e) => e.id === args.envId);
    if (envIndex === -1) {
      return makeToolResponse(id, `Environment not found: ${args.envId}`, {
        ok: false,
        envRemoved: false,
        worktreeRemoved: false,
        jsonUpdated: false,
        results: [],
        branchDeleteErrors: [],
        error: `Environment not found: ${args.envId}`,
      });
    }

    const env = project.environments[envIndex];
    if (env.requiresForce && !args.force) {
      return makeToolResponse(
        id,
        `Environment ${env.id} requires force confirmation before deletion.`,
        {
          ok: false,
          requiresForce: true,
          envRemoved: false,
          worktreeRemoved: false,
          jsonUpdated: false,
          results: [],
          branchDeleteErrors: [],
          worktrees: structuredClone(env.worktrees),
        },
      );
    }

    project.environments.splice(envIndex, 1);
    project.mtimeMs += 1;
    recomputeSummary(state);

    return makeToolResponse(id, `Removed environment ${env.id}.`, {
      ok: true,
      envRemoved: true,
      worktreeRemoved: true,
      jsonUpdated: true,
      newMtimeMs: project.mtimeMs,
      results: env.worktrees.map((wt) => ({
        folderUri: wt.folderUri,
        path: wt.path,
        succeeded: true,
      })),
      branchDeleteErrors: [],
    });
  }

  function handlePruneOrphans(id, args = {}) {
    if (args.mode === 'missing-env') {
      const project = state.projects.find((p) => p.id === args.projectId);
      if (!project) {
        return makeToolResponse(id, `Project not found: ${args.projectId}`, {
          ok: false,
          removed: false,
          jsonUpdated: false,
          branchDeleteErrors: [],
          error: `Project not found: ${args.projectId}`,
        });
      }
      const envIndex = project.environments.findIndex((e) => e.id === args.envId);
      if (envIndex === -1) {
        return makeToolResponse(id, `Environment not found: ${args.envId}`, {
          ok: false,
          removed: false,
          jsonUpdated: false,
          branchDeleteErrors: [],
          error: `Environment not found: ${args.envId}`,
        });
      }
      const env = project.environments[envIndex];
      const remainingWorktrees = env.worktrees.filter((wt) => wt.state !== 'missing');
      if (remainingWorktrees.length === env.worktrees.length) {
        return makeToolResponse(id, 'Environment has no missing paths to prune', {
          ok: false,
          removed: false,
          jsonUpdated: false,
          branchDeleteErrors: [],
          error: 'Environment has no missing paths to prune',
        });
      }
      if (remainingWorktrees.length === 0) {
        project.environments.splice(envIndex, 1);
      } else {
        env.worktrees = remainingWorktrees;
      }
      project.mtimeMs += 1;
      recomputeSummary(state);

      return makeToolResponse(id, `Pruned missing environment references for ${env.id}.`, {
        ok: true,
        removed: true,
        jsonUpdated: true,
        newMtimeMs: project.mtimeMs,
        branchDeleteErrors: [],
      });
    }

    if (args.mode === 'unreferenced-worktree') {
      const idx = state.cruft.unreferencedWorktrees.findIndex(
        (wt) => wt.path === args.worktreePath,
      );
      if (idx === -1) {
        return makeToolResponse(id, 'Worktree path does not exist', {
          ok: false,
          removed: false,
          branchDeleteErrors: [],
          error: 'Worktree path does not exist',
        });
      }
      const wt = state.cruft.unreferencedWorktrees[idx];
      if (unreferencedNeedsForce(wt) && !args.force) {
        return makeToolResponse(
          id,
          `Worktree ${wt.path} requires force confirmation before removal.`,
          {
            ok: false,
            requiresForce: true,
            removed: false,
            branchDeleteErrors: [],
            status: structuredClone(wt),
          },
        );
      }
      state.cruft.unreferencedWorktrees.splice(idx, 1);
      recomputeSummary(state);

      return makeToolResponse(id, `Removed unreferenced worktree ${wt.path}.`, {
        ok: true,
        removed: true,
        branchDeleteErrors: [],
        status: structuredClone(wt),
      });
    }

    return makeToolResponse(
      id,
      `Unsupported pruneOrphans mode: ${String(args.mode)}`,
      {
        ok: false,
        removed: false,
        branchDeleteErrors: [],
        error: `Unsupported pruneOrphans mode: ${String(args.mode)}`,
      },
      true,
    );
  }

  function handleCleanupCruft(id, args = {}) {
    const backupSet = new Set(Array.isArray(args.backupPaths) ? args.backupPaths : []);
    const emptyDirSet = new Set(Array.isArray(args.emptyDirPaths) ? args.emptyDirPaths : []);
    const deleted = [];

    state.cruft.backupFiles = state.cruft.backupFiles.filter((item) => {
      if (backupSet.has(item.path)) {
        deleted.push(item.path);
        return false;
      }
      return true;
    });

    state.cruft.emptyDirs = state.cruft.emptyDirs.filter((item) => {
      if (emptyDirSet.has(item.path)) {
        deleted.push(item.path);
        return false;
      }
      return true;
    });

    recomputeSummary(state);
    return makeToolResponse(id, `Cleaned ${deleted.length} cruft item(s) with 0 error(s).`, {
      deleted,
      errors: [],
    });
  }

  function handlePurgeArchivedChats(id, args = {}) {
    const project = state.projects.find((p) => p.id === args.projectId);
    const amount = Number(args.amount);
    const unit = args.unit;
    const dryRun = Boolean(args.dryRun);

    if (
      !project ||
      !Number.isInteger(amount) ||
      amount < 1 ||
      amount > 3650 ||
      !Object.hasOwn(UNIT_MS, unit)
    ) {
      return makeToolResponse(
        id,
        'Invalid purge parameters.',
        {
          ok: false,
          dryRun,
          projectId: String(args.projectId ?? ''),
          cutoffMs: 0,
          matchedCount: 0,
          matchedBytes: 0,
          skippedRunningCount: 0,
          deletedCount: 0,
          freedBytes: 0,
          method: 'none',
          errors: [{ conversationId: '', message: 'Invalid projectId, amount, or unit.' }],
        },
        true,
      );
    }

    const cutoffMs = Date.now() - amount * UNIT_MS[unit];
    const archived = project.conversations.archivedConversations;
    let skippedRunningCount = 0;
    const matched = [];
    const remaining = [];

    for (const conv of archived) {
      if (conv.archivedAtMs !== null && conv.archivedAtMs <= cutoffMs) {
        if (conv.isRunning) {
          skippedRunningCount += 1;
          remaining.push(conv);
        } else {
          matched.push(conv);
        }
      } else {
        remaining.push(conv);
      }
    }

    const matchedCount = matched.length;
    const matchedBytes = matched.reduce((sum, conv) => sum + (conv.diskBytes || 0), 0);

    if (dryRun || matchedCount === 0) {
      return makeToolResponse(
        id,
        `Preview: ${matchedCount} archived conversation(s) matched (${matchedBytes} bytes).`,
        {
          ok: true,
          dryRun,
          projectId: project.id,
          cutoffMs,
          matchedCount,
          matchedBytes,
          skippedRunningCount,
          deletedCount: 0,
          freedBytes: 0,
          method: 'none',
          errors: [],
        },
      );
    }

    project.conversations.archivedConversations = remaining;
    project.conversations.totalCount = Math.max(
      project.conversations.activeCount,
      project.conversations.totalCount - matchedCount,
    );
    recomputeSummary(state);

    return makeToolResponse(
      id,
      `Purged ${matchedCount} archived conversation(s) (${matchedBytes} bytes via disk).`,
      {
        ok: true,
        dryRun: false,
        projectId: project.id,
        cutoffMs,
        matchedCount,
        matchedBytes,
        skippedRunningCount,
        deletedCount: matchedCount,
        freedBytes: matchedBytes,
        method: 'disk',
        errors: [],
      },
    );
  }

  return function handleRpc(msg, { theme = 'light' } = {}) {
    if (!msg || typeof msg !== 'object') {
      return null;
    }
    // JSON-RPC notifications have no `id` and expect no reply.
    if (msg.id === undefined) {
      return null;
    }

    const activeTheme = normalizeTheme(theme);

    if (msg.method === 'ui/initialize') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          hostInfo: {
            name: 'agy-preview-host',
            version: '0.1.0',
          },
          hostCapabilities: {
            serverTools: {},
            openLinks: {},
          },
          hostContext: {
            theme: activeTheme,
            displayMode: 'inline',
            styles: {
              variables: { ...HOST_THEME_VARS[activeTheme] },
            },
          },
        },
      };
    }

    if (msg.method === 'ui/open-link' || msg.method === 'ping') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {},
      };
    }

    if (msg.method === 'tools/call') {
      const toolName = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      switch (toolName) {
        case 'app_get_state': {
          const snapshot = structuredClone(state);
          return makeToolResponse(msg.id, formatSummaryText(snapshot.summary), snapshot);
        }
        case 'app_delete_environment':
          return handleDeleteEnvironment(msg.id, args);
        case 'app_prune_orphans':
          return handlePruneOrphans(msg.id, args);
        case 'app_cleanup_cruft':
          return handleCleanupCruft(msg.id, args);
        case 'app_purge_archived_chats':
          return handlePurgeArchivedChats(msg.id, args);
        default:
          return makeToolResponse(
            msg.id,
            `Unknown tool: ${String(toolName)}`,
            { ok: false, error: `Unknown tool: ${String(toolName)}` },
            true,
          );
      }
    }

    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code: -32601,
        message: `Method not found: ${String(msg.method)}`,
      },
    };
  };
}

function buildMockHostHtml(initialTheme) {
  const theme = normalizeTheme(initialTheme);
  const bg = HOST_THEME_VARS[theme]['--color-background-primary'];
  const serializedVars = JSON.stringify(HOST_THEME_VARS);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AGY Project Manager — Preview Host</title>
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: 100vw;
        height: 100vh;
        overflow: hidden;
        background: ${bg};
      }
      #app-frame {
        display: block;
        width: 100vw;
        height: 100vh;
        border: 0;
      }
    </style>
  </head>
  <body>
    <iframe id="app-frame" src="/app.html" title="AGY Project Manager"></iframe>
    <script>
      (() => {
        const HOST_THEME_VARS = ${serializedVars};
        const frame = document.getElementById('app-frame');
        let currentTheme = ${JSON.stringify(theme)};

        window.addEventListener('message', async (event) => {
          const msg = event.data;
          if (!msg || typeof msg !== 'object') return;

          if (msg.type === 'theme-change' && (msg.theme === 'light' || msg.theme === 'dark')) {
            currentTheme = msg.theme;
            document.body.style.background = HOST_THEME_VARS[currentTheme]['--color-background-primary'];
            frame.contentWindow?.postMessage({
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: {
                theme: currentTheme,
                styles: { variables: HOST_THEME_VARS[currentTheme] },
              },
            }, '*');
            return;
          }

          if (event.source !== frame.contentWindow || msg.jsonrpc !== '2.0') return;

          try {
            const res = await fetch('/__preview/rpc?theme=' + encodeURIComponent(currentTheme), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(msg),
            });
            if (res.status === 204 || msg.id === undefined) return;
            const reply = await res.json();
            frame.contentWindow?.postMessage(reply, '*');
          } catch (err) {
            if (msg.id !== undefined) {
              frame.contentWindow?.postMessage({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: err?.message || String(err) },
              }, '*');
            }
          }
        });
      })();
    </script>
  </body>
</html>
`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_RPC_BODY_BYTES) {
        aborted = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function parsePort(argv, processEnv = process.env) {
  let rawPort;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') {
      rawPort = argv[i + 1];
      if (rawPort === undefined || rawPort === '') {
        throw new Error('Missing value for --port');
      }
      i += 1;
    } else if (arg.startsWith('--port=')) {
      rawPort = arg.slice('--port='.length);
      if (rawPort === '') {
        throw new Error('Missing value for --port');
      }
    }
  }

  if (rawPort === undefined && processEnv.PORT !== undefined && processEnv.PORT !== '') {
    rawPort = processEnv.PORT;
  }

  if (rawPort === undefined) {
    return DEFAULT_PORT;
  }

  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid port: "${rawPort}". Expected an integer between 0 and 65535.`);
  }

  const parsed = Number(rawPort);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port: "${rawPort}". Expected an integer between 0 and 65535.`);
  }
  return parsed;
}

/**
 * Start a mock MCP Apps host server for agy-project-manager strictly on 127.0.0.1.
 *
 * @param {object} [options]
 * @param {number} [options.port=4820]
 * @param {string} [options.appHtmlPath]
 * @returns {Promise<{ port: number, lightUrl: string, darkUrl: string, close: () => Promise<void> }>}
 */
export async function startPreview({
  port = DEFAULT_PORT,
  appHtmlPath = DEFAULT_APP_HTML_PATH,
} = {}) {
  if (!fs.existsSync(appHtmlPath)) {
    throw new Error(
      'agy-project-manager is not built. Run "pnpm nx run agy-project-manager:build" first.',
    );
  }

  const rpc = createPreviewRpcHandler(createPreviewFixtureState());

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${BIND_HOST}`);
    const { pathname, searchParams } = reqUrl;

    if (req.method === 'GET' && pathname === '/') {
      const theme = normalizeTheme(searchParams.get('theme'));
      const html = buildMockHostHtml(theme);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/app.html') {
      try {
        const html = fs.readFileSync(appHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to read built app HTML: ${err?.message || String(err)}`);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/__preview/rpc') {
      let msg;
      try {
        msg = await readJsonBody(req);
      } catch (err) {
        const status = err?.statusCode || 400;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message } }));
        return;
      }

      const theme = normalizeTheme(searchParams.get('theme'));
      const reply = rpc(msg, { theme });
      if (reply === null) {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(reply));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const lightUrl = `http://${BIND_HOST}:${actualPort}/?theme=light`;
  const darkUrl = `http://${BIND_HOST}:${actualPort}/?theme=dark`;

  let closePromise = null;
  const close = () => {
    if (!closePromise) {
      closePromise = new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    return closePromise;
  };

  return { port: actualPort, lightUrl, darkUrl, close };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  let port;
  try {
    port = parsePort(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[agy-project-manager:preview] ${err.message}`);
    process.exit(1);
  }

  try {
    const preview = await startPreview({ port });
    console.log(`[agy-project-manager:preview] Light: ${preview.lightUrl}`);
    console.log(`[agy-project-manager:preview] Dark:  ${preview.darkUrl}`);

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      preview.close().finally(() => process.exit(0));
    };

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (err) {
    console.error('[agy-project-manager:preview] Failed to start preview:', err);
    process.exit(1);
  }
}
