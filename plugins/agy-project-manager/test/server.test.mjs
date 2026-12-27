import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createTestSandbox,
  createGitRepoWithWorktree,
  writeProjectJson,
  createConversationDb,
  writeAnnotationPbtxt,
} from './helpers.mjs';
import { pathToFileUri } from '../src/core/paths.mjs';
import {
  createMcpServer,
  handlePurgeArchivedConversationsTool,
  APP_RESOURCE_URI,
  APP_MIME_TYPE,
} from '../src/server/server.mjs';

const execFile = promisify(execFileCb);

async function connectTestPair(serverOptions) {
  const server = createMcpServer(serverOptions);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('MCP server enforces app-only visibility on destructive tools, registers entrypoints, and serves UI resource', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');
    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'pulse', 'env1', {
      withRemote: true,
    });
    await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'pulse',
      projectResources: {
        resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }],
      },
      environments: {
        environments: [
          {
            id: 'e1',
            name: 'env1',
            resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] },
          },
        ],
      },
    });

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      const { tools } = await conn.client.listTools();
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

      // Entrypoints on open_project_manager
      assert.equal(byName.open_project_manager._meta?.ui?.resourceUri, APP_RESOURCE_URI);
      assert.deepEqual(
        byName.open_project_manager._meta?.['com.google.antigravity/ui']?.entrypoints,
        [
          { type: 'aux_pane', title: 'Projects' },
          { type: 'global', title: 'Projects' },
        ],
      );
      assert.equal(byName.list_projects._meta?.ui?.visibility, undefined);

      // All destructive/state tools strictly app-only
      for (const name of [
        'app_get_state',
        'app_get_cruft_details',
        'app_delete_environment',
        'app_prune_orphans',
        'app_cleanup_cruft',
        'app_purge_archived_chats',
      ]) {
        assert.deepEqual(byName[name]._meta?.ui?.visibility, ['app'], `${name} must be app-only`);
      }
      assert.equal(byName.app_get_cruft_details.annotations?.readOnlyHint, true);

      // Antigravity qualifies plugin tools as mcp_<plugin>_<server>_<tool> and enforces ^[a-zA-Z0-9_-]{1,64}$
      for (const tool of tools) {
        const qualified = `mcp_agy-project-manager_projects_${tool.name}`;
        assert.match(
          qualified,
          /^[a-zA-Z0-9_-]{1,64}$/,
          `Qualified tool name "${qualified}" (${qualified.length} chars) must satisfy Antigravity's 64-char limit`,
        );
      }

      // Resource serves text/html;profile=mcp-app and re-reads from disk dynamically
      const { resources } = await conn.client.listResources();
      assert.ok(resources.some((r) => r.uri === APP_RESOURCE_URI && r.mimeType === APP_MIME_TYPE));

      const res = await conn.client.readResource({ uri: APP_RESOURCE_URI });
      assert.equal(res.contents[0].mimeType, APP_MIME_TYPE);
      assert.match(res.contents[0].text, /OK/);

      await fs.writeFile(htmlPath, '<!doctype html><html><body>UPDATED</body></html>');
      const res2 = await conn.client.readResource({ uri: APP_RESOURCE_URI });
      assert.match(res2.contents[0].text, /UPDATED/);

      // Entrypoint launch with empty {} succeeds and stays lightweight (< 1 MiB)
      const openRes = await conn.client.callTool({ name: 'open_project_manager', arguments: {} });
      assert.equal(openRes.isError ?? false, false);
      assert.equal(openRes.structuredContent.summary.projectCount, 1);
      assert.equal(openRes.structuredContent.projectFilter, null);
      assert.ok(Buffer.byteLength(JSON.stringify(openRes), 'utf8') < 1024 * 1024);

      const filteredOpen = await conn.client.callTool({
        name: 'open_project_manager',
        arguments: { projectFilter: 'pulse' },
      });
      assert.equal(filteredOpen.structuredContent.projectFilter, 'pulse');

      // Full state via app_get_state
      const stateRes = await conn.client.callTool({ name: 'app_get_state', arguments: {} });
      assert.equal(stateRes.structuredContent.projects[0].environments[0].state, 'clean');
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('list_projects defaults to includeClean=true and filters clean environments/projects when includeClean=false', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const cleanOnly = await createGitRepoWithWorktree(sb, 'alpha', 'env_clean', {
      withRemote: true,
    });
    const mixedClean = await createGitRepoWithWorktree(sb, 'beta', 'beta_clean', {
      withRemote: true,
    });
    const mixedDirtyWt = path.join(sb.worktreesDir, 'beta', 'beta_dirty');
    await execFile('git', [
      '-C',
      mixedClean.repoPath,
      'worktree',
      'add',
      '-b',
      'beta_dirty',
      mixedDirtyWt,
      'main',
    ]);
    await fs.writeFile(path.join(mixedDirtyWt, 'untracked.txt'), 'dirty');

    await writeProjectJson(sb.projectsDir, 'p-alpha.json', {
      id: 'p-alpha',
      name: 'alpha',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri(cleanOnly.repoPath), defaultBranch: 'main' } },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e-clean',
            name: 'env_clean',
            resources: { resources: [{ folderUri: pathToFileUri(cleanOnly.worktreePath) }] },
          },
        ],
      },
    });

    await writeProjectJson(sb.projectsDir, 'p-beta.json', {
      id: 'p-beta',
      name: 'beta',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri(mixedClean.repoPath), defaultBranch: 'main' } },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e-b1',
            name: 'beta_clean',
            resources: { resources: [{ folderUri: pathToFileUri(mixedClean.worktreePath) }] },
          },
          {
            id: 'e-b2',
            name: 'beta_dirty',
            resources: { resources: [{ folderUri: pathToFileUri(mixedDirtyWt) }] },
          },
        ],
      },
    });

    await fs.writeFile(path.join(sb.projectsDir, 'p-alpha.json.bak.123'), '{}');

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      const allRes = await conn.client.callTool({ name: 'list_projects', arguments: {} });
      assert.equal(allRes.isError ?? false, false);
      assert.equal(allRes.structuredContent.projects.length, 2);
      assert.equal(allRes.structuredContent.cruftCount, 1);

      const betaAll = allRes.structuredContent.projects.find((p) => p.id === 'p-beta');
      assert.equal(betaAll.environments.length, 2);
      assert.deepEqual(betaAll.environments[0], {
        id: 'e-b1',
        name: 'beta_clean',
        state: 'clean',
        worktreeCount: 1,
      });

      const filteredRes = await conn.client.callTool({
        name: 'list_projects',
        arguments: { includeClean: false },
      });
      assert.equal(filteredRes.isError ?? false, false);
      assert.equal(filteredRes.structuredContent.projects.length, 1);
      assert.equal(filteredRes.structuredContent.projects[0].id, 'p-beta');
      assert.deepEqual(filteredRes.structuredContent.projects[0].environments, [
        {
          id: 'e-b2',
          name: 'beta_dirty',
          state: 'dirty',
          worktreeCount: 1,
        },
      ]);
      assert.equal(filteredRes.structuredContent.cruftCount, 1);
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('app mutation tools validate mode-specific required fields and execute safely', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const { repoPath, worktreePath, branch } = await createGitRepoWithWorktree(
      sb,
      'gamma',
      'feat_one',
      { withRemote: true },
    );
    // Create an unmerged commit on feat_one so branch -d fails with UNMERGED_BRANCH
    await fs.writeFile(path.join(worktreePath, 'feat.txt'), 'unmerged commit\n');
    await execFile('git', ['-C', worktreePath, 'add', 'feat.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'Unmerged feature commit']);
    await execFile('git', ['-C', worktreePath, 'push', 'origin', branch]);
    await execFile('git', ['-C', worktreePath, 'branch', '--unset-upstream']);

    const missingPath = path.join(sb.worktreesDir, 'gamma', 'ghost_wt');
    const orphanWt = await createGitRepoWithWorktree(sb, 'delta', 'orphan_wt', {
      withRemote: true,
    });
    const backupFile = path.join(sb.projectsDir, 'p1.json.bak.99999');
    const emptyDir = path.join(sb.worktreesDir, 'empty-uuid');
    await fs.writeFile(backupFile, '{}');
    await fs.mkdir(emptyDir, { recursive: true });

    const { mtimeMs } = await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'gamma',
      projectResources: {
        resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }],
      },
      environments: {
        environments: [
          {
            id: 'e-feat',
            name: 'feat_one',
            resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] },
          },
          {
            id: 'e-miss',
            name: 'ghost_wt',
            resources: { resources: [{ folderUri: pathToFileUri(missingPath) }] },
          },
        ],
      },
    });

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      // 1. Validation failures
      const badDeleteNormal = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: { projectId: 'p1' },
      });
      assert.equal(badDeleteNormal.isError, true);

      const badDeleteBranch = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: { forceBranchOnly: true, repoPath },
      });
      assert.equal(badDeleteBranch.isError, true);

      const badPruneMissing = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: { mode: 'missing-env', projectId: 'p1' },
      });
      assert.equal(badPruneMissing.isError, true);

      const badPruneOrphan = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: { mode: 'unreferenced-worktree' },
      });
      assert.equal(badPruneOrphan.isError, true);

      const badCruftEmpty = await conn.client.callTool({
        name: 'app_cleanup_cruft',
        arguments: {},
      });
      assert.equal(badCruftEmpty.isError, true);

      const badCruftBlankPath = await conn.client.callTool({
        name: 'app_cleanup_cruft',
        arguments: { backupPaths: [''] },
      });
      assert.equal(badCruftBlankPath.isError, true);

      // 2. Valid app_delete_environment (clean worktree + deleteBranch -> UNMERGED_BRANCH) + forceBranchOnly
      const delRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          projectId: 'p1',
          envId: 'e-feat',
          expectedMtimeMs: mtimeMs,
          deleteBranch: true,
        },
      });
      assert.equal(delRes.isError ?? false, false);
      assert.equal(delRes.structuredContent.ok, true);
      assert.equal(delRes.structuredContent.worktreeRemoved, true);
      assert.equal(delRes.structuredContent.jsonUpdated, true);
      assert.equal(delRes.structuredContent.branchDeleteErrors.length, 1);
      assert.equal(delRes.structuredContent.branchDeleteErrors[0].code, 'UNMERGED_BRANCH');

      const forceBranchRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath,
          branch,
          defaultBranch: 'main',
        },
      });
      assert.equal(forceBranchRes.isError ?? false, false);
      assert.equal(forceBranchRes.structuredContent.deleted, true);

      const protectedBranchRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath,
          branch: 'main',
        },
      });
      assert.equal(protectedBranchRes.isError ?? false, false);
      assert.equal(protectedBranchRes.structuredContent.deleted, false);
      assert.equal(protectedBranchRes.structuredContent.errorCode, 'PROTECTED_BRANCH');

      // 3. Valid app_prune_orphans (missing-env and unreferenced-worktree)
      const pruneMissingRes = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: {
          mode: 'missing-env',
          projectId: 'p1',
          envId: 'e-miss',
          expectedMtimeMs: delRes.structuredContent.newMtimeMs,
        },
      });
      assert.equal(pruneMissingRes.isError ?? false, false);
      assert.equal(pruneMissingRes.structuredContent.ok, true);
      assert.equal(pruneMissingRes.structuredContent.removed, true);

      const pruneOrphanRes = await conn.client.callTool({
        name: 'app_prune_orphans',
        arguments: {
          mode: 'unreferenced-worktree',
          worktreePath: orphanWt.worktreePath,
        },
      });
      assert.equal(pruneOrphanRes.isError ?? false, false);
      assert.equal(pruneOrphanRes.structuredContent.ok, true);
      assert.equal(pruneOrphanRes.structuredContent.removed, true);

      // 4. Valid app_cleanup_cruft
      const cruftRes = await conn.client.callTool({
        name: 'app_cleanup_cruft',
        arguments: {
          backupPaths: [backupFile],
          emptyDirPaths: [emptyDir],
        },
      });
      assert.equal(cruftRes.isError ?? false, false);
      assert.equal(cruftRes.structuredContent.deleted.length, 2);
      assert.equal(cruftRes.structuredContent.errors.length, 0);
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('app_purge_archived_chats supports dryRun preview and contained disk purge', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'epsilon', 'env1');
    await writeProjectJson(sb.projectsDir, 'p-eps.json', {
      id: 'p-eps',
      name: 'epsilon',
      projectResources: {
        resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }],
      },
      environments: {
        environments: [
          {
            id: 'e1',
            name: 'env1',
            resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] },
          },
        ],
      },
    });

    const oldSec = Math.floor((Date.now() - 45 * 86_400_000) / 1000);
    createConversationDb(sb.rootDir, [
      {
        conversation_id: 'c-old-1',
        project_id: 'p-eps',
        parent_conversation_id: '',
        title: 'Old archived chat',
        last_modified_time: '2026-01-01 00:00:00+00:00',
        last_user_input_time: '2026-01-01 00:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(
      sb.rootDir,
      'c-old-1',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );
    await fs.mkdir(path.join(sb.rootDir, 'conversations'), { recursive: true });
    await fs.writeFile(path.join(sb.rootDir, 'conversations', 'c-old-1.db'), Buffer.alloc(1024));
    await fs.mkdir(path.join(sb.rootDir, 'brain', 'c-old-1'), { recursive: true });
    await fs.writeFile(path.join(sb.rootDir, 'brain', 'c-old-1', 'notes.md'), Buffer.alloc(512));

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      antigravityDir: sb.rootDir,
      appHtmlPath: htmlPath,
      env: {},
    });

    try {
      const dryRes = await conn.client.callTool({
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: 'p-eps',
          amount: 30,
          unit: 'days',
          dryRun: true,
        },
      });
      assert.equal(dryRes.isError ?? false, false);
      assert.equal(dryRes.structuredContent.ok, true);
      assert.equal(dryRes.structuredContent.dryRun, true);
      assert.equal(dryRes.structuredContent.matchedCount, 1);
      assert.equal(dryRes.structuredContent.deletedCount, 0);
      assert.ok(dryRes.structuredContent.matchedBytes > 0);

      const purgeRes = await conn.client.callTool({
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: 'p-eps',
          amount: 30,
          unit: 'days',
          dryRun: false,
        },
      });
      assert.equal(purgeRes.isError ?? false, false);
      assert.equal(purgeRes.structuredContent.ok, true);
      assert.equal(purgeRes.structuredContent.dryRun, false);
      assert.equal(purgeRes.structuredContent.deletedCount, 1);
      assert.ok(purgeRes.structuredContent.freedBytes > 0);
      assert.equal(purgeRes.structuredContent.method, 'disk');
      await assert.rejects(() => fs.stat(path.join(sb.rootDir, 'conversations', 'c-old-1.db')));
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('list_projects parity includes archived cleanup projects, whitespace projectId is rejected, and partial purge errors report counts', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'zeta', 'env_clean', {
      withRemote: true,
    });
    await writeProjectJson(sb.projectsDir, 'p-zeta.json', {
      id: 'p-zeta',
      name: 'zeta',
      projectResources: {
        resources: [{ gitFolder: { folderUri: pathToFileUri(repoPath), defaultBranch: 'main' } }],
      },
      environments: {
        environments: [
          {
            id: 'e-z1',
            name: 'env_clean',
            resources: { resources: [{ folderUri: pathToFileUri(worktreePath) }] },
          },
        ],
      },
    });

    const oldSec = Math.floor((Date.now() - 45 * 86_400_000) / 1000);
    createConversationDb(sb.rootDir, [
      {
        conversation_id: 'c-zeta-1',
        project_id: 'p-zeta',
        parent_conversation_id: '',
        title: 'Archived zeta chat',
        last_modified_time: '2026-01-01 00:00:00+00:00',
        last_user_input_time: '2026-01-01 00:00:00+00:00',
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 0,
      },
    ]);
    await writeAnnotationPbtxt(
      sb.rootDir,
      'c-zeta-1',
      `archived:true archival_status_timestamp:{seconds:${oldSec} nanos:0}`,
    );

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      antigravityDir: sb.rootDir,
      appHtmlPath: htmlPath,
      env: {},
    });

    try {
      const allRes = await conn.client.callTool({
        name: 'list_projects',
        arguments: { includeClean: true },
      });
      assert.equal(allRes.isError ?? false, false);
      assert.equal(allRes.structuredContent.projects.length, 1);
      assert.equal(allRes.structuredContent.projects[0].hasCleanup, true);
      assert.equal(allRes.structuredContent.projects[0].archivedConversationCount, 1);
      assert.ok(allRes.content[0].text.includes('1 archived chats'));

      const filteredRes = await conn.client.callTool({
        name: 'list_projects',
        arguments: { includeClean: false },
      });
      assert.equal(filteredRes.isError ?? false, false);
      assert.equal(filteredRes.structuredContent.projects.length, 1);
      assert.equal(filteredRes.structuredContent.projects[0].id, 'p-zeta');
      assert.equal(filteredRes.structuredContent.projects[0].hasCleanup, true);
      assert.equal(filteredRes.structuredContent.projects[0].archivedConversationCount, 1);
      assert.deepEqual(filteredRes.structuredContent.projects[0].environments, []);

      const whitespaceRes = await conn.client.callTool({
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: '   ',
          amount: 30,
          unit: 'days',
          dryRun: true,
        },
      });
      assert.equal(whitespaceRes.isError, true);

      const partialErrRes = await handlePurgeArchivedConversationsTool(
        {
          projectsDir: sb.projectsDir,
          worktreesDir: sb.worktreesDir,
          antigravityDir: sb.rootDir,
          env: {},
        },
        { projectId: 'p-zeta', amount: 30, unit: 'days', dryRun: false },
        async () => ({
          ok: false,
          deletedCount: 2,
          freedBytes: 2048,
          errors: [{ conversationId: 'c3', message: 'EPERM' }],
        }),
      );
      assert.equal(partialErrRes.isError, true);
      assert.match(
        partialErrRes.content[0].text,
        /Purged 2 archived conversation\(s\) \(2048 bytes\), with 1 error\(s\): EPERM/,
      );
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('app_delete_environment forceBranchOnly rejects unregistered repos and symlink escapes while allowing registered repos with null defaultBranch', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const regNoDefault = await createGitRepoWithWorktree(sb, 'reg-null-srv', 'wt_srv_reg');
    await execFile('git', ['-C', regNoDefault.repoPath, 'checkout', '-b', 'unmerged-ok']);
    await fs.writeFile(path.join(regNoDefault.repoPath, 'f.txt'), 'unmerged\n');
    await execFile('git', ['-C', regNoDefault.repoPath, 'add', 'f.txt']);
    await execFile('git', ['-C', regNoDefault.repoPath, 'commit', '-m', 'unmerged commit']);
    await execFile('git', ['-C', regNoDefault.repoPath, 'checkout', 'main']);

    const unregRepo = await createGitRepoWithWorktree(sb, 'unreg-srv', 'wt_srv_unreg');
    await execFile('git', ['-C', unregRepo.repoPath, 'checkout', '-b', 'canary-branch']);
    await fs.writeFile(path.join(unregRepo.repoPath, 'c.txt'), 'canary\n');
    await execFile('git', ['-C', unregRepo.repoPath, 'add', 'c.txt']);
    await execFile('git', ['-C', unregRepo.repoPath, 'commit', '-m', 'canary commit']);
    await execFile('git', ['-C', unregRepo.repoPath, 'checkout', 'main']);

    const escapeLink = path.join(sb.rootDir, 'unreg-srv-symlink');
    await fs.symlink(unregRepo.repoPath, escapeLink);

    await writeProjectJson(sb.projectsDir, 'p-srv-reg.json', {
      id: 'p-srv-reg',
      name: 'srv-registered',
      projectResources: {
        resources: [{ gitFolder: { folderUri: pathToFileUri(regNoDefault.repoPath) } }],
      },
      environments: { environments: [] },
    });

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      const unregRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath: unregRepo.repoPath,
          branch: 'canary-branch',
        },
      });
      assert.equal(unregRes.isError, true);
      assert.equal(unregRes.structuredContent.ok, false);
      assert.equal(unregRes.structuredContent.deleted, false);
      assert.equal(unregRes.structuredContent.errorCode, 'UNREGISTERED_REPO');
      assert.match(unregRes.content[0].text, /not a registered project repository/i);

      const symlinkRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath: escapeLink,
          branch: 'canary-branch',
        },
      });
      assert.equal(symlinkRes.isError, true);
      assert.equal(symlinkRes.structuredContent.deleted, false);
      assert.equal(symlinkRes.structuredContent.errorCode, 'UNREGISTERED_REPO');

      const { stdout: canaryBranch } = await execFile('git', [
        '-C',
        unregRepo.repoPath,
        'branch',
        '--list',
        'canary-branch',
      ]);
      assert.equal(canaryBranch.trim(), 'canary-branch');

      const protectedRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath: regNoDefault.repoPath,
          branch: 'main',
        },
      });
      assert.equal(protectedRes.isError ?? false, false);
      assert.equal(protectedRes.structuredContent.deleted, false);
      assert.equal(protectedRes.structuredContent.errorCode, 'PROTECTED_BRANCH');

      const regRes = await conn.client.callTool({
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath: regNoDefault.repoPath,
          branch: 'unmerged-ok',
        },
      });
      assert.equal(regRes.isError ?? false, false);
      assert.equal(regRes.structuredContent.ok, true);
      assert.equal(regRes.structuredContent.deleted, true);
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('UI resource resolves options.appHtmlPath, PROJECT_MANAGER_APP_HTML override, and bundled ui/app.html default', async () => {
  const sb = await createTestSandbox();
  const prevAppHtml = process.env.PROJECT_MANAGER_APP_HTML;
  try {
    const envHtmlPath = path.join(sb.rootDir, 'env-app.html');
    const optHtmlPath = path.join(sb.rootDir, 'opt-app.html');
    await fs.writeFile(envHtmlPath, '<!doctype html><html><body>FROM_ENV</body></html>');
    await fs.writeFile(optHtmlPath, '<!doctype html><html><body>FROM_OPTION</body></html>');

    process.env.PROJECT_MANAGER_APP_HTML = envHtmlPath;

    // 1. PROJECT_MANAGER_APP_HTML is used when options.appHtmlPath is unset
    const envConn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
    });
    try {
      const res = await envConn.client.readResource({ uri: APP_RESOURCE_URI });
      assert.equal(res.contents[0].mimeType, APP_MIME_TYPE);
      assert.match(res.contents[0].text, /FROM_ENV/);
    } finally {
      await envConn.close();
    }

    // 2. options.appHtmlPath takes precedence over PROJECT_MANAGER_APP_HTML
    const optConn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: optHtmlPath,
    });
    try {
      const res = await optConn.client.readResource({ uri: APP_RESOURCE_URI });
      assert.equal(res.contents[0].mimeType, APP_MIME_TYPE);
      assert.match(res.contents[0].text, /FROM_OPTION/);
    } finally {
      await optConn.close();
    }

    // 3. When both overrides are unset, resolves bundled ../ui/app.html directly (no legacy dist/app.html fallback)
    delete process.env.PROJECT_MANAGER_APP_HTML;
    const defaultConn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
    });
    try {
      await assert.rejects(
        () => defaultConn.client.readResource({ uri: APP_RESOURCE_URI }),
        (err) => {
          const msg = String(err?.message ?? err);
          assert.match(msg, /ENOENT/);
          assert.match(msg, /src[\\/]ui[\\/]app\.html/);
          assert.doesNotMatch(msg, /dist[\\/]app\.html/);
          return true;
        },
      );
    } finally {
      await defaultConn.close();
    }
  } finally {
    if (prevAppHtml === undefined) {
      delete process.env.PROJECT_MANAGER_APP_HTML;
    } else {
      process.env.PROJECT_MANAGER_APP_HTML = prevAppHtml;
    }
    await sb.cleanup();
  }
});

test('open_project_manager and app_get_state return count-only cruft while app_get_cruft_details loads full details', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const active = await createGitRepoWithWorktree(sb, 'svc', 'env_active', { withRemote: true });
    const orphan = await createGitRepoWithWorktree(sb, 'orphan-svc', 'orphan_wt', {
      withRemote: true,
    });
    await fs.writeFile(path.join(orphan.worktreePath, 'dirty.txt'), 'uncommitted');

    const backupFile = path.join(sb.projectsDir, 'p1.json.bak.123456');
    const emptyDir = path.join(sb.worktreesDir, 'empty-cruft-dir');
    await fs.writeFile(backupFile, '{}');
    await fs.mkdir(emptyDir, { recursive: true });

    await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'svc',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri(active.repoPath), defaultBranch: 'main' } },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e1',
            name: 'env_active',
            resources: { resources: [{ folderUri: pathToFileUri(active.worktreePath) }] },
          },
        ],
      },
    });

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    try {
      const expectedCounts = {
        unreferencedWorktrees: 1,
        backupFiles: 1,
        emptyDirs: 1,
        total: 3,
      };

      const openRes = await conn.client.callTool({ name: 'open_project_manager', arguments: {} });
      assert.equal(openRes.isError ?? false, false);
      assert.equal(openRes.structuredContent.summary.cruftCount, 3);
      assert.deepEqual(openRes.structuredContent.initialState.cruft, {
        unreferencedWorktrees: [],
        backupFiles: [],
        emptyDirs: [],
        counts: expectedCounts,
        detailsLoaded: false,
      });

      const stateRes = await conn.client.callTool({ name: 'app_get_state', arguments: {} });
      assert.equal(stateRes.isError ?? false, false);
      assert.equal(stateRes.structuredContent.summary.cruftCount, 3);
      assert.deepEqual(stateRes.structuredContent.cruft, {
        unreferencedWorktrees: [],
        backupFiles: [],
        emptyDirs: [],
        counts: expectedCounts,
        detailsLoaded: false,
      });

      const detailsRes = await conn.client.callTool({
        name: 'app_get_cruft_details',
        arguments: {},
      });
      assert.equal(detailsRes.isError ?? false, false);
      assert.equal(detailsRes.structuredContent.detailsLoaded, true);
      assert.deepEqual(detailsRes.structuredContent.counts, expectedCounts);
      assert.equal(detailsRes.structuredContent.unreferencedWorktrees.length, 1);
      assert.equal(detailsRes.structuredContent.unreferencedWorktrees[0].envDirName, 'orphan_wt');
      assert.equal(detailsRes.structuredContent.unreferencedWorktrees[0].state, 'dirty');
      assert.equal(detailsRes.structuredContent.backupFiles.length, 1);
      assert.equal(detailsRes.structuredContent.backupFiles[0].name, 'p1.json.bak.123456');
      assert.equal(detailsRes.structuredContent.emptyDirs.length, 1);
      assert.equal(detailsRes.structuredContent.emptyDirs[0].name, 'empty-cruft-dir');
    } finally {
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});
