import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeProjectHasCleanup,
  recomputeStateSummary,
  reconcilePruneMissingEnv,
  reconcileDeleteEnvironment,
  reconcileDeleteUnreferencedWorktree,
  reconcileCleanupCruft,
  reconcilePurgeArchived,
  createMutationHandlers,
} from '../src/ui/reconcile-state.mjs';
import {
  getFullState,
  deleteEnvironment,
  pruneOrphans,
  cleanupCruft,
  purgeArchivedConversations,
} from '../src/core/operations.mjs';
import { pathToFileUri } from '../src/core/paths.mjs';
import {
  createTestSandbox,
  createGitRepoWithWorktree,
  writeProjectJson,
  createConversationDb,
  writeAnnotationPbtxt,
} from './helpers.mjs';

function makeSampleState() {
  const projects = [
    {
      id: 'p1',
      name: 'Alpha',
      filePath: '/tmp/projects/p1.json',
      mtimeMs: 1_000,
      lastUpdatedMs: 5_000,
      lastPromptedMs: 4_500,
      hasCleanup: true,
      environments: [
        { id: 'e-clean', name: 'clean-env', state: 'clean', requiresForce: false, worktrees: [] },
        { id: 'e-dirty', name: 'dirty-env', state: 'dirty', requiresForce: true, worktrees: [] },
        {
          id: 'e-missing',
          name: 'missing-env',
          state: 'missing',
          requiresForce: false,
          worktrees: [],
        },
      ],
      conversations: {
        totalCount: 5,
        activeCount: 1,
        archivedCount: 4,
        archivedBytes: 1_000,
        lastUpdatedMs: 5_000,
        lastPromptedMs: 4_500,
        archivedConversations: [
          { archivedAtMs: 100, diskBytes: 300, isRunning: false },
          { archivedAtMs: 200, diskBytes: 250, isRunning: true },
          { archivedAtMs: 300, diskBytes: 200, isRunning: false },
          { archivedAtMs: null, diskBytes: 250, isRunning: false },
        ],
      },
    },
    {
      id: 'p2',
      name: 'Beta',
      filePath: '/tmp/projects/p2.json',
      mtimeMs: 2_000,
      lastUpdatedMs: 2_000,
      lastPromptedMs: null,
      hasCleanup: true,
      environments: [
        {
          id: 'e-unpushed',
          name: 'unpushed-env',
          state: 'unpushed',
          requiresForce: true,
          worktrees: [],
        },
      ],
      conversations: {
        totalCount: 0,
        activeCount: 0,
        archivedCount: 0,
        archivedBytes: 0,
        lastUpdatedMs: null,
        lastPromptedMs: null,
        archivedConversations: [],
      },
    },
  ];

  const cruft = {
    unreferencedWorktrees: [
      { path: '/tmp/wt/repo/orphan-1', repoDirName: 'repo', envDirName: 'orphan-1' },
      { path: '/tmp/wt/repo/orphan-2', repoDirName: 'repo', envDirName: 'orphan-2' },
    ],
    backupFiles: [
      { path: '/tmp/projects/p1.json.bak.1', name: 'p1.json.bak.1' },
      { path: '/tmp/projects/p2.json.bak.2', name: 'p2.json.bak.2' },
    ],
    emptyDirs: [
      { path: '/tmp/wt/empty-a', name: 'empty-a' },
      { path: '/tmp/wt/empty-b', name: 'empty-b' },
    ],
  };

  return {
    projects,
    cruft,
    summary: recomputeStateSummary(projects, cruft),
  };
}

function makeHarness(initialData = makeSampleState()) {
  const state = {
    data: structuredClone(initialData),
    busyKey: null,
    error: null,
    modal: null,
    inlineConfirm: null,
    lastFocusEl: null,
    branchErrors: [],
  };

  const calls = [];
  const fetchCalls = [];
  const toasts = [];
  const branchErrorsAdded = [];
  const modalsOpened = [];
  let syncCruftCount = 0;
  let renderCount = 0;
  let renderModalCount = 0;
  let focusModalCancelCount = 0;
  let nextToolResult = async () => ({ structuredContent: { ok: true } });

  const handlers = createMutationHandlers({
    state,
    callServerTool: async (req) => {
      calls.push(req);
      return nextToolResult(req);
    },
    fetchState: async (opts) => {
      fetchCalls.push(opts);
    },
    syncCruftSelections: () => {
      syncCruftCount += 1;
    },
    addBranchErrors: (errs) => {
      if (Array.isArray(errs) && errs.length > 0) {
        branchErrorsAdded.push(...errs);
      }
    },
    showToast: (text, tone = 'success') => {
      toasts.push({ text, tone });
    },
    openModal: (modalData) => {
      state.modal = modalData;
      modalsOpened.push(modalData);
    },
    render: () => {
      renderCount += 1;
    },
    renderModal: () => {
      renderModalCount += 1;
    },
    focusModalCancel: () => {
      focusModalCancelCount += 1;
    },
    formatBytes: (bytes) => `${bytes} B`,
    parsePurgeAmount: (raw) => {
      const n = Number(raw);
      return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : null;
    },
  });

  return {
    state,
    handlers,
    calls,
    fetchCalls,
    toasts,
    branchErrorsAdded,
    modalsOpened,
    getCounts: () => ({
      syncCruftCount,
      renderCount,
      renderModalCount,
      focusModalCancelCount,
    }),
    setToolResponder(fn) {
      nextToolResult = fn;
    },
  };
}

test('pure reconciliation functions update state immutably and recompute hasCleanup, lastUpdatedMs, and summary', () => {
  const initial = makeSampleState();
  assert.deepEqual(initial.summary, {
    projectCount: 2,
    environmentCount: 4,
    dirtyCount: 1,
    unpushedCount: 1,
    missingCount: 1,
    cruftCount: 6,
    archivedConversationCount: 4,
    archivedConversationBytes: 1_000,
  });

  // 1. reconcilePruneMissingEnv preserves lastUpdatedMs when conversations.lastUpdatedMs is non-null
  const afterPrune = reconcilePruneMissingEnv(initial, {
    projectId: 'p1',
    envId: 'e-missing',
    newMtimeMs: 9_999,
  });
  assert.notEqual(afterPrune, initial);
  assert.equal(initial.projects[0].environments.length, 3, 'input state must not be mutated');
  const p1Pruned = afterPrune.projects[0];
  assert.deepEqual(
    p1Pruned.environments.map((e) => e.id),
    ['e-clean', 'e-dirty'],
  );
  assert.equal(p1Pruned.mtimeMs, 9_999);
  assert.equal(p1Pruned.lastUpdatedMs, 5_000);
  assert.equal(p1Pruned.hasCleanup, true);
  assert.equal(afterPrune.summary.environmentCount, 3);
  assert.equal(afterPrune.summary.missingCount, 0);

  // 2. reconcileDeleteEnvironment updates lastUpdatedMs when conversations.lastUpdatedMs is null
  const afterDelP2 = reconcileDeleteEnvironment(afterPrune, {
    projectId: 'p2',
    envId: 'e-unpushed',
    newMtimeMs: 8_888,
  });
  const p2Deleted = afterDelP2.projects[1];
  assert.equal(p2Deleted.environments.length, 0);
  assert.equal(p2Deleted.mtimeMs, 8_888);
  assert.equal(p2Deleted.lastUpdatedMs, 8_888);
  assert.equal(p2Deleted.hasCleanup, false);
  assert.equal(afterDelP2.summary.environmentCount, 2);
  assert.equal(afterDelP2.summary.unpushedCount, 0);

  // 3. reconcileDeleteUnreferencedWorktree removes matching path and decrements cruftCount
  const afterOrphan = reconcileDeleteUnreferencedWorktree(afterDelP2, {
    worktreePath: '/tmp/wt/repo/orphan-1',
  });
  assert.deepEqual(
    afterOrphan.cruft.unreferencedWorktrees.map((w) => w.path),
    ['/tmp/wt/repo/orphan-2'],
  );
  assert.equal(afterOrphan.summary.cruftCount, 5);

  // 4. reconcileCleanupCruft filters deleted backupFiles and emptyDirs
  const afterCruft = reconcileCleanupCruft(afterOrphan, {
    deleted: ['/tmp/projects/p1.json.bak.1', '/tmp/wt/empty-b'],
  });
  assert.deepEqual(
    afterCruft.cruft.backupFiles.map((b) => b.path),
    ['/tmp/projects/p2.json.bak.2'],
  );
  assert.deepEqual(
    afterCruft.cruft.emptyDirs.map((d) => d.path),
    ['/tmp/wt/empty-a'],
  );
  assert.equal(afterCruft.summary.cruftCount, 3);

  // 5. reconcilePurgeArchived filters with cutoffMs and !isRunning, subtracts counts/bytes clamped at 0
  const afterPurge = reconcilePurgeArchived(afterCruft, {
    projectId: 'p1',
    cutoffMs: 250,
    deletedCount: 1,
    freedBytes: 300,
  });
  const p1Purged = afterPurge.projects[0];
  assert.deepEqual(
    p1Purged.conversations.archivedConversations.map((c) => c.archivedAtMs),
    [200, 300, null],
  );
  assert.equal(p1Purged.conversations.archivedCount, 3);
  assert.equal(p1Purged.conversations.totalCount, 4);
  assert.equal(p1Purged.conversations.archivedBytes, 700);
  assert.equal(afterPurge.summary.archivedConversationCount, 3);
  assert.equal(afterPurge.summary.archivedConversationBytes, 700);

  // Clamping at zero when freedBytes > archivedBytes (e.g. brain bytes included in purge)
  const afterOverPurge = reconcilePurgeArchived(afterPurge, {
    projectId: 'p1',
    cutoffMs: 500,
    deletedCount: 10,
    freedBytes: 99_999,
  });
  assert.equal(afterOverPurge.projects[0].conversations.archivedCount, 0);
  assert.equal(afterOverPurge.projects[0].conversations.totalCount, 0);
  assert.equal(afterOverPurge.projects[0].conversations.archivedBytes, 0);
  assert.equal(afterOverPurge.summary.archivedConversationCount, 0);
  assert.equal(afterOverPurge.summary.archivedConversationBytes, 0);

  // Null/invalid data guard and computeProjectHasCleanup edge cases
  assert.equal(reconcilePruneMissingEnv(null, { projectId: 'p1', envId: 'e1' }), null);
  assert.equal(reconcileDeleteUnreferencedWorktree(null, { worktreePath: '/x' }), null);
  assert.equal(reconcileCleanupCruft(null, { deleted: [] }), null);
  assert.equal(reconcilePurgeArchived(null, { projectId: 'p1' }), null);
  assert.equal(
    computeProjectHasCleanup({
      environments: [{ state: 'clean' }],
      conversations: { archivedCount: 0 },
    }),
    false,
  );
  assert.equal(
    computeProjectHasCleanup({
      environments: [{ state: 'clean' }],
      conversations: { archivedCount: 1 },
    }),
    true,
  );
});

test('all five mutation handlers reconcile locally with zero app_get_state calls on normal success', async () => {
  const h = makeHarness();

  // 1. handlePruneMissingEnv
  h.setToolResponder(async () => ({
    structuredContent: {
      ok: true,
      removed: true,
      jsonUpdated: true,
      newMtimeMs: 1_500,
      branchDeleteErrors: [],
    },
  }));
  await h.handlers.handlePruneMissingEnv(
    h.state.data.projects[0],
    h.state.data.projects[0].environments[2],
  );
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.state.busyKey, null);
  assert.equal(h.state.data.projects[0].mtimeMs, 1_500);
  assert.equal(h.state.data.summary.missingCount, 0);
  assert.equal(h.state.data.summary.environmentCount, 3);

  // 2. submitDeleteEnvironment (full success with branchDeleteErrors still reconciles locally)
  h.setToolResponder(async () => ({
    structuredContent: {
      ok: true,
      envRemoved: true,
      worktreeRemoved: true,
      jsonUpdated: true,
      newMtimeMs: 2_500,
      results: [{ folderUri: 'file:///wt', succeeded: true }],
      branchDeleteErrors: [{ code: 'UNMERGED_BRANCH', branch: 'feat', repoPath: '/repo' }],
    },
  }));
  await h.handlers.submitDeleteEnvironment({
    projectId: 'p2',
    envId: 'e-unpushed',
    envName: 'unpushed-env',
    expectedMtimeMs: 2_000,
    force: true,
    deleteBranch: true,
  });
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.state.busyKey, null);
  assert.equal(h.state.data.projects[1].environments.length, 0);
  assert.equal(h.state.data.projects[1].mtimeMs, 2_500);
  assert.equal(h.state.data.projects[1].lastUpdatedMs, 2_500);
  assert.equal(h.state.data.projects[1].hasCleanup, false);
  assert.equal(h.state.data.summary.unpushedCount, 0);
  assert.equal(h.branchErrorsAdded.length, 1);
  assert.equal(h.toasts.at(-1)?.tone, 'warning');

  // 3. submitDeleteUnreferencedWorktree
  h.setToolResponder(async () => ({
    structuredContent: {
      ok: true,
      removed: true,
      branchDeleteErrors: [],
      status: { path: '/tmp/wt/repo/orphan-1' },
    },
  }));
  await h.handlers.submitDeleteUnreferencedWorktree({
    worktree: h.state.data.cruft.unreferencedWorktrees[0],
    force: false,
    deleteBranch: false,
  });
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.state.busyKey, null);
  assert.equal(h.state.data.cruft.unreferencedWorktrees.length, 1);
  assert.equal(h.state.data.summary.cruftCount, 5);

  // 4. handleCleanupCruft (zero errors)
  h.setToolResponder(async () => ({
    structuredContent: {
      deleted: ['/tmp/projects/p1.json.bak.1', '/tmp/wt/empty-a'],
      errors: [],
    },
  }));
  await h.handlers.handleCleanupCruft(['/tmp/projects/p1.json.bak.1'], ['/tmp/wt/empty-a']);
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.state.busyKey, null);
  assert.equal(h.getCounts().syncCruftCount, 1);
  assert.equal(h.state.data.cruft.backupFiles.length, 1);
  assert.equal(h.state.data.cruft.emptyDirs.length, 1);
  assert.equal(h.state.data.summary.cruftCount, 3);

  // 5. submitPurgeArchived (zero errors)
  h.setToolResponder(async () => ({
    structuredContent: {
      ok: true,
      projectId: 'p1',
      cutoffMs: 250,
      deletedCount: 1,
      freedBytes: 300,
      errors: [],
    },
  }));
  await h.handlers.submitPurgeArchived(h.state.data.projects[0], 30, 'days');
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.state.busyKey, null);
  assert.equal(h.state.data.projects[0].conversations.archivedCount, 3);
  assert.equal(h.state.data.projects[0].conversations.archivedBytes, 700);
  assert.equal(h.state.data.summary.archivedConversationCount, 3);
  assert.equal(h.state.data.summary.archivedConversationBytes, 700);

  // Confirm no app_get_state tool calls were made at all
  assert.equal(
    h.calls.some((c) => c.name === 'app_get_state'),
    false,
  );
});

test('mutation handlers fall back to fetchState({ silent: true, preserveError: true }) on MTIME_CONFLICT and partial failures', async () => {
  // 1. handlePruneMissingEnv -> MTIME_CONFLICT
  {
    const h = makeHarness();
    h.setToolResponder(async () => ({
      structuredContent: { ok: false, error: 'MTIME_CONFLICT' },
    }));
    await h.handlers.handlePruneMissingEnv(
      h.state.data.projects[0],
      h.state.data.projects[0].environments[2],
    );
    assert.deepEqual(h.fetchCalls, [{ silent: true, preserveError: true }]);
    assert.match(h.state.error, /modified externally/);
    assert.equal(h.state.busyKey, null);
  }

  // 2. submitDeleteEnvironment -> MTIME_CONFLICT
  {
    const h = makeHarness();
    h.setToolResponder(async () => ({
      structuredContent: { ok: false, error: 'MTIME_CONFLICT' },
    }));
    await h.handlers.submitDeleteEnvironment({
      projectId: 'p1',
      envId: 'e-dirty',
      envName: 'dirty-env',
      expectedMtimeMs: 1_000,
      force: true,
      deleteBranch: false,
    });
    assert.deepEqual(h.fetchCalls, [{ silent: true, preserveError: true }]);
    assert.match(h.state.error, /modified externally/);
    assert.equal(h.state.busyKey, null);
  }

  // 3. submitDeleteEnvironment -> partial failure (!sc.ok, envRemoved: false, jsonUpdated: true)
  {
    const h = makeHarness();
    h.setToolResponder(async () => ({
      structuredContent: {
        ok: false,
        envRemoved: false,
        jsonUpdated: true,
        newMtimeMs: 1_100,
        error: 'worktree locked',
        branchDeleteErrors: [],
      },
    }));
    await h.handlers.submitDeleteEnvironment({
      projectId: 'p1',
      envId: 'e-dirty',
      envName: 'dirty-env',
      expectedMtimeMs: 1_000,
      force: true,
      deleteBranch: false,
    });
    assert.deepEqual(h.fetchCalls, [{ silent: true, preserveError: true }]);
    assert.match(h.state.error, /Partial failure: worktree locked/);
    assert.equal(h.state.busyKey, null);
  }

  // 4. submitDeleteEnvironment -> sc.ok: true but sc.envRemoved: false
  {
    const h = makeHarness();
    h.setToolResponder(async () => ({
      structuredContent: {
        ok: true,
        envRemoved: false,
        jsonUpdated: true,
        newMtimeMs: 1_100,
        branchDeleteErrors: [],
      },
    }));
    await h.handlers.submitDeleteEnvironment({
      projectId: 'p1',
      envId: 'e-dirty',
      envName: 'dirty-env',
      expectedMtimeMs: 1_000,
      force: true,
      deleteBranch: false,
    });
    assert.deepEqual(h.fetchCalls, [{ silent: true, preserveError: true }]);
    assert.equal(h.state.busyKey, null);
  }

  // 5. submitDeleteEnvironment -> requiresForce opens modal without fetchState
  {
    const h = makeHarness();
    h.setToolResponder(async () => ({
      structuredContent: { ok: false, requiresForce: true, worktrees: [] },
    }));
    await h.handlers.submitDeleteEnvironment({
      projectId: 'p1',
      envId: 'e-dirty',
      envName: 'dirty-env',
      expectedMtimeMs: 1_000,
      force: false,
      deleteBranch: false,
    });
    assert.equal(h.fetchCalls.length, 0);
    assert.equal(h.modalsOpened.length, 1);
    assert.equal(h.modalsOpened[0].kind, 'env');
    assert.equal(h.state.busyKey, null);
  }

  // 6. handleCleanupCruft -> partial errors
  {
    const h = makeHarness();
    h.setToolResponder(async () => ({
      structuredContent: {
        deleted: ['/tmp/projects/p1.json.bak.1'],
        errors: [{ path: '/tmp/wt/empty-a', message: 'Directory is not empty' }],
      },
    }));
    await h.handlers.handleCleanupCruft(['/tmp/projects/p1.json.bak.1'], ['/tmp/wt/empty-a']);
    assert.deepEqual(h.fetchCalls, [{ silent: true, preserveError: true }]);
    assert.match(h.state.error, /Directory is not empty/);
    assert.equal(h.state.busyKey, null);
  }

  // 7. submitPurgeArchived -> partial failure
  {
    const h = makeHarness();
    h.setToolResponder(async () => ({
      structuredContent: {
        ok: false,
        deletedCount: 1,
        freedBytes: 300,
        errors: [{ conversationId: 'c2', message: 'EACCES' }],
      },
    }));
    await h.handlers.submitPurgeArchived(h.state.data.projects[0], 30, 'days');
    assert.deepEqual(h.fetchCalls, [{ silent: true, preserveError: true }]);
    assert.match(h.state.error, /EACCES/);
    assert.equal(h.state.busyKey, null);
  }

  // 8. submitPurgeArchived -> thrown transport error
  {
    const h = makeHarness();
    h.setToolResponder(async () => {
      throw new Error('RPC timeout');
    });
    await h.handlers.submitPurgeArchived(h.state.data.projects[0], 30, 'days');
    assert.deepEqual(h.fetchCalls, [{ silent: true, preserveError: true }]);
    assert.equal(h.state.error, 'RPC timeout');
    assert.equal(h.state.busyKey, null);
  }
});

test('local reconciliation matches getFullState output after each real backend mutation', async () => {
  const sb = await createTestSandbox();
  try {
    const config = {
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      antigravityDir: sb.rootDir,
    };

    // Seed two git worktrees for active project + one unreferenced orphan worktree
    const activeWt = await createGitRepoWithWorktree(sb, 'app-repo', 'env-active', {
      withRemote: true,
    });
    const orphanWt = await createGitRepoWithWorktree(sb, 'orphan-repo', 'env-orphan', {
      withRemote: true,
    });
    // Keep a second sibling directory inside orphan-repo so removing env-orphan does not leave an empty parent dir
    const keepSiblingDir = path.join(sb.worktreesDir, 'orphan-repo', 'keep-non-empty');
    await fs.mkdir(keepSiblingDir, { recursive: true });
    await fs.writeFile(path.join(keepSiblingDir, 'keep.txt'), 'keep');

    const missingPath = path.join(sb.worktreesDir, 'app-repo', 'env-missing');
    await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'App Repo',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri(activeWt.repoPath), defaultBranch: 'main' } },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e-active',
            name: 'env-active',
            resources: { resources: [{ folderUri: pathToFileUri(activeWt.worktreePath) }] },
          },
          {
            id: 'e-missing',
            name: 'env-missing',
            resources: { resources: [{ folderUri: pathToFileUri(missingPath) }] },
          },
        ],
      },
    });
    await writeProjectJson(sb.projectsDir, 'p2.json', {
      id: 'p2',
      name: 'Sibling Holder',
      environments: {
        environments: [
          {
            id: 'e-keep',
            name: 'keep-non-empty',
            resources: { resources: [{ folderUri: pathToFileUri(keepSiblingDir) }] },
          },
        ],
      },
    });

    // Seed backup file and empty directory
    const backupPath = path.join(sb.projectsDir, 'p1.json.bak.1700000000000');
    await fs.writeFile(backupPath, '{}');
    const emptyDirPath = path.join(sb.worktreesDir, 'empty-dir-1');
    await fs.mkdir(emptyDirPath, { recursive: true });

    // Seed conversations for p1 (one old archived, one recent archived, one active)
    const nowMs = Date.UTC(2026, 11, 20, 0, 0, 0);
    const oldIso = new Date(nowMs - 45 * 86_400_000).toISOString();
    const recentIso = new Date(nowMs - 2 * 86_400_000).toISOString();
    const convDir = path.join(sb.rootDir, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    await fs.writeFile(path.join(convDir, 'conv-old.db'), 'x'.repeat(512));
    await fs.writeFile(path.join(convDir, 'conv-recent.db'), 'y'.repeat(256));
    await fs.writeFile(path.join(convDir, 'conv-active.db'), 'z'.repeat(128));
    await writeAnnotationPbtxt(
      sb.rootDir,
      'conv-old',
      `archived: true\narchived_at: "${oldIso}"\ntitle: "Old chat"\n`,
    );
    await writeAnnotationPbtxt(
      sb.rootDir,
      'conv-recent',
      `archived: true\narchived_at: "${recentIso}"\ntitle: "Recent chat"\n`,
    );
    createConversationDb(sb.rootDir, [
      {
        conversation_id: 'conv-old',
        project_id: 'p1',
        title: 'Old chat',
        last_modified_time: oldIso,
        last_user_input_time: oldIso,
      },
      {
        conversation_id: 'conv-recent',
        project_id: 'p1',
        title: 'Recent chat',
        last_modified_time: recentIso,
        last_user_input_time: recentIso,
      },
      {
        conversation_id: 'conv-active',
        project_id: 'p1',
        title: 'Active chat',
        last_modified_time: recentIso,
        last_user_input_time: recentIso,
      },
    ]);

    let uiState = await getFullState(config);

    // 1. Prune missing environment
    const p1BeforePrune = uiState.projects.find((p) => p.id === 'p1');
    const pruneRes = await pruneOrphans(config, {
      mode: 'missing-env',
      projectId: 'p1',
      envId: 'e-missing',
      expectedMtimeMs: p1BeforePrune.mtimeMs,
    });
    assert.equal(pruneRes.ok, true);
    uiState = reconcilePruneMissingEnv(uiState, {
      projectId: 'p1',
      envId: 'e-missing',
      newMtimeMs: pruneRes.newMtimeMs,
    });
    const diskAfterPrune = await getFullState(config);
    assert.deepEqual(uiState.summary, diskAfterPrune.summary);
    assert.equal(
      uiState.projects.find((p) => p.id === 'p1').mtimeMs,
      diskAfterPrune.projects.find((p) => p.id === 'p1').mtimeMs,
    );
    assert.equal(
      uiState.projects.find((p) => p.id === 'p1').hasCleanup,
      diskAfterPrune.projects.find((p) => p.id === 'p1').hasCleanup,
    );

    // 2. Delete active environment (keep a placeholder file in app-repo parent? no, wait: app-repo becomes empty if last worktree removed;
    //    so create a sibling or assert non-empty-dir summary fields; let's check after cleanup!)
    await fs.writeFile(path.join(sb.worktreesDir, 'app-repo', '.keep'), 'stay');
    const p1BeforeDel = uiState.projects.find((p) => p.id === 'p1');
    const delRes = await deleteEnvironment(config, {
      projectId: 'p1',
      envId: 'e-active',
      expectedMtimeMs: p1BeforeDel.mtimeMs,
      force: false,
      deleteBranch: false,
    });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.envRemoved, true);
    uiState = reconcileDeleteEnvironment(uiState, {
      projectId: 'p1',
      envId: 'e-active',
      newMtimeMs: delRes.newMtimeMs,
    });
    const diskAfterDel = await getFullState(config);
    assert.deepEqual(uiState.summary, diskAfterDel.summary);
    assert.equal(
      uiState.projects.find((p) => p.id === 'p1').mtimeMs,
      diskAfterDel.projects.find((p) => p.id === 'p1').mtimeMs,
    );
    assert.equal(
      uiState.projects.find((p) => p.id === 'p1').hasCleanup,
      diskAfterDel.projects.find((p) => p.id === 'p1').hasCleanup,
    );

    // 3. Delete unreferenced worktree
    const orphanRes = await pruneOrphans(config, {
      mode: 'unreferenced-worktree',
      worktreePath: orphanWt.worktreePath,
      force: false,
      deleteBranch: false,
    });
    assert.equal(orphanRes.ok, true);
    uiState = reconcileDeleteUnreferencedWorktree(uiState, {
      worktreePath: orphanWt.worktreePath,
    });
    const diskAfterOrphan = await getFullState(config);
    assert.deepEqual(uiState.summary, diskAfterOrphan.summary);
    assert.equal(
      uiState.cruft.unreferencedWorktrees.length,
      diskAfterOrphan.cruft.unreferencedWorktrees.length,
    );

    // 4. Cleanup cruft (backup file + empty dir)
    const cruftRes = await cleanupCruft(config, {
      backupPaths: [backupPath],
      emptyDirPaths: [emptyDirPath],
    });
    assert.equal(cruftRes.errors.length, 0);
    uiState = reconcileCleanupCruft(uiState, { deleted: cruftRes.deleted });
    const diskAfterCruft = await getFullState(config);
    assert.deepEqual(uiState.summary, diskAfterCruft.summary);
    assert.deepEqual(uiState.cruft, diskAfterCruft.cruft);

    // 5. Purge archived conversations older than 30 days
    const purgeRes = await purgeArchivedConversations(config, {
      projectId: 'p1',
      amount: 30,
      unit: 'days',
      dryRun: false,
      nowMs,
      env: {},
    });
    assert.equal(purgeRes.ok, true);
    assert.equal(purgeRes.deletedCount, 1);
    uiState = reconcilePurgeArchived(uiState, {
      projectId: 'p1',
      cutoffMs: purgeRes.cutoffMs,
      deletedCount: purgeRes.deletedCount,
      freedBytes: purgeRes.freedBytes,
    });
    const diskAfterPurge = await getFullState(config);
    assert.deepEqual(uiState.summary, diskAfterPurge.summary);
    assert.equal(
      uiState.projects.find((p) => p.id === 'p1').conversations.archivedCount,
      diskAfterPurge.projects.find((p) => p.id === 'p1').conversations.archivedCount,
    );
    assert.equal(
      uiState.projects.find((p) => p.id === 'p1').conversations.archivedBytes,
      diskAfterPurge.projects.find((p) => p.id === 'p1').conversations.archivedBytes,
    );
    assert.equal(
      uiState.projects.find((p) => p.id === 'p1').hasCleanup,
      diskAfterPurge.projects.find((p) => p.id === 'p1').hasCleanup,
    );
  } finally {
    await sb.cleanup();
  }
});

test('reconciliation preserves count-only cruft.counts and updates counts in lockstep on cruft mutations', () => {
  const countOnlyState = {
    projects: [
      {
        id: 'p1',
        name: 'Alpha',
        mtimeMs: 1000,
        lastUpdatedMs: 1000,
        hasCleanup: true,
        environments: [{ id: 'e-missing', name: 'stale', state: 'missing' }],
        conversations: {
          totalCount: 0,
          activeCount: 0,
          archivedCount: 0,
          archivedBytes: 0,
          lastUpdatedMs: null,
          lastPromptedMs: null,
          archivedConversations: [],
        },
      },
    ],
    cruft: {
      unreferencedWorktrees: [],
      backupFiles: [],
      emptyDirs: [],
      counts: {
        unreferencedWorktrees: 2,
        backupFiles: 1,
        emptyDirs: 1,
        total: 4,
      },
      detailsLoaded: false,
    },
    summary: {
      projectCount: 1,
      environmentCount: 1,
      dirtyCount: 0,
      unpushedCount: 0,
      missingCount: 1,
      cruftCount: 4,
      archivedConversationCount: 0,
      archivedConversationBytes: 0,
    },
  };

  // Pruning a missing env before cruft details are loaded must preserve summary.cruftCount
  const afterPrune = reconcilePruneMissingEnv(countOnlyState, {
    projectId: 'p1',
    envId: 'e-missing',
    newMtimeMs: 2000,
  });
  assert.equal(afterPrune.summary.cruftCount, 4);
  assert.equal(afterPrune.cruft.detailsLoaded, false);

  // Once cruft details are loaded, cruft mutations must decrement cruft.counts alongside arrays
  const detailedState = {
    ...afterPrune,
    cruft: {
      unreferencedWorktrees: [
        { path: '/wt/a', repoDirName: 'repo', envDirName: 'a' },
        { path: '/wt/b', repoDirName: 'repo', envDirName: 'b' },
      ],
      backupFiles: [{ path: '/p/a.bak', name: 'a.bak', sizeBytes: 10 }],
      emptyDirs: [{ path: '/wt/empty', name: 'empty' }],
      counts: {
        unreferencedWorktrees: 2,
        backupFiles: 1,
        emptyDirs: 1,
        total: 4,
      },
      detailsLoaded: true,
    },
  };

  const afterOrphan = reconcileDeleteUnreferencedWorktree(detailedState, {
    worktreePath: '/wt/a',
  });
  assert.deepEqual(afterOrphan.cruft.counts, {
    unreferencedWorktrees: 1,
    backupFiles: 1,
    emptyDirs: 1,
    total: 3,
  });
  assert.equal(afterOrphan.summary.cruftCount, 3);

  const afterCruft = reconcileCleanupCruft(afterOrphan, {
    deleted: ['/p/a.bak', '/wt/empty'],
  });
  assert.deepEqual(afterCruft.cruft.counts, {
    unreferencedWorktrees: 1,
    backupFiles: 0,
    emptyDirs: 0,
    total: 1,
  });
  assert.equal(afterCruft.summary.cruftCount, 1);
});
