import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTestSandbox, createGitRepoWithWorktree, writeProjectJson } from './helpers.mjs';
import { pathToFileUri } from '../src/core/paths.mjs';
import {
  loadProjectsAndReferencedPaths,
  listUserProjects,
  listAllReferencedWorktreePaths,
} from '../src/core/projects-store.mjs';
import { scanCruft } from '../src/core/cruft-scanner.mjs';
import {
  DEFAULT_GIT_CONCURRENCY,
  getGitConcurrency,
  inspectWorktree,
  setGitConcurrency,
} from '../src/core/git-worktree.mjs';
import { getFullState, getCruftDetails } from '../src/core/operations.mjs';
import { createMcpServer, OPEN_MANAGER_MAX_PAYLOAD_BYTES } from '../src/server/server.mjs';
import { extractHydratedState, createInitialHydrationController } from '../src/ui/hydration.mjs';
import { getCruftCounts, createCruftLoaderController } from '../src/ui/cruft-loader.mjs';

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

test('getFullState reads each project JSON file at most once per call and preserves internal/corrupt/dangling handling', async () => {
  const sb = await createTestSandbox();
  try {
    const wt1 = await createGitRepoWithWorktree(sb, 'repo-one', 'env-one', { withRemote: true });
    const sidecarWt = path.join(sb.worktreesDir, 'internal-repo', 'sidecar-wt');
    const defaultCliWt = path.join(sb.worktreesDir, 'internal-repo', 'cli-wt');
    const outsideWt = path.join(sb.worktreesDir, 'internal-repo', 'outside-wt');
    await Promise.all([
      fs.mkdir(sidecarWt, { recursive: true }),
      fs.mkdir(defaultCliWt, { recursive: true }),
      fs.mkdir(outsideWt, { recursive: true }),
    ]);
    await Promise.all([
      fs.writeFile(path.join(sidecarWt, 'marker.txt'), 'sidecar'),
      fs.writeFile(path.join(defaultCliWt, 'marker.txt'), 'cli'),
      fs.writeFile(path.join(outsideWt, 'marker.txt'), 'outside'),
    ]);

    await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'Alpha',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri(wt1.repoPath), defaultBranch: 'main' } },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e1',
            name: 'env-one',
            resources: { resources: [{ folderUri: pathToFileUri(wt1.worktreePath) }] },
          },
        ],
      },
    });
    await writeProjectJson(sb.projectsDir, 'p2.json', {
      id: 'p2',
      name: 'Beta',
      environments: { environments: [] },
    });
    await writeProjectJson(sb.projectsDir, 'sidecar.json', {
      id: 'sc1',
      name: 'Sidecar',
      sidecar: { sidecarId: 'agy-todo/panel' },
      environments: {
        environments: [
          {
            id: 'e-sc',
            name: 'sidecar-wt',
            resources: { resources: [{ folderUri: pathToFileUri(sidecarWt) }] },
          },
        ],
      },
    });
    await writeProjectJson(sb.projectsDir, 'default-cli-project.json', {
      id: 'default-cli-project',
      name: 'CLI',
      environments: {
        environments: [
          {
            id: 'e-cli',
            name: 'cli-wt',
            resources: { resources: [{ folderUri: pathToFileUri(defaultCliWt) }] },
          },
        ],
      },
    });
    await writeProjectJson(sb.projectsDir, 'outside-of-project.json', {
      id: 'outside-of-project',
      name: 'Outside',
      environments: {
        environments: [
          {
            id: 'e-out',
            name: 'outside-wt',
            resources: { resources: [{ folderUri: pathToFileUri(outsideWt) }] },
          },
        ],
      },
    });
    await fs.writeFile(path.join(sb.projectsDir, 'corrupt.json'), '{not-valid-json');
    await fs.symlink(
      path.join(sb.projectsDir, 'missing-target.json'),
      path.join(sb.projectsDir, 'dangling.json'),
    );

    const readCounts = new Map();
    const origReadFile = fs.readFile;
    fs.readFile = async function patchedReadFile(targetPath, ...rest) {
      if (typeof targetPath === 'string' && targetPath.startsWith(sb.projectsDir)) {
        readCounts.set(targetPath, (readCounts.get(targetPath) ?? 0) + 1);
      }
      return origReadFile.call(this, targetPath, ...rest);
    };

    let state;
    try {
      state = await getFullState({
        projectsDir: sb.projectsDir,
        worktreesDir: sb.worktreesDir,
      });
    } finally {
      fs.readFile = origReadFile;
    }

    assert.equal(state.projects.length, 2);
    assert.deepEqual(
      state.projects.map((p) => p.name),
      ['Alpha', 'Beta'],
    );
    assert.equal(state.cruft.unreferencedWorktrees.length, 0);
    assert.equal(state.summary.cruftCount, 0);

    // Every project JSON file must have been read at most once
    assert.ok(
      readCounts.size >= 5,
      `expected project JSON reads to be tracked, got ${readCounts.size}`,
    );
    for (const [filePath, count] of readCounts.entries()) {
      assert.equal(
        count,
        1,
        `expected ${path.basename(filePath)} to be read once per getFullState, got ${count}`,
      );
    }

    // Parity check between single-pass helper and backwards-compatible helpers
    const [singlePass, compatProjects, compatRefs] = await Promise.all([
      loadProjectsAndReferencedPaths(sb.projectsDir),
      listUserProjects(sb.projectsDir),
      listAllReferencedWorktreePaths(sb.projectsDir),
    ]);
    assert.deepEqual(singlePass.projects, compatProjects);
    assert.deepEqual(
      Array.from(singlePass.referencedWorktreePaths).sort(),
      Array.from(compatRefs).sort(),
    );
  } finally {
    await sb.cleanup();
  }
});

test('list_projects, open_project_manager, and app_get_state skip git on unreferenced worktrees while app_get_cruft_details inspects only cruft', async () => {
  const sb = await createTestSandbox();
  try {
    const htmlPath = path.join(sb.rootDir, 'app.html');
    await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>');

    const active = await createGitRepoWithWorktree(sb, 'active-repo', 'active-wt', {
      withRemote: true,
    });
    await createGitRepoWithWorktree(sb, 'orphan-repo-1', 'orphan-clean', {
      withRemote: true,
    });
    const orphan2 = await createGitRepoWithWorktree(sb, 'orphan-repo-2', 'orphan-dirty', {
      withRemote: true,
    });
    await fs.writeFile(path.join(orphan2.worktreePath, 'dirty.txt'), 'uncommitted');

    await writeProjectJson(sb.projectsDir, 'p-active.json', {
      id: 'p-active',
      name: 'active-repo',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri(active.repoPath), defaultBranch: 'main' } },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e-active',
            name: 'active-wt',
            resources: { resources: [{ folderUri: pathToFileUri(active.worktreePath) }] },
          },
        ],
      },
    });

    // Backup file, empty dirs (plain + .DS_Store-only top/nested), ignored .pnpm-store, non-dir hidden file
    await fs.writeFile(path.join(sb.projectsDir, 'p-active.json.bak.12345'), '{}');
    await fs.mkdir(path.join(sb.worktreesDir, 'empty-top'), { recursive: true });
    await fs.mkdir(path.join(sb.worktreesDir, 'ds-only-top'), { recursive: true });
    await fs.writeFile(path.join(sb.worktreesDir, 'ds-only-top', '.DS_Store'), '');
    await fs.mkdir(path.join(sb.worktreesDir, 'nested-repo', 'ds-only-env'), { recursive: true });
    await fs.writeFile(path.join(sb.worktreesDir, 'nested-repo', 'ds-only-env', '.DS_Store'), '');
    await fs.mkdir(path.join(sb.worktreesDir, '.pnpm-store', 'ignored-sub'), { recursive: true });
    await fs.mkdir(path.join(sb.worktreesDir, 'has-hidden'), { recursive: true });
    await fs.writeFile(path.join(sb.worktreesDir, 'has-hidden', '.env'), 'SECRET=1');

    // 1. Direct scanCruft count-only parity & strict assertion that inspectWorktree never runs
    const { referencedWorktreePaths } = await loadProjectsAndReferencedPaths(sb.projectsDir);
    const fullCruft = await scanCruft({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      referencedWorktreePaths,
      includeDetails: true,
    });
    const countOnlyCruft = await scanCruft({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      referencedWorktreePaths,
      includeDetails: false,
      inspectWorktreeFn: async () => {
        throw new Error('inspectWorktree must not be called in count-only mode');
      },
    });

    assert.equal(fullCruft.unreferencedWorktrees.length, 2);
    assert.equal(fullCruft.backupFiles.length, 1);
    assert.equal(fullCruft.emptyDirs.length, 3);
    assert.deepEqual(countOnlyCruft.counts, {
      unreferencedWorktrees: 2,
      backupFiles: 1,
      emptyDirs: 3,
      total: 6,
    });
    assert.deepEqual(countOnlyCruft.unreferencedWorktrees, []);
    assert.deepEqual(countOnlyCruft.backupFiles, []);
    assert.deepEqual(countOnlyCruft.emptyDirs, []);

    // 2. End-to-end list_projects vs app_get_state with a git shim logging all git -C targets
    const { stdout: realGitPathOut } = await execFile('which', ['git']);
    const realGitPath = realGitPathOut.trim();
    const shimDir = path.join(sb.rootDir, 'git-shim');
    const gitLogPath = path.join(sb.rootDir, 'git-spawns.log');
    await fs.mkdir(shimDir, { recursive: true });
    const shimPath = path.join(shimDir, 'git');
    await fs.writeFile(
      shimPath,
      `#!/usr/bin/env sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(gitLogPath)}\nexec ${JSON.stringify(realGitPath)} "$@"\n`,
      { mode: 0o755 },
    );

    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });

    const origPath = process.env.PATH;
    try {
      process.env.PATH = `${shimDir}:${origPath || ''}`;

      await fs.writeFile(gitLogPath, '', 'utf8');
      const listRes = await conn.client.callTool({ name: 'list_projects', arguments: {} });
      const listGitLog = await fs.readFile(gitLogPath, 'utf8');

      await fs.writeFile(gitLogPath, '', 'utf8');
      const openRes = await conn.client.callTool({ name: 'open_project_manager', arguments: {} });
      const openGitLog = await fs.readFile(gitLogPath, 'utf8');

      await fs.writeFile(gitLogPath, '', 'utf8');
      const stateRes = await conn.client.callTool({ name: 'app_get_state', arguments: {} });
      const stateGitLog = await fs.readFile(gitLogPath, 'utf8');

      await fs.writeFile(gitLogPath, '', 'utf8');
      const cruftDetailsRes = await conn.client.callTool({
        name: 'app_get_cruft_details',
        arguments: {},
      });
      const cruftGitLog = await fs.readFile(gitLogPath, 'utf8');

      const expectedCounts = {
        unreferencedWorktrees: 2,
        backupFiles: 1,
        emptyDirs: 3,
        total: 6,
      };

      assert.equal(listRes.isError ?? false, false);
      assert.equal(openRes.isError ?? false, false);
      assert.equal(stateRes.isError ?? false, false);
      assert.equal(cruftDetailsRes.isError ?? false, false);

      assert.equal(listRes.structuredContent.cruftCount, 6);
      assert.equal(listRes.structuredContent.summary.cruftCount, 6);
      assert.deepEqual(listRes.structuredContent.summary, openRes.structuredContent.summary);
      assert.deepEqual(listRes.structuredContent.summary, stateRes.structuredContent.summary);

      assert.deepEqual(openRes.structuredContent.initialState.cruft.counts, expectedCounts);
      assert.equal(openRes.structuredContent.initialState.cruft.detailsLoaded, false);
      assert.deepEqual(openRes.structuredContent.initialState.cruft.unreferencedWorktrees, []);

      assert.deepEqual(stateRes.structuredContent.cruft.counts, expectedCounts);
      assert.equal(stateRes.structuredContent.cruft.detailsLoaded, false);
      assert.deepEqual(stateRes.structuredContent.cruft.unreferencedWorktrees, []);

      // list_projects, open_project_manager, and app_get_state must spawn ZERO git subprocesses for unreferenced worktrees
      for (const [toolName, log] of [
        ['list_projects', listGitLog],
        ['open_project_manager', openGitLog],
        ['app_get_state', stateGitLog],
      ]) {
        assert.equal(
          log.includes('orphan-clean'),
          false,
          `${toolName} unexpectedly ran git on orphan-clean:\n${log}`,
        );
        assert.equal(
          log.includes('orphan-dirty'),
          false,
          `${toolName} unexpectedly ran git on orphan-dirty:\n${log}`,
        );
      }

      // app_get_cruft_details inspects ONLY unreferenced worktrees and does NOT re-inspect active environments
      assert.equal(cruftDetailsRes.structuredContent.detailsLoaded, true);
      assert.deepEqual(cruftDetailsRes.structuredContent.counts, expectedCounts);
      assert.equal(cruftDetailsRes.structuredContent.unreferencedWorktrees.length, 2);
      assert.equal(cruftDetailsRes.structuredContent.backupFiles.length, 1);
      assert.equal(cruftDetailsRes.structuredContent.emptyDirs.length, 3);
      assert.equal(cruftGitLog.includes('orphan-clean'), true);
      assert.equal(cruftGitLog.includes('orphan-dirty'), true);
      assert.equal(
        cruftGitLog.includes('active-wt'),
        false,
        `app_get_cruft_details unexpectedly inspected active worktree:\n${cruftGitLog}`,
      );

      // Direct getCruftDetails helper parity
      const directDetails = await getCruftDetails({
        projectsDir: sb.projectsDir,
        worktreesDir: sb.worktreesDir,
      });
      assert.equal(directDetails.detailsLoaded, true);
      assert.deepEqual(directDetails.counts, expectedCounts);
      assert.equal(directDetails.unreferencedWorktrees.length, 2);
    } finally {
      process.env.PATH = origPath;
      await conn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('open_project_manager embeds initialState under size cap and omits it above cap', async () => {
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

    // Default cap (512 KiB): embeds initialState and stays strictly below 1 MiB
    const conn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
    });
    try {
      const openRes = await conn.client.callTool({
        name: 'open_project_manager',
        arguments: { projectFilter: 'pulse' },
      });
      const stateRes = await conn.client.callTool({ name: 'app_get_state', arguments: {} });

      assert.equal(openRes.isError ?? false, false);
      assert.equal(openRes.structuredContent.projectFilter, 'pulse');
      assert.deepEqual(openRes.structuredContent.summary, stateRes.structuredContent.summary);
      assert.deepEqual(openRes.structuredContent.initialState, stateRes.structuredContent);

      const byteLen = Buffer.byteLength(JSON.stringify(openRes), 'utf8');
      assert.ok(byteLen <= OPEN_MANAGER_MAX_PAYLOAD_BYTES);
      assert.ok(byteLen < 1024 * 1024);
    } finally {
      await conn.close();
    }

    // Tight cap: omits initialState while preserving summary and projectFilter
    const cappedConn = await connectTestPair({
      projectsDir: sb.projectsDir,
      worktreesDir: sb.worktreesDir,
      appHtmlPath: htmlPath,
      maxInitialStateBytes: 256,
    });
    try {
      const openRes = await cappedConn.client.callTool({
        name: 'open_project_manager',
        arguments: { projectFilter: 'pulse' },
      });
      assert.equal(openRes.isError ?? false, false);
      assert.equal(openRes.structuredContent.projectFilter, 'pulse');
      assert.equal(openRes.structuredContent.summary.projectCount, 1);
      assert.equal(Object.hasOwn(openRes.structuredContent, 'initialState'), false);
    } finally {
      await cappedConn.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('UI initial hydration controller hydrates from ontoolresult without invoking app_get_state and falls back when omitted', async () => {
  const sampleState = {
    projects: [{ id: 'p1', name: 'pulse', environments: [] }],
    cruft: { unreferencedWorktrees: [], backupFiles: [], emptyDirs: [] },
    summary: {
      projectCount: 1,
      environmentCount: 0,
      dirtyCount: 0,
      unpushedCount: 0,
      missingCount: 0,
      cruftCount: 0,
      archivedConversationCount: 0,
      archivedConversationBytes: 0,
    },
  };

  assert.equal(extractHydratedState(null), null);
  assert.equal(extractHydratedState({ structuredContent: { summary: sampleState.summary } }), null);
  assert.deepEqual(
    extractHydratedState({
      structuredContent: {
        summary: sampleState.summary,
        projectFilter: null,
        initialState: sampleState,
      },
    }),
    sampleState,
  );

  // Case 1: ontoolresult arrives after connect() with initialState -> hydrates without calling app_get_state
  {
    const hydratedPayloads = [];
    let fallbackCalls = 0;
    const ctrl = createInitialHydrationController({
      onHydrate: (s) => hydratedPayloads.push(s),
      onFallbackFetch: () => {
        fallbackCalls += 1;
      },
      fallbackDelayMs: 25,
    });

    ctrl.onConnected();
    const hydrated = ctrl.handleToolResult({
      structuredContent: {
        summary: sampleState.summary,
        projectFilter: null,
        initialState: sampleState,
      },
    });
    assert.equal(hydrated, true);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hydratedPayloads.length, 1);
    assert.deepEqual(hydratedPayloads[0], sampleState);
    assert.equal(fallbackCalls, 0);
  }

  // Case 2: ontoolresult arrives BEFORE connect() resolves -> still skips app_get_state
  {
    const hydratedPayloads = [];
    let fallbackCalls = 0;
    const ctrl = createInitialHydrationController({
      onHydrate: (s) => hydratedPayloads.push(s),
      onFallbackFetch: () => {
        fallbackCalls += 1;
      },
      fallbackDelayMs: 25,
    });

    ctrl.handleToolResult({
      structuredContent: {
        summary: sampleState.summary,
        projectFilter: null,
        initialState: sampleState,
      },
    });
    ctrl.onConnected();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hydratedPayloads.length, 1);
    assert.equal(fallbackCalls, 0);
  }

  // Case 3: ontoolresult arrives WITHOUT initialState (payload exceeded cap) -> immediate fallback
  {
    const hydratedPayloads = [];
    let fallbackCalls = 0;
    const ctrl = createInitialHydrationController({
      onHydrate: (s) => hydratedPayloads.push(s),
      onFallbackFetch: () => {
        fallbackCalls += 1;
      },
      fallbackDelayMs: 5000,
    });

    ctrl.onConnected();
    const hydrated = ctrl.handleToolResult({
      structuredContent: { summary: sampleState.summary, projectFilter: null },
    });
    assert.equal(hydrated, false);
    assert.equal(hydratedPayloads.length, 0);
    assert.equal(fallbackCalls, 1);
  }

  // Case 4: Host omits ontoolresult entirely -> fallback fires after delay
  {
    let fallbackCalls = 0;
    const ctrl = createInitialHydrationController({
      onHydrate: () => {},
      onFallbackFetch: () => {
        fallbackCalls += 1;
      },
      fallbackDelayMs: 20,
    });

    ctrl.onConnected();
    assert.equal(fallbackCalls, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fallbackCalls, 1);
  }

  // Case 5: ontoolinput received -> waits longer for open_project_manager result instead of racing
  {
    const hydratedPayloads = [];
    let fallbackCalls = 0;
    const ctrl = createInitialHydrationController({
      onHydrate: (s) => hydratedPayloads.push(s),
      onFallbackFetch: () => {
        fallbackCalls += 1;
      },
      fallbackDelayMs: 15,
      toolInputFallbackDelayMs: 200,
    });

    ctrl.handleToolInput();
    ctrl.onConnected();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fallbackCalls, 0);
    ctrl.handleToolResult({
      structuredContent: {
        summary: sampleState.summary,
        projectFilter: null,
        initialState: sampleState,
      },
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(hydratedPayloads.length, 1);
    assert.equal(fallbackCalls, 0);
  }
});

test('getFullState bounds concurrent git subprocesses globally across active environments and scanCruft and preserves multi-folder order', async () => {
  const sb = await createTestSandbox();
  const origPath = process.env.PATH;
  const origLimit = getGitConcurrency();
  try {
    const base = await createGitRepoWithWorktree(sb, 'cap-repo', 'env-00', { withRemote: true });
    const activeWorktrees = [base.worktreePath];

    for (let i = 1; i < 16; i += 1) {
      const wtName = `env-${String(i).padStart(2, '0')}`;
      const wtPath = path.join(sb.worktreesDir, 'cap-repo', wtName);
      await execFile('git', ['-C', base.repoPath, 'worktree', 'add', '-b', wtName, wtPath, 'main']);
      await execFile('git', ['-C', wtPath, 'push', '-u', 'origin', wtName]);
      activeWorktrees.push(wtPath);
    }

    for (let i = 0; i < 6; i += 1) {
      const wtName = `orphan-${String(i).padStart(2, '0')}`;
      const wtPath = path.join(sb.worktreesDir, 'cap-repo', wtName);
      await execFile('git', ['-C', base.repoPath, 'worktree', 'add', '-b', wtName, wtPath, 'main']);
      await execFile('git', ['-C', wtPath, 'push', '-u', 'origin', wtName]);
    }

    // Create a multi-folder environment with mixed valid/invalid/missing URIs to verify input URI ordering
    const missingUri = pathToFileUri(path.join(sb.worktreesDir, 'cap-repo', 'missing-wt'));
    const invalidUri = 'https://example.invalid/not-a-file';
    const multiFolderUris = [
      pathToFileUri(activeWorktrees[0]),
      invalidUri,
      pathToFileUri(activeWorktrees[1]),
      missingUri,
      pathToFileUri(activeWorktrees[2]),
    ];

    await writeProjectJson(sb.projectsDir, 'p-multi.json', {
      id: 'p-multi',
      name: 'Alpha Multi',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri(base.repoPath), defaultBranch: 'main' } },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e-multi',
            name: 'multi-env',
            resources: { resources: multiFolderUris.map((folderUri) => ({ folderUri })) },
          },
        ],
      },
    });

    // Spread remaining active worktrees across additional projects
    for (let i = 3; i < activeWorktrees.length; i += 1) {
      const wtPath = activeWorktrees[i];
      await writeProjectJson(sb.projectsDir, `p-${String(i).padStart(2, '0')}.json`, {
        id: `p-${i}`,
        name: `Project ${String(i).padStart(2, '0')}`,
        projectResources: {
          resources: [
            { gitFolder: { folderUri: pathToFileUri(base.repoPath), defaultBranch: 'main' } },
          ],
        },
        environments: {
          environments: [
            {
              id: `e-${i}`,
              name: path.basename(wtPath),
              resources: { resources: [{ folderUri: pathToFileUri(wtPath) }] },
            },
          ],
        },
      });
    }

    // Install a git shim that adds a short delay and records live concurrent git invocations
    const { stdout: realGitOut } = await execFile('which', ['git']);
    const realGit = realGitOut.trim();
    const shimDir = path.join(sb.rootDir, 'git-concurrency-shim');
    const activeDir = path.join(sb.rootDir, 'git-active-pids');
    const peakLog = path.join(sb.rootDir, 'git-concurrency.log');
    await Promise.all([
      fs.mkdir(shimDir, { recursive: true }),
      fs.mkdir(activeDir, { recursive: true }),
    ]);

    const shimScript = `#!/usr/bin/env bash
touch ${JSON.stringify(activeDir)}/$$
count=$(ls -1 ${JSON.stringify(activeDir)} | wc -l)
printf '%s\\n' "$count" >> ${JSON.stringify(peakLog)}
sleep 0.03
${JSON.stringify(realGit)} "$@"
status=$?
rm -f ${JSON.stringify(activeDir)}/$$
exit $status
`;
    await fs.writeFile(path.join(shimDir, 'git'), shimScript, { mode: 0o755 });

    async function measurePeak(fn) {
      await fs.writeFile(peakLog, '', 'utf8');
      const result = await fn();
      const counts = (await fs.readFile(peakLog, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter(Number.isFinite);
      return {
        result,
        peak: counts.length > 0 ? Math.max(...counts) : 0,
        totalCalls: counts.length,
      };
    }

    process.env.PATH = `${shimDir}:${origPath || ''}`;

    // 1. Default global cap (8) with cruft details disabled
    const noCruft = await measurePeak(() =>
      getFullState(
        { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
        { includeCruftDetails: false },
      ),
    );
    assert.ok(
      noCruft.peak >= 2 && noCruft.peak <= DEFAULT_GIT_CONCURRENCY,
      `expected peak git concurrency in [2, ${DEFAULT_GIT_CONCURRENCY}] without cruft, got ${noCruft.peak}`,
    );
    assert.equal(noCruft.totalCalls, 16);

    // 2. Default global cap (8) shared between active environments and scanCruft
    const withCruft = await measurePeak(() =>
      getFullState(
        { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
        { includeCruftDetails: true },
      ),
    );
    assert.ok(
      withCruft.peak >= 2 && withCruft.peak <= DEFAULT_GIT_CONCURRENCY,
      `expected peak git concurrency in [2, ${DEFAULT_GIT_CONCURRENCY}] with cruft, got ${withCruft.peak}`,
    );
    assert.equal(withCruft.totalCalls, 22);
    assert.equal(withCruft.result.cruft.unreferencedWorktrees.length, 6);

    // Verify exact multi-folder worktrees order matches input folderUris
    const multiProject = withCruft.result.projects.find((p) => p.id === 'p-multi');
    assert.ok(multiProject);
    assert.deepEqual(
      multiProject.environments[0].worktrees.map((w) => w.folderUri),
      multiFolderUris,
    );

    // 3. Tighter configured cap (3) is strictly respected across active + cruft
    setGitConcurrency(3);
    const tightCap = await measurePeak(() =>
      getFullState(
        { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
        { includeCruftDetails: true },
      ),
    );
    assert.ok(
      tightCap.peak >= 2 && tightCap.peak <= 3,
      `expected peak git concurrency in [2, 3] with custom cap, got ${tightCap.peak}`,
    );
  } finally {
    setGitConcurrency(origLimit);
    process.env.PATH = origPath;
    await sb.cleanup();
  }
});

test('inspectWorktree preserves parentRepoPath and defaultBranch on git status failure and releases limiter slots', async () => {
  const sb = await createTestSandbox();
  const origPath = process.env.PATH;
  const origLimit = getGitConcurrency();
  try {
    const { repoPath, worktreePath } = await createGitRepoWithWorktree(sb, 'err-repo', 'env-err', {
      withRemote: true,
    });
    const repoRealPath = await fs.realpath(repoPath);

    const shimDir = path.join(sb.rootDir, 'git-fail-shim');
    await fs.mkdir(shimDir, { recursive: true });
    await fs.writeFile(
      path.join(shimDir, 'git'),
      '#!/usr/bin/env sh\necho "fatal: simulated status failure" >&2\nexit 128\n',
      { mode: 0o755 },
    );

    setGitConcurrency(1);
    process.env.PATH = `${shimDir}:${origPath || ''}`;

    // Trigger multiple failing git status calls under cap=1 to verify finally releases slots
    const failedResults = await Promise.all([
      inspectWorktree(worktreePath, {
        worktreesDir: sb.worktreesDir,
        projectRepos: [{ fsPath: repoPath, defaultBranch: 'develop' }],
      }),
      inspectWorktree(worktreePath, {
        worktreesDir: sb.worktreesDir,
        projectRepos: [{ fsPath: repoPath, defaultBranch: 'develop' }],
      }),
    ]);

    for (const res of failedResults) {
      assert.equal(res.state, 'error');
      assert.equal(res.parentRepoPath, repoRealPath);
      assert.equal(res.defaultBranch, 'develop');
      assert.match(res.error, /simulated status failure/);
    }

    // Restore real git and verify the pool is not deadlocked
    process.env.PATH = origPath;
    const recovered = await inspectWorktree(worktreePath, {
      worktreesDir: sb.worktreesDir,
      projectRepos: [{ fsPath: repoPath, defaultBranch: 'develop' }],
    });
    assert.equal(recovered.state, 'clean');
    assert.equal(recovered.parentRepoPath, repoRealPath);
    assert.equal(recovered.defaultBranch, 'develop');
  } finally {
    setGitConcurrency(origLimit);
    process.env.PATH = origPath;
    await sb.cleanup();
  }
});

test('getFullState and direct scanCruft scale fs.realpath linearly O(R + W) instead of quadratically O(W * R)', async () => {
  async function measureScale(repoCount, worktreeCount) {
    const sb = await createTestSandbox();
    try {
      // Seed one unregistered git repo and attach `worktreeCount` unreferenced worktrees to it
      // (worst case for linear scan: none of the R registered repos match).
      const unreg = await createGitRepoWithWorktree(sb, 'unreg-bench', 'wt-00', {
        withRemote: false,
      });
      for (let i = 1; i < worktreeCount; i += 1) {
        const wtName = `wt-${String(i).padStart(2, '0')}`;
        const wtPath = path.join(sb.worktreesDir, 'unreg-bench', wtName);
        await execFile('git', [
          '-C',
          unreg.repoPath,
          'worktree',
          'add',
          '--detach',
          wtPath,
          'HEAD',
        ]);
      }

      // Register `repoCount` distinct project repos across project JSON files
      const projectRepos = [];
      for (let r = 0; r < repoCount; r += 1) {
        const repoDir = path.join(sb.reposDir, `reg-repo-${String(r).padStart(2, '0')}`);
        await fs.mkdir(repoDir, { recursive: true });
        projectRepos.push({ fsPath: repoDir, defaultBranch: 'main' });
        await writeProjectJson(sb.projectsDir, `p-${String(r).padStart(2, '0')}.json`, {
          id: `p-${r}`,
          name: `Project ${r}`,
          projectResources: {
            resources: [
              { gitFolder: { folderUri: pathToFileUri(repoDir), defaultBranch: 'main' } },
            ],
          },
          environments: { environments: [] },
        });
      }

      async function countRealpathCalls(fn) {
        let count = 0;
        const repoRealpaths = [];
        const origRealpath = fs.realpath;
        fs.realpath = async function patchedRealpath(targetPath, ...rest) {
          count += 1;
          if (typeof targetPath === 'string' && targetPath.startsWith(sb.reposDir)) {
            repoRealpaths.push(targetPath);
          }
          return origRealpath.call(this, targetPath, ...rest);
        };
        try {
          const result = await fn();
          return { count, repoRealpaths, result };
        } finally {
          fs.realpath = origRealpath;
        }
      }

      const fullStateRun = await countRealpathCalls(() =>
        getFullState({ projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir }),
      );
      assert.equal(fullStateRun.result.cruft.unreferencedWorktrees.length, worktreeCount);

      const directCruftRun = await countRealpathCalls(() =>
        scanCruft({
          projectsDir: sb.projectsDir,
          worktreesDir: sb.worktreesDir,
          projectRepos,
        }),
      );
      assert.equal(directCruftRun.result.unreferencedWorktrees.length, worktreeCount);

      const listProjectsRun = await countRealpathCalls(() =>
        getFullState(
          { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
          { includeCruftDetails: false },
        ),
      );
      assert.equal(listProjectsRun.result.summary.cruftCount, worktreeCount);

      return {
        fullStateCalls: fullStateRun.count,
        directCruftCalls: directCruftRun.count,
        listProjectsRepoCalls: listProjectsRun.repoRealpaths.length,
      };
    } finally {
      await sb.cleanup();
    }
  }

  const small = await measureScale(10, 20);
  const large = await measureScale(30, 60);

  // Expected O(R + 3W): R repo realpaths + W cruft env realpaths + W async containment realpaths + W parent repo realpaths (vs quadratic 240 -> 1,920)
  assert.ok(
    small.fullStateCalls <= 10 + 3 * 20 + 5,
    `expected O(R + W) realpath calls at (10, 20), got ${small.fullStateCalls}`,
  );
  assert.ok(
    large.fullStateCalls <= 30 + 3 * 60 + 5,
    `expected O(R + W) realpath calls at (30, 60), got ${large.fullStateCalls}`,
  );
  assert.ok(
    large.fullStateCalls / small.fullStateCalls <= 3.5,
    `expected linear ~3x scaling for getFullState realpath calls, got ${small.fullStateCalls} -> ${large.fullStateCalls}`,
  );

  assert.ok(
    small.directCruftCalls <= 10 + 3 * 20 + 5,
    `expected O(R + W) realpath calls in direct scanCruft at (10, 20), got ${small.directCruftCalls}`,
  );
  assert.ok(
    large.directCruftCalls <= 30 + 3 * 60 + 5,
    `expected O(R + W) realpath calls in direct scanCruft at (30, 60), got ${large.directCruftCalls}`,
  );
  assert.ok(
    large.directCruftCalls / small.directCruftCalls <= 3.5,
    `expected linear ~3x scaling for direct scanCruft realpath calls, got ${small.directCruftCalls} -> ${large.directCruftCalls}`,
  );

  // includeCruftDetails: false (list_projects) must not index repos for skipped cruft scans
  assert.equal(small.listProjectsRepoCalls, 0);
  assert.equal(large.listProjectsRepoCalls, 0);
});

test('cruft loader computes counts with fallback, caches details, ignores stale responses, and surfaces retryable errors', async () => {
  // 1. getCruftCounts prefers cruft.counts and falls back to array lengths
  assert.deepEqual(
    getCruftCounts({
      unreferencedWorktrees: [],
      backupFiles: [],
      emptyDirs: [],
      counts: { unreferencedWorktrees: 2, backupFiles: 1, emptyDirs: 3, total: 6 },
      detailsLoaded: false,
    }),
    { unreferencedWorktrees: 2, backupFiles: 1, emptyDirs: 3, total: 6 },
  );
  assert.deepEqual(
    getCruftCounts({
      unreferencedWorktrees: [{ path: '/a' }],
      backupFiles: [{ path: '/b' }, { path: '/c' }],
      emptyDirs: [],
    }),
    { unreferencedWorktrees: 1, backupFiles: 2, emptyDirs: 0, total: 3 },
  );

  // 2. Skips tool call when total is 0 or detailsLoaded is already true
  let toolCalls = 0;
  let currentData = {
    cruft: {
      unreferencedWorktrees: [],
      backupFiles: [],
      emptyDirs: [],
      counts: { unreferencedWorktrees: 0, backupFiles: 0, emptyDirs: 0, total: 0 },
      detailsLoaded: false,
    },
    summary: { cruftCount: 0 },
  };
  const zeroLoader = createCruftLoaderController({
    callTool: async () => {
      toolCalls += 1;
      return {};
    },
    getData: () => currentData,
    onCruftLoaded: (next) => {
      currentData.cruft = next;
    },
    onStateChange: () => {},
  });
  assert.equal(await zeroLoader.load(), false);
  assert.equal(toolCalls, 0);

  // 3. Stale in-flight response is ignored if invalidate() runs before it resolves
  let resolveFirst;
  const firstPromise = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  let callIndex = 0;
  currentData = {
    cruft: {
      unreferencedWorktrees: [],
      backupFiles: [],
      emptyDirs: [],
      counts: { unreferencedWorktrees: 1, backupFiles: 0, emptyDirs: 0, total: 1 },
      detailsLoaded: false,
    },
    summary: { cruftCount: 1 },
  };
  const loadedSnapshots = [];
  const loader = createCruftLoaderController({
    callTool: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return firstPromise;
      }
      if (callIndex === 2) {
        return {
          structuredContent: {
            unreferencedWorktrees: [{ path: '/fresh' }],
            backupFiles: [],
            emptyDirs: [],
            counts: { unreferencedWorktrees: 1, backupFiles: 0, emptyDirs: 0, total: 1 },
            detailsLoaded: true,
          },
        };
      }
      return {
        isError: true,
        content: [{ type: 'text', text: 'Simulated cruft scan failure' }],
      };
    },
    getData: () => currentData,
    onCruftLoaded: (next) => {
      currentData.cruft = next;
      loadedSnapshots.push(next);
    },
    onStateChange: () => {},
  });

  const inflightFirst = loader.load();
  assert.equal(loader.isLoading(), true);

  // Simulate newer refresh completing before first cruft request finishes
  loader.invalidate();
  assert.equal(loader.isLoading(), false);

  const secondOk = await loader.load({ force: true });
  assert.equal(secondOk, true);
  assert.equal(currentData.cruft.detailsLoaded, true);
  assert.equal(currentData.cruft.unreferencedWorktrees[0].path, '/fresh');

  // Now resolve the stale first request — must NOT overwrite /fresh
  resolveFirst({
    structuredContent: {
      unreferencedWorktrees: [{ path: '/stale' }],
      backupFiles: [],
      emptyDirs: [],
      counts: { unreferencedWorktrees: 1, backupFiles: 0, emptyDirs: 0, total: 1 },
      detailsLoaded: true,
    },
  });
  assert.equal(await inflightFirst, false);
  assert.equal(currentData.cruft.unreferencedWorktrees[0].path, '/fresh');
  assert.equal(loadedSnapshots.length, 1);

  // Subsequent non-forced load is cached and does not invoke callTool
  assert.equal(await loader.load(), false);
  assert.equal(callIndex, 2);

  // Forced load after error exposes inline error without clearing loaded data
  const errOk = await loader.load({ force: true });
  assert.equal(errOk, false);
  assert.equal(loader.isLoading(), false);
  assert.equal(loader.getError(), 'Simulated cruft scan failure');
});
