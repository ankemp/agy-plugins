const DAY_MS = 86_400_000;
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
    '--color-text-tertiary': '#5c6a78',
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

export function computeCruftCounts(cruft) {
  const unreferencedWorktrees = cruft.unreferencedWorktrees.length;
  const backupFiles = cruft.backupFiles.length;
  const emptyDirs = cruft.emptyDirs.length;
  return {
    unreferencedWorktrees,
    backupFiles,
    emptyDirs,
    total: unreferencedWorktrees + backupFiles + emptyDirs,
  };
}

export function recomputeSummary(state) {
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

  const cruftCounts = computeCruftCounts(state.cruft);
  state.cruft.counts = cruftCounts;
  state.cruft.detailsLoaded = true;

  state.summary = {
    projectCount: state.projects.length,
    environmentCount,
    dirtyCount,
    unpushedCount,
    missingCount,
    cruftCount: cruftCounts.total,
    archivedConversationCount,
    archivedConversationBytes,
  };
  return state;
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
