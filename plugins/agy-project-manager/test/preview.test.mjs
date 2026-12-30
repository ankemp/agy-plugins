import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  HOST_THEME_VARS,
  createPreviewFixtureState,
  createPreviewRpcHandler,
  startPreview,
} from '../scripts/preview.mjs';

const TEST_DIR = import.meta.dirname;
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');
const BUILT_APP_HTML_PATH = path.join(REPO_ROOT, 'dist/plugins/agy-project-manager/ui/app.html');
const UI_STYLES_PATH = path.join(REPO_ROOT, 'plugins/agy-project-manager/src/ui/styles.css');
const UI_APP_PATH = path.join(REPO_ROOT, 'plugins/agy-project-manager/src/ui/app.js');

function toFallbackVarName(hostVar) {
  if (hostVar === '--font-sans') return '--pm-font-sans';
  if (hostVar.startsWith('--color-background-')) {
    return `--pm-bg-${hostVar.slice('--color-background-'.length)}`;
  }
  if (hostVar.startsWith('--color-text-')) {
    return `--pm-text-${hostVar.slice('--color-text-'.length)}`;
  }
  if (hostVar.startsWith('--color-border-')) {
    return `--pm-border-${hostVar.slice('--color-border-'.length)}`;
  }
  if (hostVar.startsWith('--color-ring-')) {
    return `--pm-ring-${hostVar.slice('--color-ring-'.length)}`;
  }
  throw new Error(`Unexpected host variable: ${hostVar}`);
}

function parseCssVarBlock(css, selectorPattern) {
  const match = css.match(selectorPattern);
  assert.ok(match, `expected CSS block matching ${selectorPattern}`);
  const vars = {};
  for (const decl of match[1].matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
    vars[decl[1].trim()] = decl[2].trim();
  }
  return vars;
}

const EXPECTED_HOST_THEME_KEYS = [
  '--color-background-primary',
  '--color-background-secondary',
  '--color-background-tertiary',
  '--color-background-inverse',
  '--color-background-disabled',
  '--color-background-info',
  '--color-background-danger',
  '--color-background-success',
  '--color-background-warning',
  '--color-text-primary',
  '--color-text-secondary',
  '--color-text-tertiary',
  '--color-text-inverse',
  '--color-text-disabled',
  '--color-text-info',
  '--color-text-danger',
  '--color-text-success',
  '--color-text-warning',
  '--color-border-primary',
  '--color-border-secondary',
  '--color-border-inverse',
  '--color-border-info',
  '--color-border-danger',
  '--color-border-success',
  '--color-border-warning',
  '--color-ring-primary',
  '--color-ring-info',
  '--color-ring-danger',
  '--color-ring-success',
  '--color-ring-warning',
  '--font-sans',
].sort();

describe('agy-project-manager preview fixture & theme contract', () => {
  it('createPreviewFixtureState returns rich consistent state across all environment states and cruft', () => {
    const state = createPreviewFixtureState();
    const other = createPreviewFixtureState();

    // Fresh deep clone per call.
    assert.notEqual(state, other);
    assert.notEqual(state.projects, other.projects);
    assert.deepEqual(Object.keys(state).sort(), ['cruft', 'projects', 'summary']);
    assert.ok(state.projects.length >= 3, 'expected at least 3 projects');

    const envStates = new Set();
    let expectedEnvCount = 0;
    let expectedDirtyCount = 0;
    let expectedUnpushedCount = 0;
    let expectedMissingCount = 0;
    let expectedArchivedCount = 0;
    let expectedArchivedBytes = 0;

    for (const project of state.projects) {
      assert.ok(project.conversations, `project ${project.id} missing conversations object`);
      assert.ok(Array.isArray(project.conversations.archivedConversations));
      expectedArchivedCount += project.conversations.archivedCount;
      expectedArchivedBytes += project.conversations.archivedBytes;
      assert.equal(
        project.conversations.archivedCount,
        project.conversations.archivedConversations.length,
      );
      assert.equal(
        project.conversations.archivedBytes,
        project.conversations.archivedConversations.reduce((sum, c) => sum + c.diskBytes, 0),
      );

      for (const env of project.environments) {
        expectedEnvCount += 1;
        envStates.add(env.state);
        if (env.state === 'dirty') expectedDirtyCount += 1;
        else if (env.state === 'unpushed') expectedUnpushedCount += 1;
        else if (env.state === 'missing' || env.state === 'partial-missing') {
          expectedMissingCount += 1;
        }
      }
    }

    for (const requiredState of ['clean', 'dirty', 'unpushed', 'missing']) {
      assert.ok(envStates.has(requiredState), `expected environment state "${requiredState}"`);
    }

    assert.ok(state.cruft.unreferencedWorktrees.length >= 1);
    assert.ok(state.cruft.backupFiles.length >= 1);
    assert.ok(state.cruft.emptyDirs.length >= 1);
    assert.ok(
      state.projects.some((p) => p.conversations.archivedConversations.length >= 1),
      'expected at least one project with archived conversations',
    );

    const expectedCruftCount =
      state.cruft.unreferencedWorktrees.length +
      state.cruft.backupFiles.length +
      state.cruft.emptyDirs.length;

    assert.deepEqual(state.summary, {
      projectCount: state.projects.length,
      environmentCount: expectedEnvCount,
      dirtyCount: expectedDirtyCount,
      unpushedCount: expectedUnpushedCount,
      missingCount: expectedMissingCount,
      cruftCount: expectedCruftCount,
      archivedConversationCount: expectedArchivedCount,
      archivedConversationBytes: expectedArchivedBytes,
    });
  });

  it('HOST_THEME_VARS defines the exact 31 Antigravity MCP App host variables for light and dark', () => {
    for (const theme of ['light', 'dark']) {
      const vars = HOST_THEME_VARS[theme];
      assert.ok(vars && typeof vars === 'object', `missing preset for ${theme}`);
      assert.equal(Object.keys(vars).length, 31);
      assert.deepEqual(Object.keys(vars).sort(), EXPECTED_HOST_THEME_KEYS);
      assert.equal(Object.hasOwn(vars, '--font-mono'), false);
      assert.equal(Object.hasOwn(vars, '--background'), false);
      for (const key of Object.keys(vars)) {
        assert.equal(key.startsWith('--ui-'), false, `unexpected sidecar token ${key}`);
        assert.equal(typeof vars[key], 'string');
        assert.ok(vars[key].length > 0, `empty value for ${theme}.${key}`);
      }
    }
  });

  it('styles.css defines all 31 light/dark --pm-* fallbacks, binds all 31 host tokens, and avoids sidecar tokens', () => {
    const css = fs.readFileSync(UI_STYLES_PATH, 'utf8');
    const lightFallbacks = parseCssVarBlock(css, /:root\s*\{([^}]*)\}/);
    const darkFallbacks = parseCssVarBlock(css, /:root\[data-theme="dark"\]\s*\{([^}]*)\}/);

    assert.ok(
      typeof lightFallbacks['--pm-font-mono'] === 'string' &&
        lightFallbacks['--pm-font-mono'].length > 0,
      'expected --pm-font-mono fallback in :root',
    );

    for (const hostVar of EXPECTED_HOST_THEME_KEYS) {
      const pmVar = toFallbackVarName(hostVar);
      assert.equal(
        lightFallbacks[pmVar],
        HOST_THEME_VARS.light[hostVar],
        `light fallback ${pmVar} should match HOST_THEME_VARS.light[${hostVar}]`,
      );
      if (hostVar !== '--font-sans') {
        assert.equal(
          darkFallbacks[pmVar],
          HOST_THEME_VARS.dark[hostVar],
          `dark fallback ${pmVar} should match HOST_THEME_VARS.dark[${hostVar}]`,
        );
      }
      const bindingPattern = new RegExp(
        `var\\(\\s*${hostVar}\\s*,\\s*var\\(\\s*${pmVar}\\s*\\)\\s*\\)`,
      );
      assert.match(
        css,
        bindingPattern,
        `expected styles.css to bind ${hostVar} with ${pmVar} fallback`,
      );
    }

    assert.doesNotMatch(
      css,
      /var\(\s*--(background|card|foreground|ui-[a-z0-9-]+)\b/,
      'styles.css must not bind sidecar host tokens or --ui-* variables',
    );
  });

  it('app.js registers app.ontoolcancelled before await app.connect()', () => {
    const appSource = fs.readFileSync(UI_APP_PATH, 'utf8');
    const cancelledIdx = appSource.indexOf('app.ontoolcancelled =');
    const connectIdx = appSource.indexOf('await app.connect()');
    assert.ok(cancelledIdx !== -1, 'expected app.ontoolcancelled registration in app.js');
    assert.ok(connectIdx !== -1, 'expected await app.connect() in app.js');
    assert.ok(
      cancelledIdx < connectIdx,
      'app.ontoolcancelled must be registered before await app.connect()',
    );
  });
});

describe('agy-project-manager preview RPC handler', () => {
  it('handles ui/initialize, notifications, ui/open-link, ping, and app_get_state', () => {
    const rpc = createPreviewRpcHandler(createPreviewFixtureState());

    const initLight = rpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'ui/initialize',
        params: {
          protocolVersion: '2026-01-26',
          appInfo: { name: 'AGY Project Manager', version: '0.2.1' },
          appCapabilities: {},
        },
      },
      { theme: 'light' },
    );
    assert.equal(initLight.jsonrpc, '2.0');
    assert.equal(initLight.id, 1);
    assert.equal(initLight.result.protocolVersion, '2026-01-26');
    assert.ok(initLight.result.hostInfo?.name);
    assert.ok(initLight.result.hostInfo?.version);
    assert.ok(
      initLight.result.hostCapabilities && typeof initLight.result.hostCapabilities === 'object',
    );
    assert.equal(initLight.result.hostContext.theme, 'light');
    assert.deepEqual(initLight.result.hostContext.styles.variables, HOST_THEME_VARS.light);

    const initDark = rpc(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'ui/initialize',
        params: {},
      },
      { theme: 'dark' },
    );
    assert.equal(initDark.result.hostContext.theme, 'dark');
    assert.deepEqual(initDark.result.hostContext.styles.variables, HOST_THEME_VARS.dark);

    assert.equal(rpc({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }), null);
    assert.equal(
      rpc({
        jsonrpc: '2.0',
        method: 'ui/notifications/size-changed',
        params: { width: 420, height: 600 },
      }),
      null,
    );

    assert.deepEqual(
      rpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'ui/open-link',
        params: { url: 'https://example.com' },
      }),
      { jsonrpc: '2.0', id: 3, result: {} },
    );
    assert.deepEqual(rpc({ jsonrpc: '2.0', id: 4, method: 'ping' }), {
      jsonrpc: '2.0',
      id: 4,
      result: {},
    });

    const getState = rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    });
    assert.equal(getState.result.isError, false);
    assert.ok(getState.result.structuredContent.projects.length >= 3);
    assert.ok(Array.isArray(getState.result.content));
    assert.equal(getState.result.structuredContent.cruft.detailsLoaded, false);
    assert.deepEqual(getState.result.structuredContent.cruft.unreferencedWorktrees, []);
    assert.deepEqual(getState.result.structuredContent.cruft.backupFiles, []);
    assert.deepEqual(getState.result.structuredContent.cruft.emptyDirs, []);
    assert.equal(
      getState.result.structuredContent.cruft.counts.total,
      getState.result.structuredContent.summary.cruftCount,
    );

    const getCruft = rpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'app_get_cruft_details', arguments: {} },
    });
    assert.equal(getCruft.result.isError, false);
    assert.equal(getCruft.result.structuredContent.detailsLoaded, true);
    assert.deepEqual(
      getCruft.result.structuredContent.counts,
      getState.result.structuredContent.cruft.counts,
    );
    assert.ok(getCruft.result.structuredContent.unreferencedWorktrees.length >= 1);
    assert.ok(getCruft.result.structuredContent.backupFiles.length >= 1);
    assert.ok(getCruft.result.structuredContent.emptyDirs.length >= 1);
  });

  it('handles app_delete_environment force guard, forced deletion, and forceBranchOnly', () => {
    const rpc = createPreviewRpcHandler(createPreviewFixtureState());
    const initial = rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;

    const project = initial.projects.find((p) => p.id === 'agy-plugins');
    const dirtyEnv = project?.environments.find((e) => e.id === 'feat-ui-audit');
    assert.ok(project && dirtyEnv && dirtyEnv.state === 'dirty');

    const refused = rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'app_delete_environment',
        arguments: {
          projectId: 'agy-plugins',
          envId: 'feat-ui-audit',
          expectedMtimeMs: project.mtimeMs,
        },
      },
    });
    assert.equal(refused.result.isError, false);
    assert.equal(refused.result.structuredContent.ok, false);
    assert.equal(refused.result.structuredContent.requiresForce, true);

    const branchOnly = rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'app_delete_environment',
        arguments: {
          forceBranchOnly: true,
          repoPath: '/tmp/preview/agy-plugins',
          branch: 'feat/ui-audit',
          defaultBranch: 'main',
        },
      },
    });
    assert.equal(branchOnly.result.structuredContent.ok, true);
    assert.equal(branchOnly.result.structuredContent.deleted, true);

    const afterBranchOnly = rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    assert.deepEqual(afterBranchOnly.projects, initial.projects);
    assert.deepEqual(afterBranchOnly.summary, initial.summary);

    const forced = rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'app_delete_environment',
        arguments: {
          projectId: 'agy-plugins',
          envId: 'feat-ui-audit',
          expectedMtimeMs: project.mtimeMs,
          force: true,
        },
      },
    });
    assert.equal(forced.result.structuredContent.ok, true);
    assert.equal(forced.result.structuredContent.envRemoved, true);

    const afterDelete = rpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    assert.equal(afterDelete.summary.environmentCount, initial.summary.environmentCount - 1);
    assert.equal(afterDelete.summary.dirtyCount, initial.summary.dirtyCount - 1);
    assert.equal(
      afterDelete.projects
        .find((p) => p.id === 'agy-plugins')
        .environments.some((e) => e.id === 'feat-ui-audit'),
      false,
    );
  });

  it('handles app_prune_orphans, app_cleanup_cruft, and app_purge_archived_chats', () => {
    const rpc = createPreviewRpcHandler(createPreviewFixtureState());
    const initial = rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;

    const missingProject = initial.projects.find((p) =>
      p.environments.some((e) => e.state === 'missing'),
    );
    const missingEnv = missingProject.environments.find((e) => e.state === 'missing');
    const prunedMissing = rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'app_prune_orphans',
        arguments: {
          mode: 'missing-env',
          projectId: missingProject.id,
          envId: missingEnv.id,
          expectedMtimeMs: missingProject.mtimeMs,
        },
      },
    });
    assert.equal(prunedMissing.result.structuredContent.ok, true);

    const afterMissing = rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    assert.equal(afterMissing.summary.missingCount, initial.summary.missingCount - 1);
    assert.equal(afterMissing.summary.environmentCount, initial.summary.environmentCount - 1);

    const initialCruft = rpc({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'app_get_cruft_details', arguments: {} },
    }).result.structuredContent;

    const unref = initialCruft.unreferencedWorktrees[0];
    const prunedUnref = rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'app_prune_orphans',
        arguments: {
          mode: 'unreferenced-worktree',
          worktreePath: unref.path,
          force: true,
        },
      },
    });
    assert.equal(prunedUnref.result.structuredContent.ok, true);

    const backupPath = initialCruft.backupFiles[0].path;
    const emptyDirPath = initialCruft.emptyDirs[0].path;
    const cleaned = rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'app_cleanup_cruft',
        arguments: {
          backupPaths: [backupPath],
          emptyDirPaths: [emptyDirPath],
        },
      },
    });
    assert.deepEqual(cleaned.result.structuredContent.errors, []);
    assert.equal(cleaned.result.structuredContent.deleted.length, 2);

    const afterCruft = rpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    assert.equal(afterCruft.summary.cruftCount, initial.summary.cruftCount - 3);

    const projectWithArchived = initial.projects.find(
      (p) => p.conversations.archivedConversations.length >= 1,
    );
    const dryRun = rpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: projectWithArchived.id,
          amount: 7,
          unit: 'days',
          dryRun: true,
        },
      },
    });
    assert.equal(dryRun.result.structuredContent.ok, true);
    assert.equal(dryRun.result.structuredContent.dryRun, true);
    assert.ok(dryRun.result.structuredContent.matchedCount >= 1);

    const afterDryRun = rpc({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    assert.equal(
      afterDryRun.summary.archivedConversationCount,
      initial.summary.archivedConversationCount,
    );

    const purged = rpc({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'app_purge_archived_chats',
        arguments: {
          projectId: projectWithArchived.id,
          amount: 7,
          unit: 'days',
          dryRun: false,
        },
      },
    });
    assert.equal(purged.result.structuredContent.ok, true);
    assert.ok(purged.result.structuredContent.deletedCount >= 1);

    const afterPurge = rpc({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    assert.equal(
      afterPurge.summary.archivedConversationCount,
      initial.summary.archivedConversationCount - purged.result.structuredContent.deletedCount,
    );
  });

  it('returns identical cruft counts from app_get_state and app_get_cruft_details', () => {
    const rpc = createPreviewRpcHandler(createPreviewFixtureState());

    const stateBefore = rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    const cruftBefore = rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'app_get_cruft_details', arguments: {} },
    }).result.structuredContent;

    assert.deepEqual(stateBefore.cruft.counts, cruftBefore.counts);
    assert.equal(stateBefore.cruft.counts.total, stateBefore.summary.cruftCount);

    rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'app_cleanup_cruft',
        arguments: {
          backupPaths: [cruftBefore.backupFiles[0].path],
          emptyDirPaths: [],
        },
      },
    });

    const stateAfter = rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'app_get_state', arguments: {} },
    }).result.structuredContent;
    const cruftAfter = rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'app_get_cruft_details', arguments: {} },
    }).result.structuredContent;

    assert.deepEqual(stateAfter.cruft.counts, cruftAfter.counts);
    assert.equal(stateAfter.cruft.counts.backupFiles, cruftBefore.counts.backupFiles - 1);
    assert.equal(stateAfter.cruft.counts.total, cruftBefore.counts.total - 1);
  });
});

describe('agy-project-manager preview HTTP server', () => {
  it('serves mock host shell, built app.html, and JSON-RPC endpoint including 204 notifications', async () => {
    const preview = await startPreview({ port: 0 });
    try {
      assert.ok(preview.port > 0);
      assert.ok(preview.lightUrl.includes('theme=light'));
      assert.ok(preview.darkUrl.includes('theme=dark'));

      const hostRes = await fetch(`http://127.0.0.1:${preview.port}/`);
      assert.equal(hostRes.status, 200);
      assert.match(hostRes.headers.get('content-type') || '', /^text\/html/i);
      const hostHtml = await hostRes.text();
      assert.ok(hostHtml.includes('<iframe'));
      assert.ok(hostHtml.includes('src="/app.html"'));
      assert.ok(hostHtml.includes('/__preview/rpc'));
      assert.ok(hostHtml.includes('ui/notifications/host-context-changed'));
      assert.ok(hostHtml.includes('ui/notifications/tool-cancelled'));

      const appRes = await fetch(`http://127.0.0.1:${preview.port}/app.html`);
      assert.equal(appRes.status, 200);
      assert.match(appRes.headers.get('content-type') || '', /^text\/html/i);
      const appHtml = await appRes.text();
      const builtHtml = fs.readFileSync(BUILT_APP_HTML_PATH, 'utf8');
      assert.equal(appHtml, builtHtml);

      const initRes = await fetch(`http://127.0.0.1:${preview.port}/__preview/rpc?theme=dark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'ui/initialize',
          params: {
            protocolVersion: '2026-01-26',
            appInfo: { name: 'AGY Project Manager', version: '0.2.1' },
            appCapabilities: {},
          },
        }),
      });
      assert.equal(initRes.status, 200);
      const initJson = await initRes.json();
      assert.equal(initJson.result.hostContext.theme, 'dark');

      const stateRes = await fetch(`http://127.0.0.1:${preview.port}/__preview/rpc?theme=dark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'app_get_state', arguments: {} },
        }),
      });
      assert.equal(stateRes.status, 200);
      const stateJson = await stateRes.json();
      assert.equal(stateJson.result.isError, false);
      assert.ok(stateJson.result.structuredContent.projects.length >= 3);

      const notifRes = await fetch(`http://127.0.0.1:${preview.port}/__preview/rpc?theme=dark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'ui/notifications/initialized',
        }),
      });
      assert.equal(notifRes.status, 204);
      assert.equal(await notifRes.text(), '');
    } finally {
      await preview.close();
    }
  });
});
