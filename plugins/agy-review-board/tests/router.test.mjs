import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import * as env from '../sidecars/review/lib/env.mjs';
import * as git from '../sidecars/review/lib/git.mjs';
import { createSwarmWatcher } from '../sidecars/review/lib/swarm.mjs';
import { createStateStore } from '../sidecars/review/lib/state.mjs';
import {
  captureRepoState,
  createTurnStore,
  getBranchStateDir,
  reconcileSnapshotDiff,
} from '../sidecars/review/lib/turns.mjs';
import { createChangeHub } from '../sidecars/review/lib/watcher.mjs';
import {
  createReviewRouter,
  HttpError,
  isGitLfsPointer,
  sniffImageMime,
} from '../sidecars/review/lib/router.mjs';
import * as mainModule from '../sidecars/review/main.mjs';
const { createStandaloneServer } = mainModule;

function runGitSync(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initFixtureRepo(dir) {
  runGitSync(dir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base line\n', 'utf8');
  runGitSync(dir, ['add', 'README.md']);
  runGitSync(dir, ['commit', '-m', 'chore: initial commit']);
  const baseSha = runGitSync(dir, ['rev-parse', 'HEAD']);

  runGitSync(dir, ['checkout', '-b', 'feat/review']);
  fs.writeFileSync(path.join(dir, 'plan-file.txt'), 'from plan\n', 'utf8');
  runGitSync(dir, ['add', 'plan-file.txt']);
  runGitSync(dir, ['commit', '-m', 'feat: plan commit']);
  const planSha = runGitSync(dir, ['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(dir, 'oneoff.txt'), 'unplanned\n', 'utf8');
  runGitSync(dir, ['add', 'oneoff.txt']);
  runGitSync(dir, ['commit', '-m', 'chore: one-off tweak']);
  const oneOffSha = runGitSync(dir, ['rev-parse', 'HEAD']);

  return { baseSha, planSha, oneOffSha };
}

async function postJson(baseUrl, route, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== undefined) {
    headers['X-Sidecar-Token'] = token;
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

describe('review router and standalone server', () => {
  const tmpRoots = [];
  const UI_TOKEN = 'test-ui-token-12345';
  const CONV_ID = '11111111-2222-3333-4444-555555555555';

  let appDataDir;
  let dataDir;
  let repoDir;
  let realRepoDir;
  let outsideDir;
  let launcherDir;
  let distDir;
  let shas;
  let state;
  let server;
  let baseUrl;
  let port;
  let sendCalls = [];
  let nextSendError = null;

  before(async () => {
    appDataDir = makeTempDir('agy-router-appdata-');
    dataDir = makeTempDir('agy-router-data-');
    repoDir = makeTempDir('agy-router-repo-');
    outsideDir = makeTempDir('agy-router-outside-');
    launcherDir = makeTempDir('agy-router-launcher-');
    distDir = makeTempDir('agy-router-dist-');
    tmpRoots.push(appDataDir, dataDir, repoDir, outsideDir, launcherDir, distDir);

    realRepoDir = fs.realpathSync(repoDir);
    shas = initFixtureRepo(realRepoDir);

    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope\n', 'utf8');

    // Create brain dir, swarm files with 7-char short SHA in board.jsonl, and plan artifact.
    const brainConvDir = path.join(appDataDir, 'brain', CONV_ID);
    const swarmDir = path.join(brainConvDir, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: 's1',
        created_at: '2026-01-01T00:00:00Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'Test Plan', line: 'Ship review board' },
        tasks: { 'api-worker': 'Implement API' },
        threads: [{ id: 'wave-1', title: 'Wave 1', goal: 'Build API', tasks: ['api-worker'] }],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Test Swarm',
        members: {
          'api-worker': { role: 'worker', phase: 'DONE', workspace_mode: 'inherit' },
        },
      }),
      'utf8',
    );
    const shortBase = shas.baseSha.slice(0, 7);
    const shortPlan = shas.planSha.slice(0, 7);
    const boardLines = [
      {
        seq: 1,
        agent: 'coordinator',
        time: '2026-01-01T00:00:01Z',
        kind: 'brief',
        text: '@api-worker Build the API.',
      },
      {
        seq: 2,
        agent: 'coordinator',
        time: '2026-01-01T00:00:02Z',
        text: `gate: base=${shortBase} wave=wave-1 landed: api-worker=${shortPlan}`,
      },
    ];
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${boardLines.map((l) => JSON.stringify(l)).join('\n')}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(brainConvDir, 'implementation_plan.md'),
      '# Plan\n\nHello.\n',
      'utf8',
    );

    // Fixture launcher assets
    fs.writeFileSync(
      path.join(launcherDir, 'index.html'),
      '<!doctype html><html><body>launcher</body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(launcherDir, 'launcher.css'), 'body { color: black; }', 'utf8');
    fs.writeFileSync(path.join(launcherDir, 'launcher.js'), 'console.log("launcher");', 'utf8');

    // Fixture built Vite dist assets
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body>review app</body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(
      path.join(distDir, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'utf8',
    );

    const swarm = createSwarmWatcher({ appDataDir });
    state = createStateStore(dataDir);
    const agent = {
      async getProjectId() {
        return 'proj-1';
      },
      async sendReviewMessage(conversationId, payload) {
        sendCalls.push({ conversationId, payload });
        if (nextSendError) {
          const err = nextSendError;
          nextSendError = null;
          throw err;
        }
        return { ok: true, projectId: 'proj-1' };
      },
    };

    const router = createReviewRouter({
      env,
      git,
      swarm,
      state,
      agent,
      getPort: () => port,
      uiToken: UI_TOKEN,
      launcherDir,
      distDir,
    });

    server = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    for (const dir of tmpRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('exports HttpError with status and message', () => {
    const err = new HttpError(403, 'forbidden');
    assert.equal(err instanceof Error, true);
    assert.equal(err.status, 403);
    assert.equal(err.message, 'forbidden');
  });

  test('serves launcher, /review, /review/, and static assets with expected cache headers', async () => {
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type') || '', /text\/html/);
    assert.equal(rootRes.headers.get('cache-control'), 'no-store');

    const preloadRes = await fetch(`${baseUrl}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.match(preloadRes.headers.get('content-type') || '', /javascript/);

    const reviewRes = await fetch(`${baseUrl}/review`);
    assert.equal(reviewRes.status, 200);
    assert.match(reviewRes.headers.get('content-type') || '', /text\/html/);
    assert.equal(reviewRes.headers.get('cache-control'), 'no-store');

    const reviewSlashRes = await fetch(`${baseUrl}/review/`);
    assert.equal(reviewSlashRes.status, 200);
    assert.match(reviewSlashRes.headers.get('content-type') || '', /text\/html/);
    assert.equal(reviewSlashRes.headers.get('cache-control'), 'no-store');

    const assetRes = await fetch(`${baseUrl}/review/assets/app.js`);
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get('content-type') || '', /javascript/);
    assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const rootAssetRes = await fetch(`${baseUrl}/review/favicon.svg`);
    assert.equal(rootAssetRes.status, 200);
    assert.match(rootAssetRes.headers.get('content-type') || '', /image\/svg\+xml/);
    assert.equal(rootAssetRes.headers.get('cache-control'), 'no-store');
  });

  test('skips /review* registration cleanly when distDir is missing', () => {
    const swarm = createSwarmWatcher({ appDataDir });
    const router = createReviewRouter({
      env,
      git,
      swarm,
      state,
      agent: { async sendReviewMessage() {} },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      launcherDir,
      distDir: path.join(os.tmpdir(), 'does-not-exist-agy-dist'),
    });
    assert.equal(router.staticRoutes.has('/'), true);
    assert.equal(router.staticRoutes.has('/review'), false);
    assert.equal(router.staticRoutes.has('/review/'), false);
  });

  test('enforces X-Sidecar-Token (401) and rejects GET on POST API routes (405)', async () => {
    const missingTokenSummary = await postJson(baseUrl, '/api/launcher/summary', {
      conversationId: CONV_ID,
    });
    assert.equal(missingTokenSummary.status, 401);

    const wrongTokenSummary = await postJson(
      baseUrl,
      '/api/launcher/summary',
      { conversationId: CONV_ID },
      'wrong',
    );
    assert.equal(wrongTokenSummary.status, 401);

    const missingTokenSnap = await postJson(baseUrl, '/api/review/snapshot', {
      conversationId: CONV_ID,
    });
    assert.equal(missingTokenSnap.status, 401);

    const wrongTokenSnap = await postJson(
      baseUrl,
      '/api/review/snapshot',
      { conversationId: CONV_ID },
      'wrong',
    );
    assert.equal(wrongTokenSnap.status, 401);

    const getRes = await fetch(`${baseUrl}/api/review/snapshot`);
    assert.equal(getRes.status, 405);
  });

  test('fails closed when uiToken is missing or empty in createStandaloneServer and attachRouterHttpHandler', async () => {
    const dummyRouter = {
      staticRoutes: new Map([
        [
          '/',
          () => ({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: '<html>ok</html>',
          }),
        ],
      ]),
      postRoutes: new Map([
        [
          '/api/context',
          async () => ({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          }),
        ],
      ]),
    };

    for (const invalidToken of [undefined, '', null, 123]) {
      await assert.rejects(
        () => createStandaloneServer({ router: dummyRouter, uiToken: invalidToken, port: 0 }),
        /non-empty uiToken/i,
      );
    }

    await assert.rejects(
      () => createStandaloneServer({ router: dummyRouter, port: 0 }),
      /non-empty uiToken/i,
    );

    // attachRouterHttpHandler does not throw on empty/missing uiToken (host-mode safe),
    // serves static GET routes, and fails closed with 401 on non-GET API routes.
    const hostServer = http.createServer();
    mainModule.attachRouterHttpHandler(hostServer, {
      router: dummyRouter,
      uiToken: '',
    });
    await new Promise((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
    try {
      const hostBaseUrl = `http://127.0.0.1:${hostServer.address().port}`;
      const getRes = await fetch(`${hostBaseUrl}/`);
      assert.equal(getRes.status, 200);

      const postNoTok = await fetch(`${hostBaseUrl}/api/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(postNoTok.status, 401);

      const postWithTok = await fetch(`${hostBaseUrl}/api/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'anything' },
        body: '{}',
      });
      assert.equal(postWithTok.status, 401);
    } finally {
      await new Promise((resolve) => hostServer.close(resolve));
    }
  });

  test('registers context, returns summary, and generates open-url with live ephemeral port', async () => {
    const ctxRes = await postJson(
      baseUrl,
      '/api/context',
      { conversationId: CONV_ID, workspaceUris: [`file://${realRepoDir}`] },
      UI_TOKEN,
    );
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json.ok, true);
    assert.equal(ctxRes.json.repos.length, 1);
    assert.equal(ctxRes.json.repos[0].repoRoot, realRepoDir);
    assert.equal(ctxRes.json.repos[0].branch, 'feat/review');

    const sumRes = await postJson(
      baseUrl,
      '/api/launcher/summary',
      { conversationId: CONV_ID, repoRoot: realRepoDir },
      UI_TOKEN,
    );
    assert.equal(sumRes.status, 200);
    assert.equal(sumRes.json.unchanged, false);
    assert.equal(typeof sumRes.json.etag, 'string');
    assert.equal(sumRes.json.changedFileCount, 2);
    assert.equal(sumRes.json.swarmSummary.active, true);
    assert.equal(sumRes.json.swarmSummary.activeWave, 'wave-1');

    const sumUnchanged = await postJson(
      baseUrl,
      '/api/launcher/summary',
      { conversationId: CONV_ID, repoRoot: realRepoDir, etag: sumRes.json.etag },
      UI_TOKEN,
    );
    assert.equal(sumUnchanged.status, 200);
    assert.equal(sumUnchanged.json.unchanged, true);
    assert.equal(sumUnchanged.json.etag, sumRes.json.etag);

    const openRes = await postJson(
      baseUrl,
      '/api/launcher/open-url',
      { conversationId: CONV_ID, repoRoot: realRepoDir },
      UI_TOKEN,
    );
    assert.equal(openRes.status, 200);
    const parsedUrl = new URL(openRes.json.url);
    assert.equal(parsedUrl.origin, baseUrl);
    assert.equal(parsedUrl.pathname, '/review');
    assert.equal(parsedUrl.searchParams.get('conversationId'), CONV_ID);
    assert.equal(parsedUrl.searchParams.get('repo'), realRepoDir);
    assert.equal(parsedUrl.searchParams.get('token'), UI_TOKEN);
  });

  test('snapshot expands short SHAs to 40-char canonical provenance, tracks uncommitted files, and manages ETags', async () => {
    const snap1 = await postJson(
      baseUrl,
      '/api/review/snapshot',
      { conversationId: CONV_ID, repoRoot: realRepoDir },
      UI_TOKEN,
    );
    assert.equal(snap1.status, 200);
    assert.equal(snap1.json.unchanged, false);
    assert.equal(snap1.json.baseRefInfo.baseSha, shas.baseSha);
    assert.equal(snap1.json.baseRefInfo.source, 'recorded');

    const planCommit = snap1.json.commits.find((c) => c.sha === shas.planSha);
    const oneOffCommit = snap1.json.commits.find((c) => c.sha === shas.oneOffSha);
    assert.ok(planCommit, 'plan commit should be present');
    assert.equal(planCommit.provenance.kind, 'plan');
    assert.equal(planCommit.provenance.task, 'api-worker');
    assert.equal(planCommit.provenance.wave, 'wave-1');

    assert.ok(oneOffCommit, 'one-off commit should be present');
    assert.equal(oneOffCommit.provenance.kind, 'one-off');

    const branchState = state.loadBranchState(realRepoDir, 'feat/review');
    assert.ok(
      branchState.provenance[shas.planSha],
      'provenance should be keyed by 40-char canonical SHA',
    );

    const snapUnchanged = await postJson(
      baseUrl,
      '/api/review/snapshot',
      { conversationId: CONV_ID, repoRoot: realRepoDir, etag: snap1.json.etag },
      UI_TOKEN,
    );
    assert.equal(snapUnchanged.status, 200);
    assert.equal(snapUnchanged.json.unchanged, true);
    assert.equal(snapUnchanged.json.etag, snap1.json.etag);

    // Dirty working-tree edit must invalidate ETag and show up as uncommitted.
    fs.writeFileSync(path.join(realRepoDir, 'dirty.txt'), 'uncommitted v1\n', 'utf8');
    const snapDirty = await postJson(
      baseUrl,
      '/api/review/snapshot',
      { conversationId: CONV_ID, repoRoot: realRepoDir, etag: snap1.json.etag },
      UI_TOKEN,
    );
    assert.equal(snapDirty.status, 200);
    assert.equal(snapDirty.json.unchanged, false);
    assert.notEqual(snapDirty.json.etag, snap1.json.etag);
    const dirtyFile = snapDirty.json.files.find((f) => f.path === 'dirty.txt');
    assert.ok(dirtyFile);
    assert.equal(dirtyFile.hasUncommitted, true);

    // Clean up dirty file for subsequent round tests.
    fs.unlinkSync(path.join(realRepoDir, 'dirty.txt'));
  });

  test('rejects path traversal and unregistered repos on /api/review/file-diff with 403', async () => {
    const trav = await postJson(
      baseUrl,
      '/api/review/file-diff',
      { conversationId: CONV_ID, repoRoot: realRepoDir, filePath: '../../etc/passwd' },
      UI_TOKEN,
    );
    assert.equal(trav.status, 403);

    const unreg = await postJson(
      baseUrl,
      '/api/review/file-diff',
      { conversationId: CONV_ID, repoRoot: outsideDir, filePath: 'secret.txt' },
      UI_TOKEN,
    );
    assert.equal(unreg.status, 403);

    const okDiff = await postJson(
      baseUrl,
      '/api/review/file-diff',
      {
        conversationId: CONV_ID,
        repoRoot: realRepoDir,
        filePath: 'plan-file.txt',
        baseSha: shas.baseSha,
      },
      UI_TOKEN,
    );
    assert.equal(okDiff.status, 200);
    assert.match(okDiff.json.patch, /\+from plan/);
  });

  test('plan-artifact, base-ref, viewed, and comment CRUD endpoints work', async () => {
    const artRes = await postJson(
      baseUrl,
      '/api/review/plan-artifact',
      { conversationId: CONV_ID, name: 'implementation_plan.md' },
      UI_TOKEN,
    );
    assert.equal(artRes.status, 200);
    assert.match(artRes.json.content, /# Plan/);

    const badArt = await postJson(
      baseUrl,
      '/api/review/plan-artifact',
      { conversationId: CONV_ID, name: '../secret.txt' },
      UI_TOKEN,
    );
    assert.equal(badArt.status, 400);

    const baseRes = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: 'main' },
      UI_TOKEN,
    );
    assert.equal(baseRes.status, 200);
    assert.equal(baseRes.json.baseRefOverride, 'main');

    const clearBaseRes = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: null },
      UI_TOKEN,
    );
    assert.equal(clearBaseRes.status, 200);
    assert.equal(clearBaseRes.json.baseRefOverride, null);

    const viewedRes = await postJson(
      baseUrl,
      '/api/review/viewed',
      {
        repoRoot: realRepoDir,
        branch: 'feat/review',
        filePath: 'plan-file.txt',
        shaOrHash: 'abc',
        viewed: true,
      },
      UI_TOKEN,
    );
    assert.equal(viewedRes.status, 200);
    assert.equal(viewedRes.json.viewed['plan-file.txt'].shaOrHash, 'abc');

    const addRes = await postJson(
      baseUrl,
      '/api/review/comments/add',
      {
        repoRoot: realRepoDir,
        branch: 'feat/review',
        filePath: 'plan-file.txt',
        side: 'additions',
        lineNumber: 1,
        quote: 'from plan',
        anchor: { before: [], after: [] },
        body: 'Initial feedback',
      },
      UI_TOKEN,
    );
    assert.equal(addRes.status, 200);
    const commentId = addRes.json.comment.id;

    const updRes = await postJson(
      baseUrl,
      '/api/review/comments/update',
      {
        repoRoot: realRepoDir,
        branch: 'feat/review',
        id: commentId,
        body: 'Updated feedback',
        resolved: true,
      },
      UI_TOKEN,
    );
    assert.equal(updRes.status, 200);
    assert.equal(updRes.json.comment.body, 'Updated feedback');
    assert.equal(updRes.json.comment.resolved, true);

    const delRes = await postJson(
      baseUrl,
      '/api/review/comments/delete',
      { repoRoot: realRepoDir, branch: 'feat/review', id: commentId },
      UI_TOKEN,
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.ok, true);
  });

  test('rounds/send validates conversationId (400), dispatches, and rolls back fully on agent error', async () => {
    const addComment = await postJson(
      baseUrl,
      '/api/review/comments/add',
      {
        repoRoot: realRepoDir,
        branch: 'feat/review',
        filePath: 'plan-file.txt',
        side: 'additions',
        lineNumber: 1,
        quote: 'from plan',
        anchor: { before: [], after: [] },
        body: 'Tighten validation',
      },
      UI_TOKEN,
    );
    assert.equal(addComment.status, 200);
    const commentId = addComment.json.comment.id;

    // 400 when quick-fix is requested with conversationId: null, creating no round files.
    const badSend = await postJson(
      baseUrl,
      '/api/review/rounds/send',
      { conversationId: null, repoRoot: realRepoDir, branch: 'feat/review', mode: 'quick-fix' },
      UI_TOKEN,
    );
    assert.equal(badSend.status, 400);
    assert.equal(state.loadBranchState(realRepoDir, 'feat/review').rounds.length, 0);

    // Agent failure rolls back open-rounds.json, sets status 'failed', and clears comment.roundId.
    nextSendError = new Error('agentapi offline');
    const failedSend = await postJson(
      baseUrl,
      '/api/review/rounds/send',
      { conversationId: CONV_ID, repoRoot: realRepoDir, branch: 'feat/review', mode: 'quick-fix' },
      UI_TOKEN,
    );
    assert.equal(failedSend.status, 500);
    assert.match(failedSend.json.error, /agentapi offline/);
    assert.equal(state.getOpenRoundForConversation(CONV_ID), null);
    const afterFail = state.loadBranchState(realRepoDir, 'feat/review');
    assert.equal(afterFail.rounds.length, 1);
    assert.equal(afterFail.rounds[0].status, 'failed');
    assert.equal(afterFail.comments.find((c) => c.id === commentId).roundId, null);

    // Successful send dispatches round-2 and includes the retried comment.
    sendCalls = [];
    const okSend = await postJson(
      baseUrl,
      '/api/review/rounds/send',
      { conversationId: CONV_ID, repoRoot: realRepoDir, branch: 'feat/review', mode: 'quick-fix' },
      UI_TOKEN,
    );
    assert.equal(okSend.status, 200);
    assert.equal(okSend.json.dispatched, true);
    assert.equal(okSend.json.round.roundId, 'round-2');
    assert.equal(fs.existsSync(okSend.json.round.exportJsonPath), true);
    assert.equal(fs.existsSync(okSend.json.round.exportMdPath), true);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].conversationId, CONV_ID);
    assert.equal(sendCalls[0].payload.roundId, 'round-2');
    assert.ok(state.getOpenRoundForConversation(CONV_ID));

    // Land two commits after preReviewSha so closing picks the newest commit as postReviewSha.
    fs.writeFileSync(path.join(realRepoDir, 'fix1.txt'), 'first fix\n', 'utf8');
    runGitSync(realRepoDir, ['add', 'fix1.txt']);
    runGitSync(realRepoDir, ['commit', '-m', 'fix: first review fix']);
    const fix1Sha = runGitSync(realRepoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(realRepoDir, 'fix2.txt'), 'second fix\n', 'utf8');
    runGitSync(realRepoDir, ['add', 'fix2.txt']);
    runGitSync(realRepoDir, ['commit', '-m', 'fix: second review fix']);
    const fix2Sha = runGitSync(realRepoDir, ['rev-parse', 'HEAD']);

    const closeRes = await postJson(
      baseUrl,
      '/api/review/rounds/update',
      { repoRoot: realRepoDir, branch: 'feat/review', roundId: 'round-2', action: 'close' },
      UI_TOKEN,
    );
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.json.round.status, 'completed');
    assert.deepEqual(closeRes.json.round.reportedShas, [fix1Sha, fix2Sha]);
    assert.equal(closeRes.json.round.postReviewSha, fix2Sha);
    assert.equal(state.getOpenRoundForConversation(CONV_ID), null);

    // compareRoundId with 'post' vs 'pre' resolves baseRefInfo.source === 'round'.
    const snapPost = await postJson(
      baseUrl,
      '/api/review/snapshot',
      {
        conversationId: CONV_ID,
        repoRoot: realRepoDir,
        compareRoundId: 'round-2',
        compareRoundPoint: 'post',
      },
      UI_TOKEN,
    );
    assert.equal(snapPost.status, 200);
    assert.equal(snapPost.json.baseRefInfo.source, 'round');
    assert.equal(snapPost.json.baseRefInfo.baseSha, fix2Sha);

    const snapPre = await postJson(
      baseUrl,
      '/api/review/snapshot',
      {
        conversationId: CONV_ID,
        repoRoot: realRepoDir,
        compareRoundId: 'round-2',
        compareRoundPoint: 'pre',
      },
      UI_TOKEN,
    );
    assert.equal(snapPre.status, 200);
    assert.equal(snapPre.json.baseRefInfo.source, 'round');
    assert.equal(snapPre.json.baseRefInfo.baseSha, okSend.json.round.preReviewSha);

    // Reclassify fix1Sha out as 'one-off', keeping fix2Sha.
    const reclassRes = await postJson(
      baseUrl,
      '/api/review/rounds/update',
      {
        repoRoot: realRepoDir,
        branch: 'feat/review',
        roundId: 'round-2',
        action: 'reclassify',
        keepShas: [fix2Sha],
        reclassifyKind: 'one-off',
      },
      UI_TOKEN,
    );
    assert.equal(reclassRes.status, 200);
    assert.deepEqual(reclassRes.json.round.reportedShas, [fix2Sha]);
    assert.equal(reclassRes.json.round.postReviewSha, fix2Sha);
    const afterReclass = state.loadBranchState(realRepoDir, 'feat/review');
    assert.equal(afterReclass.provenance[fix1Sha], undefined);
    assert.equal(afterReclass.provenance[fix2Sha].kind, 'review-followup');
  });

  test('1. symlinked main.mjs startup executes startMain() and fails on invalid PORT', () => {
    const tmpDir = makeTempDir('agy-router-symlink-');
    tmpRoots.push(tmpDir);
    const linkPath = path.join(tmpDir, 'main-link.mjs');
    const targetPath = path.resolve(process.cwd(), 'sidecars/review/main.mjs');
    fs.symlinkSync(targetPath, linkPath);

    const res = spawnSync(process.execPath, [linkPath], {
      env: {
        ...process.env,
        PORT: '999999',
        ANTIGRAVITY_SIDECAR_WEB_PORT: '',
        ANTIGRAVITY_LS_ADDRESS: '',
        ANTIGRAVITY_CSRF_TOKEN: '',
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_DATA_DIR: dataDir,
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}\n${res.stderr}`, /ERR_SOCKET_BAD_PORT/);
  });

  test('2. createStandaloneServer assembles multi-byte UTF-8 JSON split across TCP chunks', async () => {
    const payload = JSON.stringify({ text: 'emoji 🚀 and café 日本語' });
    const rawBody = Buffer.from(payload, 'utf8');
    const emojiIdx = rawBody.indexOf(Buffer.from('🚀', 'utf8'));
    assert.ok(emojiIdx > 0);
    // Split right in the middle of the 4-byte UTF-8 emoji sequence.
    const chunk1 = rawBody.subarray(0, emojiIdx + 2);
    const chunk2 = rawBody.subarray(emojiIdx + 2);

    const echoRouter = {
      staticRoutes: new Map(),
      postRoutes: new Map([
        [
          '/api/echo',
          async (data) => ({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ echoed: data.text }),
          }),
        ],
      ]),
    };
    const echoServer = await createStandaloneServer({
      router: echoRouter,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const echoPort = echoServer.address().port;
    try {
      const parsed = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: echoPort,
            path: '/api/echo',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Sidecar-Token': UI_TOKEN,
              'Content-Length': rawBody.length,
            },
          },
          (res) => {
            const respChunks = [];
            res.on('data', (d) => respChunks.push(d));
            res.on('end', () => {
              try {
                resolve(JSON.parse(Buffer.concat(respChunks).toString('utf8')));
              } catch (err) {
                reject(err);
              }
            });
          },
        );
        req.on('error', reject);
        req.write(chunk1);
        setTimeout(() => {
          req.write(chunk2);
          req.end();
        }, 20);
      });
      assert.equal(parsed.echoed, 'emoji 🚀 and café 日本語');
    } finally {
      await new Promise((resolve) => echoServer.close(() => resolve()));
    }
  });

  test('3. workspacesByConv persists and hydrates via <dataDir>/context.json', async () => {
    const persistDataDir = makeTempDir('agy-router-persist-');
    tmpRoots.push(persistDataDir);
    const localSwarm = createSwarmWatcher({ appDataDir });
    const localState = createStateStore(persistDataDir);
    const agent = {
      async sendReviewMessage() {
        return { ok: true };
      },
    };

    const router1 = createReviewRouter({
      env,
      git,
      swarm: localSwarm,
      state: localState,
      agent,
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: persistDataDir,
    });
    const ctxResp = await router1.postRoutes.get('/api/context')({
      conversationId: CONV_ID,
      workspaceUris: [`file://${realRepoDir}`],
    });
    assert.equal(ctxResp.status, 200);
    assert.equal(fs.existsSync(path.join(persistDataDir, 'context.json')), true);

    // Simulate restart with a brand new router pointing at the same dataDir.
    const router2 = createReviewRouter({
      env,
      git,
      swarm: localSwarm,
      state: createStateStore(persistDataDir),
      agent,
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: persistDataDir,
    });
    const sumResp = await router2.postRoutes.get('/api/launcher/summary')({
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
    });
    assert.equal(sumResp.status, 200);
    const snapResp = await router2.postRoutes.get('/api/review/snapshot')({
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
    });
    assert.equal(snapResp.status, 200);
  });

  test('3b. persistContext cleans up temporary files and propagates errors on write/rename failure', async (t) => {
    const failDataDir = makeTempDir('agy-router-persist-fail-');
    tmpRoots.push(failDataDir);
    const localSwarm = createSwarmWatcher({ appDataDir });
    const localState = createStateStore(failDataDir);
    const agent = {
      async sendReviewMessage() {
        return { ok: true };
      },
    };

    // Case 1: renameSync fails because context.json is a directory.
    fs.mkdirSync(path.join(failDataDir, 'context.json'));
    const router1 = createReviewRouter({
      env,
      git,
      swarm: localSwarm,
      state: localState,
      agent,
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: failDataDir,
    });
    const renameFailResp = await router1.postRoutes.get('/api/context')({
      conversationId: CONV_ID,
      workspaceUris: [`file://${realRepoDir}`],
    });
    assert.equal(renameFailResp.status, 500);
    assert.deepEqual(
      fs.readdirSync(failDataDir).filter((name) => name.includes('.tmp.')),
      [],
    );

    // Case 2: writeFileSync throws after creating a partial temp file.
    const writeFailDataDir = makeTempDir('agy-router-write-fail-');
    tmpRoots.push(writeFailDataDir);
    const router2 = createReviewRouter({
      env,
      git,
      swarm: localSwarm,
      state: createStateStore(writeFailDataDir),
      agent,
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: writeFailDataDir,
    });
    const origWriteFileSync = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (target, data, ...rest) => {
      if (typeof target === 'string' && target.startsWith(writeFailDataDir)) {
        origWriteFileSync.call(fs, target, 'partial', ...rest);
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      return origWriteFileSync.call(fs, target, data, ...rest);
    });
    const writeFailResp = await router2.postRoutes.get('/api/context')({
      conversationId: CONV_ID,
      workspaceUris: [`file://${realRepoDir}`],
    });
    assert.equal(writeFailResp.status, 500);
    assert.match(JSON.parse(writeFailResp.body).error, /ENOSPC/);
    assert.deepEqual(
      fs.readdirSync(writeFailDataDir).filter((name) => name.includes('.tmp.')),
      [],
    );
  });

  test('4. ETag invalidates on same-SHA branch switch and new implementation_plan.md', async () => {
    const tempRepo = makeTempDir('agy-router-etag-repo-');
    const tempAppData = makeTempDir('agy-router-etag-appdata-');
    const tempData = makeTempDir('agy-router-etag-data-');
    tmpRoots.push(tempRepo, tempAppData, tempData);
    const realTempRepo = fs.realpathSync(tempRepo);
    initFixtureRepo(realTempRepo);

    const etagConvId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const brainConvDir = path.join(tempAppData, 'brain', etagConvId);
    fs.mkdirSync(brainConvDir, { recursive: true });

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: tempAppData }),
      state: createStateStore(tempData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tempData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: etagConvId,
      workspaceUris: [`file://${realTempRepo}`],
    });

    const sum1 = JSON.parse(
      (
        await router.postRoutes.get('/api/launcher/summary')({
          conversationId: etagConvId,
          repoRoot: realTempRepo,
        })
      ).body,
    );
    const snap1 = JSON.parse(
      (
        await router.postRoutes.get('/api/review/snapshot')({
          conversationId: etagConvId,
          repoRoot: realTempRepo,
        })
      ).body,
    );

    // Same-SHA branch switch
    runGitSync(realTempRepo, ['checkout', '-b', 'feat/new']);
    const sum2 = JSON.parse(
      (
        await router.postRoutes.get('/api/launcher/summary')({
          conversationId: etagConvId,
          repoRoot: realTempRepo,
          etag: sum1.etag,
        })
      ).body,
    );
    assert.equal(sum2.unchanged, false);
    assert.notEqual(sum2.etag, sum1.etag);

    const snap2 = JSON.parse(
      (
        await router.postRoutes.get('/api/review/snapshot')({
          conversationId: etagConvId,
          repoRoot: realTempRepo,
          etag: snap1.etag,
        })
      ).body,
    );
    assert.equal(snap2.unchanged, false);
    assert.notEqual(snap2.etag, snap1.etag);

    // Creating implementation_plan.md changes snapshot ETag
    fs.writeFileSync(path.join(brainConvDir, 'implementation_plan.md'), '# New Plan\n', 'utf8');
    const snap3 = JSON.parse(
      (
        await router.postRoutes.get('/api/review/snapshot')({
          conversationId: etagConvId,
          repoRoot: realTempRepo,
          etag: snap2.etag,
        })
      ).body,
    );
    assert.equal(snap3.unchanged, false);
    assert.notEqual(snap3.etag, snap2.etag);
    assert.equal(snap3.artifacts.implementationPlan, true);
  });

  test('5. POST /api/review/base-ref rejects whitespace, control chars, and unknown refs with 400 without poisoning snapshot', async () => {
    const badSpace = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: 'main branch' },
      UI_TOKEN,
    );
    assert.equal(badSpace.status, 400);

    const badTab = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: 'main\t1' },
      UI_TOKEN,
    );
    assert.equal(badTab.status, 400);

    const badUnknown = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: 'refs-does-not-exist-xyz' },
      UI_TOKEN,
    );
    assert.equal(badUnknown.status, 400);
    assert.match(badUnknown.json.error, /Unknown git ref or commit/);

    const badCaretHead = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: '^HEAD' },
      UI_TOKEN,
    );
    assert.equal(badCaretHead.status, 400);

    // Valid arbitrary rev expression (HEAD~1) succeeds and snapshot preserves autoBase & grouped refs
    const revRes = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: 'HEAD~1' },
      UI_TOKEN,
    );
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.baseRefOverride, 'HEAD~1');

    const snapOverride = await postJson(
      baseUrl,
      '/api/review/snapshot',
      { conversationId: CONV_ID, repoRoot: realRepoDir },
      UI_TOKEN,
    );
    assert.equal(snapOverride.status, 200);
    assert.equal(snapOverride.json.baseRefInfo.source, 'override');
    assert.equal(snapOverride.json.baseRefInfo.baseRef, 'HEAD~1');
    assert.equal(snapOverride.json.baseRefInfo.autoBase.source, 'recorded');
    assert.equal(snapOverride.json.baseRefInfo.autoBase.baseSha, shas.baseSha);
    assert.ok(snapOverride.json.baseRefInfo.localRefs.includes('main'));

    // Reset back to Auto so subsequent tests see clean state
    const resetRes = await postJson(
      baseUrl,
      '/api/review/base-ref',
      { repoRoot: realRepoDir, branch: 'feat/review', baseRef: null },
      UI_TOKEN,
    );
    assert.equal(resetRes.status, 200);

    const snapAfter = await postJson(
      baseUrl,
      '/api/review/snapshot',
      { conversationId: CONV_ID, repoRoot: realRepoDir },
      UI_TOKEN,
    );
    assert.equal(snapAfter.status, 200);
    assert.equal(snapAfter.json.baseRefInfo.source, 'recorded');
  });

  test('5b. resolveBaseRefCached does not poison cache with aborted empty-tree result', async () => {
    const hub = createChangeHub({ debounceMs: 40, idleGraceMs: 5000, degradedFallbackMs: 5000 });
    const keepAliveSub = hub.subscribe({ repoRoot: realRepoDir, dataDir }, () => {});
    let router = null;

    try {
      assert.equal(hub.hasActiveWatch(realRepoDir), true);

      let abortTriggered = false;
      let firstCallCtrl = null;
      let resolveBaseRefCalls = 0;

      const stubGit = {
        ...git,
        async resolveBaseRef(repoRoot, opts) {
          resolveBaseRefCalls += 1;
          if (!abortTriggered && firstCallCtrl) {
            abortTriggered = true;
            firstCallCtrl.abort();
            return {
              source: 'empty-tree',
              baseRef: null,
              baseSha: git.EMPTY_TREE_SHA,
              availableRefs: [],
              localRefs: [],
              remoteRefs: [],
            };
          }
          return git.resolveBaseRef(repoRoot, opts);
        },
      };

      router = createReviewRouter({
        env,
        git: stubGit,
        swarm: createSwarmWatcher({ appDataDir }),
        state,
        agent: { sendMessage: async () => ({}) },
        getPort: () => port,
        uiToken: UI_TOKEN,
        dataDir,
        changeHub: hub,
      });

      const makeMockSseRes = () => {
        const chunks = [];
        return {
          chunks,
          headersSent: false,
          writableEnded: false,
          destroyed: false,
          writeHead() {
            this.headersSent = true;
          },
          write(chunk) {
            chunks.push(String(chunk));
            return true;
          },
          end(chunk) {
            if (chunk) chunks.push(String(chunk));
            this.writableEnded = true;
          },
        };
      };

      const ctxHandler = router.postRoutes.get('/api/context');
      assert.ok(ctxHandler, 'expected /api/context handler');
      const ctxRes = await ctxHandler({
        conversationId: CONV_ID,
        workspaceUris: [`file://${realRepoDir}`],
      });
      assert.equal(ctxRes.status, 200);

      const streamHandler = router.streamRoutes.get('/api/review/stream');
      assert.ok(streamHandler, 'expected /api/review/stream handler');

      // First call aborts mid-resolveBaseRef; stub resolves with degraded empty-tree result
      firstCallCtrl = new AbortController();
      const res1 = makeMockSseRes();
      await streamHandler(
        { conversationId: CONV_ID, repoRoot: realRepoDir },
        {
          res: res1,
          signal: firstCallCtrl.signal,
          startStream: () => {
            res1.headersSent = true;
          },
        },
      );
      assert.equal(abortTriggered, true);

      // Second cached stream hydration must NOT receive the poisoned empty-tree result
      const ctrl2 = new AbortController();
      const res2 = makeMockSseRes();
      await streamHandler(
        { conversationId: CONV_ID, repoRoot: realRepoDir },
        {
          res: res2,
          signal: ctrl2.signal,
          startStream: () => {
            res2.headersSent = true;
          },
        },
      );
      ctrl2.abort();

      const output = res2.chunks.join('');
      const dataLine = output.split('\n').find((line) => line.startsWith('data: '));
      assert.ok(dataLine, `expected SSE data line, got: ${output}`);
      const payload = JSON.parse(dataLine.slice('data: '.length));
      assert.notEqual(payload.baseRefInfo.source, 'empty-tree');
      assert.notEqual(payload.baseRefInfo.baseSha, git.EMPTY_TREE_SHA);
      assert.equal(payload.baseRefInfo.source, 'recorded');
      assert.equal(payload.baseRefInfo.baseSha, shas.baseSha);
      assert.ok(resolveBaseRefCalls >= 2);
    } finally {
      keepAliveSub.unsubscribe();
      router?.close();
      hub.close();
    }
  });

  test('5c. POST /api/review/base-ref forwards signal and aborts without mutating state or returning 400', async () => {
    const testBranch = 'feat/abort-base-ref-test';
    await state.saveBaseRefOverride(realRepoDir, testBranch, 'HEAD~1');
    assert.equal(state.loadBranchState(realRepoDir, testBranch).baseRefOverride, 'HEAD~1');

    let observedSignal = null;
    let ctrlMidCall = null;

    const stubGit = {
      ...git,
      async resolveCommitOrNull(_repoRoot, _ref, opts) {
        observedSignal = opts?.signal ?? null;
        if (ctrlMidCall) {
          ctrlMidCall.abort();
        }
        return null;
      },
    };

    const router = createReviewRouter({
      env,
      git: stubGit,
      swarm: createSwarmWatcher({ appDataDir }),
      state,
      agent: { sendMessage: async () => ({}) },
      getPort: () => port,
      uiToken: UI_TOKEN,
      dataDir,
    });

    try {
      const ctxHandler = router.postRoutes.get('/api/context');
      assert.ok(ctxHandler, 'expected /api/context handler');
      const ctxRes = await ctxHandler({
        conversationId: CONV_ID,
        workspaceUris: [`file://${realRepoDir}`],
      });
      assert.equal(ctxRes.status, 200);

      const handler = router.postRoutes.get('/api/review/base-ref');
      assert.ok(handler, 'expected /api/review/base-ref handler');

      // (a) Pre-aborted signal with baseRef: 'main'
      const preAborted1 = new AbortController();
      preAborted1.abort();
      const resMain = await handler(
        { repoRoot: realRepoDir, branch: testBranch, baseRef: 'main' },
        { signal: preAborted1.signal },
      );
      assert.equal(resMain.status, 500);
      assert.equal(state.loadBranchState(realRepoDir, testBranch).baseRefOverride, 'HEAD~1');

      // (a) Pre-aborted signal with baseRef: null
      const preAborted2 = new AbortController();
      preAborted2.abort();
      const resNull = await handler(
        { repoRoot: realRepoDir, branch: testBranch, baseRef: null },
        { signal: preAborted2.signal },
      );
      assert.equal(resNull.status, 500);
      assert.equal(state.loadBranchState(realRepoDir, testBranch).baseRefOverride, 'HEAD~1');

      // (b) Signal aborted mid-call while resolveCommitOrNull returns null
      ctrlMidCall = new AbortController();
      const resMid = await handler(
        { repoRoot: realRepoDir, branch: testBranch, baseRef: 'main' },
        { signal: ctrlMidCall.signal },
      );
      assert.equal(observedSignal, ctrlMidCall.signal);
      assert.equal(resMid.status, 500);
      assert.equal(state.loadBranchState(realRepoDir, testBranch).baseRefOverride, 'HEAD~1');
    } finally {
      router.close();
    }
  });

  test('5d. POST /api/review/base-ref preserves custom Error signal.reason and falls back on non-Error reasons', async () => {
    const testBranch = 'feat/abort-reason-test';
    await state.saveBaseRefOverride(realRepoDir, testBranch, 'HEAD~1');

    let ctrlMidCall = null;
    let midCallReason = null;

    const stubGit = {
      ...git,
      async resolveCommitOrNull() {
        if (ctrlMidCall) {
          ctrlMidCall.abort(midCallReason);
        }
        return null;
      },
    };

    const router = createReviewRouter({
      env,
      git: stubGit,
      swarm: createSwarmWatcher({ appDataDir }),
      state,
      agent: { sendMessage: async () => ({}) },
      getPort: () => port,
      uiToken: UI_TOKEN,
      dataDir,
    });

    try {
      const ctxHandler = router.postRoutes.get('/api/context');
      assert.ok(ctxHandler, 'expected /api/context handler');
      const ctxRes = await ctxHandler({
        conversationId: CONV_ID,
        workspaceUris: [`file://${realRepoDir}`],
      });
      assert.equal(ctxRes.status, 200);

      const handler = router.postRoutes.get('/api/review/base-ref');
      assert.ok(handler, 'expected /api/review/base-ref handler');

      // Pre-aborted with custom Error reason
      const preAbortedCustom = new AbortController();
      preAbortedCustom.abort(new Error('custom pre-abort reason'));
      const resPreCustom = await handler(
        { repoRoot: realRepoDir, branch: testBranch, baseRef: 'main' },
        { signal: preAbortedCustom.signal },
      );
      assert.equal(resPreCustom.status, 500);
      assert.equal(JSON.parse(resPreCustom.body).error, 'custom pre-abort reason');

      // Mid-call abort with custom Error reason
      ctrlMidCall = new AbortController();
      midCallReason = new Error('custom mid-call abort reason');
      const resMidCustom = await handler(
        { repoRoot: realRepoDir, branch: testBranch, baseRef: 'main' },
        { signal: ctrlMidCall.signal },
      );
      assert.equal(resMidCustom.status, 500);
      assert.equal(JSON.parse(resMidCustom.body).error, 'custom mid-call abort reason');

      // Non-Error abort reason falls back to default AbortError message
      const preAbortedNonError = new AbortController();
      preAbortedNonError.abort('non-error reason');
      const resNonError = await handler(
        { repoRoot: realRepoDir, branch: testBranch, baseRef: 'main' },
        { signal: preAbortedNonError.signal },
      );
      assert.equal(resNonError.status, 500);
      assert.equal(JSON.parse(resNonError.body).error, 'The operation was aborted');

      assert.equal(state.loadBranchState(realRepoDir, testBranch).baseRefOverride, 'HEAD~1');
    } finally {
      router.close();
    }
  });

  test('6. POST /api/review/file-diff forwards oldPath for renames, rejects unsafe oldPath and non-share worktrees', async () => {
    const wtRepo = makeTempDir('agy-router-wt-repo-');
    const wtOutside = makeTempDir('agy-router-wt-outside-');
    const wtAppData = makeTempDir('agy-router-wt-appdata-');
    const wtData = makeTempDir('agy-router-wt-data-');
    tmpRoots.push(wtRepo, wtOutside, wtAppData, wtData);
    const realWtRepo = fs.realpathSync(wtRepo);
    const realWtOutside = fs.realpathSync(path.join(wtOutside));
    const wtPath = path.join(realWtOutside, 'wt-branch');

    runGitSync(realWtRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(realWtRepo, 'old-name.txt'), 'line 1\nline 2\nline 3\n', 'utf8');
    runGitSync(realWtRepo, ['add', 'old-name.txt']);
    runGitSync(realWtRepo, ['commit', '-m', 'init']);
    const baseSha = runGitSync(realWtRepo, ['rev-parse', 'HEAD']);

    runGitSync(realWtRepo, ['mv', 'old-name.txt', 'new-name.txt']);
    runGitSync(realWtRepo, ['commit', '-m', 'rename file']);

    // Add a real git worktree that is NOT registered as an active "share" member in members.json.
    runGitSync(realWtRepo, ['worktree', 'add', '-b', 'wt/nonshare', wtPath, 'HEAD']);

    const wtConvId = '22222222-3333-4444-5555-666666666666';
    const swarmDir = path.join(wtAppData, 'brain', wtConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'native', swarm_id: 's-wt' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'WT Swarm',
        members: {
          'branch-worker': {
            role: 'worker',
            phase: 'WORKING',
            workspace_mode: 'branch',
            workspace: wtPath,
          },
        },
      }),
      'utf8',
    );

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: wtAppData }),
      state: createStateStore(wtData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: wtData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: wtConvId,
      workspaceUris: [`file://${realWtRepo}`],
    });

    // Rename diff with oldPath produces rename headers
    const renameResp = await router.postRoutes.get('/api/review/file-diff')({
      conversationId: wtConvId,
      repoRoot: realWtRepo,
      filePath: 'new-name.txt',
      oldPath: 'old-name.txt',
      baseSha,
    });
    assert.equal(renameResp.status, 200);
    const renameJson = JSON.parse(renameResp.body);
    assert.match(renameJson.patch, /rename from old-name\.txt/);
    assert.match(renameJson.patch, /rename to new-name\.txt/);

    // Reject absolute oldPath with 403
    const absOldResp = await router.postRoutes.get('/api/review/file-diff')({
      conversationId: wtConvId,
      repoRoot: realWtRepo,
      filePath: 'new-name.txt',
      oldPath: '/etc/passwd',
      baseSha,
    });
    assert.equal(absOldResp.status, 403);

    // Reject escaping oldPath with 403
    const escOldResp = await router.postRoutes.get('/api/review/file-diff')({
      conversationId: wtConvId,
      repoRoot: realWtRepo,
      filePath: 'new-name.txt',
      oldPath: '../../etc/passwd',
      baseSha,
    });
    assert.equal(escOldResp.status, 403);

    // Reject valid git worktree that is workspace_mode: 'branch' (not active 'share')
    const nonShareWtResp = await router.postRoutes.get('/api/review/file-diff')({
      conversationId: wtConvId,
      repoRoot: realWtRepo,
      filePath: 'new-name.txt',
      worktreePath: wtPath,
      baseSha,
    });
    assert.equal(nonShareWtResp.status, 403);
  });

  test('7. /api/launcher/summary merges Swarm base provenance and filters unresolved short SHAs in multi-repo workspaces', async () => {
    const repoA = makeTempDir('agy-router-repoA-');
    const repoB = makeTempDir('agy-router-repoB-');
    const mrAppData = makeTempDir('agy-router-mr-appdata-');
    const mrData = makeTempDir('agy-router-mr-data-');
    tmpRoots.push(repoA, repoB, mrAppData, mrData);
    const realRepoA = fs.realpathSync(repoA);
    const realRepoB = fs.realpathSync(repoB);
    const shasA = initFixtureRepo(realRepoA);
    // Give repoB distinct content so its commit SHAs never collide with repoA.
    runGitSync(realRepoB, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(realRepoB, 'README.md'), 'repo B base\n', 'utf8');
    runGitSync(realRepoB, ['add', 'README.md']);
    runGitSync(realRepoB, ['commit', '-m', 'chore: repo B init']);
    runGitSync(realRepoB, ['checkout', '-b', 'feat/review']);
    fs.writeFileSync(path.join(realRepoB, 'b.txt'), 'repo B change\n', 'utf8');
    runGitSync(realRepoB, ['add', 'b.txt']);
    runGitSync(realRepoB, ['commit', '-m', 'feat: repo B commit']);

    const mrConvId = '33333333-4444-5555-6666-777777777777';
    const swarmDir = path.join(mrAppData, 'brain', mrConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'native', swarm_id: 's-mr' }),
      'utf8',
    );
    const shortBaseA = shasA.planSha.slice(0, 7);
    const boardLine = {
      seq: 1,
      agent: 'coordinator',
      time: '2026-01-01T00:00:01Z',
      text: `gate: base=${shortBaseA} wave=wave-1 landed: w1=${shasA.oneOffSha.slice(0, 7)}`,
    };
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), `${JSON.stringify(boardLine)}\n`, 'utf8');

    const mrState = createStateStore(mrData);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: mrAppData }),
      state: mrState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: mrData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: mrConvId,
      workspaceUris: [`file://${realRepoA}`, `file://${realRepoB}`],
    });

    // Summary for repoA merges base=planSha so only 1 file (oneoff.txt) changed relative to planSha.
    const sumA = JSON.parse(
      (
        await router.postRoutes.get('/api/launcher/summary')({
          conversationId: mrConvId,
          repoRoot: realRepoA,
        })
      ).body,
    );
    assert.equal(sumA.changedFileCount, 1);

    // Snapshot for repoB must NOT persist repoA's unresolved short SHAs into repoB's branch-state.json.
    const snapB = await router.postRoutes.get('/api/review/snapshot')({
      conversationId: mrConvId,
      repoRoot: realRepoB,
    });
    assert.equal(snapB.status, 200);
    const stateB = mrState.loadBranchState(realRepoB, 'feat/review');
    assert.equal(stateB.recordedBaseSha, null);
    assert.deepEqual(stateB.provenance, {});
  });

  test('8. resolveOpenReviewRound ignores other repo/branch round-1 and recognizes awaiting_reply', async () => {
    const rA = makeTempDir('agy-router-rrA-');
    const rB = makeTempDir('agy-router-rrB-');
    const rrAppData = makeTempDir('agy-router-rr-appdata-');
    const rrData = makeTempDir('agy-router-rr-data-');
    tmpRoots.push(rA, rB, rrAppData, rrData);
    const realRA = fs.realpathSync(rA);
    const realRB = fs.realpathSync(rB);
    initFixtureRepo(realRA);
    initFixtureRepo(realRB);

    const rrConvId = '44444444-5555-6666-7777-888888888888';
    const rrState = createStateStore(rrData);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: rrAppData }),
      state: rrState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: rrData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: rrConvId,
      workspaceUris: [`file://${realRA}`, `file://${realRB}`],
    });

    // Create a completed round-1 in repoB and an open round-1 in repoA (registered in open-rounds.json).
    const roundB = (
      await rrState.createReviewRound(realRB, 'feat/review', {
        conversationId: null,
        mode: 'copy',
        preReviewSha: null,
        generalNote: 'note B',
        registerOpen: false,
      })
    ).round;
    await rrState.closeOrReclassifyRound(realRB, 'feat/review', roundB.roundId, {
      action: 'close',
      keepShas: [],
    });

    const roundA = (
      await rrState.createReviewRound(realRA, 'feat/review', {
        conversationId: rrConvId,
        mode: 'quick-fix',
        preReviewSha: runGitSync(realRA, ['rev-parse', 'HEAD']),
        generalNote: 'note A',
        registerOpen: true,
      })
    ).round;
    assert.equal(roundA.roundId, 'round-1');

    // repoB summary must NOT match repoB's completed round-1 via repoA's open-rounds.json entry.
    const sumB = JSON.parse(
      (
        await router.postRoutes.get('/api/launcher/summary')({
          conversationId: rrConvId,
          repoRoot: realRB,
        })
      ).body,
    );
    assert.equal(sumB.openRound, null);

    // Transition repoA round-1 to awaiting_reply via pending result file.
    fs.writeFileSync(
      path.join(path.dirname(roundA.exportJsonPath), 'round-1-result.json'),
      JSON.stringify({
        roundId: roundA.roundId,
        conversationId: rrConvId,
        repoRoot: realRA,
        branch: 'feat/review',
        preReviewSha: roundA.preReviewSha,
        postReviewSha: roundA.preReviewSha,
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const sumA = JSON.parse(
      (
        await router.postRoutes.get('/api/launcher/summary')({
          conversationId: rrConvId,
          repoRoot: realRA,
        })
      ).body,
    );
    assert.ok(sumA.openRound);
    assert.equal(sumA.openRound.status, 'awaiting_reply');
  });

  test('9. rounds/send guards open/awaiting_reply with 409 after ingesting pending results; rounds/update requires reclassifyKind', async () => {
    const rsRepoA = makeTempDir('agy-router-rsA-');
    const rsRepoB = makeTempDir('agy-router-rsB-');
    const rsAppData = makeTempDir('agy-router-rs-appdata-');
    const rsData = makeTempDir('agy-router-rs-data-');
    tmpRoots.push(rsRepoA, rsRepoB, rsAppData, rsData);
    const realRsA = fs.realpathSync(rsRepoA);
    const realRsB = fs.realpathSync(rsRepoB);
    const rsShasA = initFixtureRepo(realRsA);
    initFixtureRepo(realRsB);

    const rsConvId = '55555555-6666-7777-8888-999999999999';
    const rsState = createStateStore(rsData);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: rsAppData }),
      state: rsState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: rsData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: rsConvId,
      workspaceUris: [`file://${realRsA}`, `file://${realRsB}`],
    });

    const firstSend = await router.postRoutes.get('/api/review/rounds/send')({
      conversationId: rsConvId,
      repoRoot: realRsA,
      branch: 'feat/review',
      mode: 'quick-fix',
    });
    assert.equal(firstSend.status, 200);
    const round1 = JSON.parse(firstSend.body).round;

    // Duplicate send while open returns 409
    const dupOpen = await router.postRoutes.get('/api/review/rounds/send')({
      conversationId: rsConvId,
      repoRoot: realRsA,
      branch: 'feat/review',
      mode: 'quick-fix',
    });
    assert.equal(dupOpen.status, 409);

    // Transition to awaiting_reply; duplicate send still returns 409
    const resultPath = path.join(path.dirname(round1.exportJsonPath), 'round-1-result.json');
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        roundId: round1.roundId,
        conversationId: rsConvId,
        repoRoot: realRsA,
        branch: 'feat/review',
        preReviewSha: round1.preReviewSha,
        postReviewSha: round1.preReviewSha,
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const dupAwaiting = await router.postRoutes.get('/api/review/rounds/send')({
      conversationId: rsConvId,
      repoRoot: realRsA,
      branch: 'feat/review',
      mode: 'quick-fix',
    });
    assert.equal(dupAwaiting.status, 409);

    // Now write a completed result on disk for repoA and send from repoB:
    // pre-409 ingestion must clear repoA's open-rounds entry and allow repoB send!
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        roundId: round1.roundId,
        conversationId: rsConvId,
        repoRoot: realRsA,
        branch: 'feat/review',
        preReviewSha: round1.preReviewSha,
        postReviewSha: rsShasA.oneOffSha,
        reportedShas: [rsShasA.oneOffSha],
        recordedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const sendB = await router.postRoutes.get('/api/review/rounds/send')({
      conversationId: rsConvId,
      repoRoot: realRsB,
      branch: 'feat/review',
      mode: 'quick-fix',
    });
    assert.equal(sendB.status, 200);

    // rounds/update with action: 'reclassify' missing reclassifyKind returns 400
    const missingKind = await router.postRoutes.get('/api/review/rounds/update')({
      repoRoot: realRsA,
      branch: 'feat/review',
      roundId: round1.roundId,
      action: 'reclassify',
      keepShas: [],
    });
    assert.equal(missingKind.status, 400);
  });

  test('10. static file registration skips unsupported extensions and files over 10 MB', () => {
    const tmpDist = makeTempDir('agy-router-dist-limits-');
    tmpRoots.push(tmpDist);
    fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><html></html>', 'utf8');
    fs.writeFileSync(path.join(tmpDist, 'ok.js'), 'export const x = 1;', 'utf8');
    fs.writeFileSync(path.join(tmpDist, 'secret.env'), 'SECRET=1', 'utf8');
    fs.writeFileSync(path.join(tmpDist, 'huge.js'), Buffer.alloc(10 * 1024 * 1024 + 1));

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state,
      agent: { async sendReviewMessage() {} },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      distDir: tmpDist,
    });
    assert.equal(router.staticRoutes.has('/review/ok.js'), true);
    assert.equal(router.staticRoutes.has('/review/secret.env'), false);
    assert.equal(router.staticRoutes.has('/review/huge.js'), false);
  });

  test('11. concurrent summary calls coalesce and snapshot calls with distinct compareRoundId do not collide', async () => {
    const tmpRepo = makeTempDir('agy-router-coal-repo-');
    const tmpAppData = makeTempDir('agy-router-coal-appdata-');
    const tmpData = makeTempDir('agy-router-coal-data-');
    tmpRoots.push(tmpRepo, tmpAppData, tmpData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const repoShas = initFixtureRepo(realTmpRepo);
    const coalConvId = '66666666-7777-8888-9999-aaaaaaaaaaaa';

    let diffSummaryCalls = 0;
    let listCommitsCalls = 0;
    const wrappedGit = {
      ...git,
      async getBranchDiffSummary(...args) {
        diffSummaryCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return git.getBranchDiffSummary(...args);
      },
      async listCommits(...args) {
        listCommitsCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return git.listCommits(...args);
      },
    };

    const localState = createStateStore(tmpData);
    const round1 = (
      await localState.createReviewRound(realTmpRepo, 'feat/review', {
        conversationId: null,
        mode: 'copy',
        preReviewSha: repoShas.baseSha,
        generalNote: 'r1',
        registerOpen: false,
      })
    ).round;
    await localState.closeOrReclassifyRound(realTmpRepo, 'feat/review', round1.roundId, {
      action: 'close',
      keepShas: [repoShas.planSha],
      postReviewSha: repoShas.planSha,
    });
    const round2 = (
      await localState.createReviewRound(realTmpRepo, 'feat/review', {
        conversationId: null,
        mode: 'copy',
        preReviewSha: repoShas.planSha,
        generalNote: 'r2',
        registerOpen: false,
      })
    ).round;
    await localState.closeOrReclassifyRound(realTmpRepo, 'feat/review', round2.roundId, {
      action: 'close',
      keepShas: [repoShas.oneOffSha],
      postReviewSha: repoShas.oneOffSha,
    });

    const router = createReviewRouter({
      env,
      git: wrappedGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: localState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: coalConvId,
      workspaceUris: [`file://${realTmpRepo}`],
    });

    const summaryHandler = router.postRoutes.get('/api/launcher/summary');
    const [sum1Resp, sum2Resp] = await Promise.all([
      summaryHandler({ conversationId: coalConvId, repoRoot: realTmpRepo }),
      summaryHandler({ conversationId: coalConvId, repoRoot: realTmpRepo }),
    ]);
    assert.equal(sum1Resp.status, 200);
    assert.equal(sum2Resp.status, 200);
    assert.equal(diffSummaryCalls, 1);

    diffSummaryCalls = 0;
    listCommitsCalls = 0;
    const snapHandler = router.postRoutes.get('/api/review/snapshot');
    const [snap1Resp, snap2Resp] = await Promise.all([
      snapHandler({
        conversationId: coalConvId,
        repoRoot: realTmpRepo,
        compareRoundId: round1.roundId,
        compareRoundPoint: 'pre',
      }),
      snapHandler({
        conversationId: coalConvId,
        repoRoot: realTmpRepo,
        compareRoundId: round2.roundId,
        compareRoundPoint: 'pre',
      }),
    ]);
    assert.equal(snap1Resp.status, 200);
    assert.equal(snap2Resp.status, 200);
    const snap1 = JSON.parse(snap1Resp.body);
    const snap2 = JSON.parse(snap2Resp.body);
    assert.equal(snap1.baseRefInfo.baseSha, repoShas.baseSha);
    assert.equal(snap2.baseRefInfo.baseSha, repoShas.planSha);
    assert.equal(diffSummaryCalls, 2);
    assert.equal(listCommitsCalls, 2);
  });

  test('12. /api/launcher/summary uses lean git options and still invalidates ETag on dirty edits and branch switches', async () => {
    const tmpRepo = makeTempDir('agy-router-lean-repo-');
    const tmpAppData = makeTempDir('agy-router-lean-appdata-');
    const tmpData = makeTempDir('agy-router-lean-data-');
    tmpRoots.push(tmpRepo, tmpAppData, tmpData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);
    const leanConvId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';

    const recordedResolveOpts = [];
    const recordedDiffOpts = [];
    const wrappedGit = {
      ...git,
      async resolveBaseRef(repoRoot, opts) {
        recordedResolveOpts.push(opts);
        return git.resolveBaseRef(repoRoot, opts);
      },
      async getBranchDiffSummary(repoRoot, baseSha, headRef, opts) {
        recordedDiffOpts.push(opts);
        return git.getBranchDiffSummary(repoRoot, baseSha, headRef, opts);
      },
    };

    const router = createReviewRouter({
      env,
      git: wrappedGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: leanConvId,
      workspaceUris: [`file://${realTmpRepo}`],
    });

    const summaryHandler = router.postRoutes.get('/api/launcher/summary');
    const sum1 = JSON.parse(
      (await summaryHandler({ conversationId: leanConvId, repoRoot: realTmpRepo })).body,
    );
    assert.equal(sum1.unchanged, false);
    assert.equal(recordedResolveOpts.at(-1)?.includeAvailableRefs, false);
    assert.equal(recordedDiffOpts.at(-1)?.includeNumstat, false);
    assert.equal(recordedDiffOpts.at(-1)?.skipContentHash, true);

    fs.writeFileSync(path.join(realTmpRepo, 'dirty-lean.txt'), 'v1\n', 'utf8');
    const sumDirty = JSON.parse(
      (
        await summaryHandler({
          conversationId: leanConvId,
          repoRoot: realTmpRepo,
          etag: sum1.etag,
        })
      ).body,
    );
    assert.equal(sumDirty.unchanged, false);
    assert.notEqual(sumDirty.etag, sum1.etag);

    runGitSync(realTmpRepo, ['checkout', '-b', 'feat/lean-switch']);
    const sumBranch = JSON.parse(
      (
        await summaryHandler({
          conversationId: leanConvId,
          repoRoot: realTmpRepo,
          etag: sumDirty.etag,
        })
      ).body,
    );
    assert.equal(sumBranch.unchanged, false);
    assert.notEqual(sumBranch.etag, sumDirty.etag);
  });

  test('13. repeated polls with unchanged swarm signature invoke git.resolveCommitShas at most once', async () => {
    const tmpRepo = makeTempDir('agy-router-prov-repo-');
    const tmpAppData = makeTempDir('agy-router-prov-appdata-');
    const tmpData = makeTempDir('agy-router-prov-data-');
    tmpRoots.push(tmpRepo, tmpAppData, tmpData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const repoShas = initFixtureRepo(realTmpRepo);
    const provConvId = '88888888-9999-aaaa-bbbb-cccccccccccc';

    const swarmDir = path.join(tmpAppData, 'brain', provConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'native', swarm_id: 's-prov' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({
        seq: 1,
        agent: 'coordinator',
        time: '2026-01-01T00:00:01Z',
        text: `gate: base=${repoShas.baseSha.slice(0, 7)} wave=wave-1 landed: w1=${repoShas.planSha.slice(0, 7)}`,
      })}\n`,
      'utf8',
    );

    let resolveShaCalls = 0;
    const wrappedGit = {
      ...git,
      async resolveCommitShas(...args) {
        resolveShaCalls += 1;
        return git.resolveCommitShas(...args);
      },
    };

    const router = createReviewRouter({
      env,
      git: wrappedGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: provConvId,
      workspaceUris: [`file://${realTmpRepo}`],
    });

    const summaryHandler = router.postRoutes.get('/api/launcher/summary');
    const snapHandler = router.postRoutes.get('/api/review/snapshot');
    await summaryHandler({ conversationId: provConvId, repoRoot: realTmpRepo });
    await summaryHandler({ conversationId: provConvId, repoRoot: realTmpRepo });
    await snapHandler({ conversationId: provConvId, repoRoot: realTmpRepo });
    await snapHandler({ conversationId: provConvId, repoRoot: realTmpRepo });
    assert.equal(resolveShaCalls, 1);
  });

  test('14. POST /api/review/rounds/send records accurate unbornHead in open-rounds.json', async () => {
    const normalRepo = makeTempDir('agy-router-unborn-false-');
    const unbornRepo = makeTempDir('agy-router-unborn-true-');
    const tmpAppData = makeTempDir('agy-router-unborn-appdata-');
    const tmpData = makeTempDir('agy-router-unborn-data-');
    tmpRoots.push(normalRepo, unbornRepo, tmpAppData, tmpData);
    const realNormalRepo = fs.realpathSync(normalRepo);
    const realUnbornRepo = fs.realpathSync(unbornRepo);
    initFixtureRepo(realNormalRepo);
    runGitSync(realUnbornRepo, ['init', '-b', 'main']);

    const normalConvId = '99999999-aaaa-bbbb-cccc-dddddddddddd';
    const unbornConvId = 'aaaaaaaa-1111-2222-3333-444444444444';

    const wrappedGit = {
      ...git,
      async detectGitRoots(paths, opts) {
        const detected = await git.detectGitRoots(paths, opts);
        return detected.map((r) => (r.repoRoot === realNormalRepo ? { ...r, headSha: null } : r));
      },
    };

    const localState = createStateStore(tmpData);
    const router = createReviewRouter({
      env,
      git: wrappedGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: localState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: normalConvId,
      workspaceUris: [`file://${realNormalRepo}`],
    });
    await router.postRoutes.get('/api/context')({
      conversationId: unbornConvId,
      workspaceUris: [`file://${realUnbornRepo}`],
    });

    const sendHandler = router.postRoutes.get('/api/review/rounds/send');
    const respNormal = await sendHandler({
      conversationId: normalConvId,
      repoRoot: realNormalRepo,
      branch: 'feat/review',
      mode: 'quick-fix',
    });
    assert.equal(respNormal.status, 200);
    assert.equal(localState.getOpenRoundForConversation(normalConvId)?.unbornHead, false);

    const respUnborn = await sendHandler({
      conversationId: unbornConvId,
      repoRoot: realUnbornRepo,
      branch: 'main',
      mode: 'quick-fix',
    });
    assert.equal(respUnborn.status, 200);
    assert.equal(localState.getOpenRoundForConversation(unbornConvId)?.unbornHead, true);
  });

  test('15. POST /api/review/file-diff forwards valid status and coerces invalid status to undefined', async () => {
    const tmpRepo = makeTempDir('agy-router-status-repo-');
    const tmpAppData = makeTempDir('agy-router-status-appdata-');
    const tmpData = makeTempDir('agy-router-status-data-');
    tmpRoots.push(tmpRepo, tmpAppData, tmpData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const repoShas = initFixtureRepo(realTmpRepo);
    fs.writeFileSync(path.join(realTmpRepo, 'untracked-status.txt'), 'hello\n', 'utf8');
    const statusConvId = 'bbbbbbbb-2222-3333-4444-555555555555';

    const recordedPatchOpts = [];
    const wrappedGit = {
      ...git,
      async getFilePatch(repoRoot, baseSha, headRef, filePath, opts) {
        recordedPatchOpts.push(opts);
        return git.getFilePatch(repoRoot, baseSha, headRef, filePath, opts);
      },
    };

    const router = createReviewRouter({
      env,
      git: wrappedGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    await router.postRoutes.get('/api/context')({
      conversationId: statusConvId,
      workspaceUris: [`file://${realTmpRepo}`],
    });

    const diffHandler = router.postRoutes.get('/api/review/file-diff');
    const resU = await diffHandler({
      conversationId: statusConvId,
      repoRoot: realTmpRepo,
      filePath: 'untracked-status.txt',
      baseSha: repoShas.baseSha,
      status: 'U',
    });
    assert.equal(resU.status, 200);
    assert.equal(recordedPatchOpts.at(-1)?.status, 'U');

    const resM = await diffHandler({
      conversationId: statusConvId,
      repoRoot: realTmpRepo,
      filePath: 'plan-file.txt',
      baseSha: repoShas.baseSha,
      status: 'M',
    });
    assert.equal(resM.status, 200);
    assert.equal(recordedPatchOpts.at(-1)?.status, 'M');

    const resBad = await diffHandler({
      conversationId: statusConvId,
      repoRoot: realTmpRepo,
      filePath: 'untracked-status.txt',
      baseSha: repoShas.baseSha,
      status: 'INVALID',
    });
    assert.equal(resBad.status, 200);
    assert.equal(recordedPatchOpts.at(-1)?.status, undefined);
  });

  function readSseEvents(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const queue = [];

    const parseBlocks = () => {
      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        sepIdx = buffer.indexOf('\n\n');
        if (!block.trim() || block.trim().startsWith(':')) continue;
        let event = 'message';
        let id = null;
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('id:')) id = line.slice(3).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        const rawData = dataLines.join('\n');
        let data = rawData;
        try {
          data = JSON.parse(rawData);
        } catch {
          // leave raw string
        }
        queue.push({ event, id, data });
      }
    };

    return {
      async next(timeoutMs = 5000) {
        if (queue.length > 0) return queue.shift();
        const deadline = Date.now() + timeoutMs;
        while (queue.length === 0) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`);
          }
          const readPromise = reader.read();
          let timer;
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`)),
              remaining,
            );
          });
          let chunk;
          try {
            chunk = await Promise.race([readPromise, timeoutPromise]);
          } finally {
            clearTimeout(timer);
          }
          if (chunk.done) return null;
          buffer += decoder.decode(chunk.value, { stream: true });
          parseBlocks();
        }
        return queue.shift();
      },
      async close() {
        await reader.cancel().catch(() => {});
      },
    };
  }

  test('16. startup dist snapshot serves original bytes after dist overwrite/delete and skips >10 MB & new files', () => {
    const snapDist = makeTempDir('agy-router-snapdist-');
    tmpRoots.push(snapDist);
    fs.mkdirSync(path.join(snapDist, 'assets'), { recursive: true });
    const origIndex = '<!doctype html><html><body>original index</body></html>';
    const origJs = `export const payload = "${'a'.repeat(1500)}";\n`;
    fs.writeFileSync(path.join(snapDist, 'index.html'), origIndex, 'utf8');
    fs.writeFileSync(path.join(snapDist, 'assets', 'old.js'), origJs, 'utf8');
    fs.writeFileSync(path.join(snapDist, 'assets', 'huge.js'), Buffer.alloc(10 * 1024 * 1024 + 1));

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state,
      agent: { async sendReviewMessage() {} },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      distDir: snapDist,
    });

    // Mutate dist on disk after router construction
    fs.writeFileSync(
      path.join(snapDist, 'index.html'),
      '<!doctype html><html><body>OVERWRITTEN</body></html>',
      'utf8',
    );
    fs.unlinkSync(path.join(snapDist, 'assets', 'old.js'));
    fs.writeFileSync(
      path.join(snapDist, 'assets', 'new.js'),
      'export const fresh = true;\n',
      'utf8',
    );

    const reviewResp = router.staticRoutes.get('/review')();
    assert.equal(reviewResp.status, 200);
    assert.equal(reviewResp.headers['Cache-Control'], 'no-store');
    assert.equal(reviewResp.body.toString('utf8'), origIndex);

    const reviewSlashResp = router.staticRoutes.get('/review/')();
    assert.equal(reviewSlashResp.status, 200);
    assert.equal(reviewSlashResp.body.toString('utf8'), origIndex);

    const oldAssetResp = router.staticRoutes.get('/review/assets/old.js')();
    assert.equal(oldAssetResp.status, 200);
    assert.equal(oldAssetResp.headers['Cache-Control'], 'public, max-age=31536000, immutable');
    assert.equal(oldAssetResp.body.toString('utf8'), origJs);
    assert.ok(
      Buffer.isBuffer(oldAssetResp.gzipBody),
      'compressible asset >= 1KB should be pre-gzipped',
    );
    assert.equal(zlib.gunzipSync(oldAssetResp.gzipBody).toString('utf8'), origJs);

    assert.equal(router.staticRoutes.has('/review/assets/new.js'), false);
    assert.equal(router.staticRoutes.has('/review/assets/huge.js'), false);
    router.close?.();
  });

  test('17. gzip negotiation serves pre-gzipped static assets and raw bytes when gzip is not accepted', async () => {
    const gzDist = makeTempDir('agy-router-gzdist-');
    tmpRoots.push(gzDist);
    const bigJs = `export const data = "${'hello-world-'.repeat(200)}";\n`;
    fs.mkdirSync(path.join(gzDist, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(gzDist, 'index.html'),
      '<!doctype html><html><body>gz</body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(gzDist, 'assets', 'app.js'), bigJs, 'utf8');

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state,
      agent: { async sendReviewMessage() {} },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      distDir: gzDist,
    });
    const gzServer = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const gzPort = gzServer.address().port;
    try {
      const gzResp = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: gzPort,
            path: '/review/assets/app.js',
            method: 'GET',
            headers: { 'Accept-Encoding': 'gzip' },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(gzResp.status, 200);
      assert.equal(gzResp.headers['content-encoding'], 'gzip');
      assert.match(gzResp.headers.vary || '', /Accept-Encoding/i);
      assert.equal(zlib.gunzipSync(gzResp.body).toString('utf8'), bigJs);

      const rawResp = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: gzPort,
            path: '/review/assets/app.js',
            method: 'GET',
            headers: { 'Accept-Encoding': 'identity' },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(rawResp.status, 200);
      assert.equal(rawResp.headers['content-encoding'], undefined);
      assert.equal(rawResp.body.toString('utf8'), bigJs);
    } finally {
      await new Promise((resolve) => gzServer.close(() => resolve()));
    }
  });

  test('18. POST /api/review/file-diffs batches tracked/untracked/renamed files and enforces guards', async () => {
    const batchRepo = makeTempDir('agy-router-batch-repo-');
    const batchOutside = makeTempDir('agy-router-batch-out-');
    const batchAppData = makeTempDir('agy-router-batch-appdata-');
    const batchData = makeTempDir('agy-router-batch-data-');
    tmpRoots.push(batchRepo, batchOutside, batchAppData, batchData);
    const realBatchRepo = fs.realpathSync(batchRepo);
    const realBatchOut = fs.realpathSync(batchOutside);
    const wtPath = path.join(realBatchOut, 'wt-branch');

    runGitSync(realBatchRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(realBatchRepo, 'mod.txt'), 'v1\n', 'utf8');
    fs.writeFileSync(path.join(realBatchRepo, 'old.txt'), 'rename me\nline2\n', 'utf8');
    runGitSync(realBatchRepo, ['add', '.']);
    runGitSync(realBatchRepo, ['commit', '-m', 'init']);
    const baseSha = runGitSync(realBatchRepo, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(realBatchRepo, 'mod.txt'), 'v2\n', 'utf8');
    runGitSync(realBatchRepo, ['mv', 'old.txt', 'new.txt']);
    runGitSync(realBatchRepo, ['add', 'mod.txt']);
    runGitSync(realBatchRepo, ['commit', '-m', 'changes']);
    fs.writeFileSync(path.join(realBatchRepo, 'untracked.txt'), 'fresh file\n', 'utf8');
    runGitSync(realBatchRepo, ['worktree', 'add', '-b', 'wt/nonshare', wtPath, 'HEAD']);

    const batchConvId = 'cccccccc-1111-2222-3333-444444444444';
    const swarmDir = path.join(batchAppData, 'brain', batchConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'native', swarm_id: 's-b' }),
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'B',
        members: {
          'b-worker': {
            role: 'worker',
            phase: 'WORKING',
            workspace_mode: 'branch',
            workspace: wtPath,
          },
        },
      }),
    );

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: batchAppData }),
      state: createStateStore(batchData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: batchData,
    });
    const batchServer = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const batchUrl = `http://127.0.0.1:${batchServer.address().port}`;
    try {
      await postJson(
        batchUrl,
        '/api/context',
        { conversationId: batchConvId, workspaceUris: [`file://${realBatchRepo}`] },
        UI_TOKEN,
      );

      const okRes = await postJson(
        batchUrl,
        '/api/review/file-diffs',
        {
          conversationId: batchConvId,
          repoRoot: realBatchRepo,
          baseSha,
          files: [
            { key: 'k-mod', filePath: 'mod.txt', status: 'M' },
            { key: 'k-ren', filePath: 'new.txt', oldPath: 'old.txt', status: 'R' },
            { key: 'k-unt', filePath: 'untracked.txt', status: 'U' },
          ],
        },
        UI_TOKEN,
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json.diffs['k-mod'].worktreePath, null);
      assert.match(okRes.json.diffs['k-mod'].patch, /\+v2/);
      assert.equal(okRes.json.diffs['k-ren'].worktreePath, null);
      assert.match(okRes.json.diffs['k-ren'].patch, /rename from old\.txt/);
      assert.equal(okRes.json.diffs['k-unt'].worktreePath, null);
      assert.match(okRes.json.diffs['k-unt'].patch, /\+fresh file/);

      // Reject > 30 files with 400
      const tooMany = await postJson(
        batchUrl,
        '/api/review/file-diffs',
        {
          conversationId: batchConvId,
          repoRoot: realBatchRepo,
          files: Array.from({ length: 31 }, (_, i) => ({ filePath: `f${i}.txt` })),
        },
        UI_TOKEN,
      );
      assert.equal(tooMany.status, 400);

      // Reject path traversal with 403
      const trav = await postJson(
        batchUrl,
        '/api/review/file-diffs',
        {
          conversationId: batchConvId,
          repoRoot: realBatchRepo,
          files: [{ filePath: '../../etc/passwd' }],
        },
        UI_TOKEN,
      );
      assert.equal(trav.status, 403);

      // Reject non-share worktree with 403
      const badWt = await postJson(
        batchUrl,
        '/api/review/file-diffs',
        {
          conversationId: batchConvId,
          repoRoot: realBatchRepo,
          files: [{ filePath: 'mod.txt', worktreePath: wtPath }],
        },
        UI_TOKEN,
      );
      assert.equal(badWt.status, 403);
    } finally {
      await new Promise((resolve) => batchServer.close(() => resolve()));
    }
  });

  test('19. POST /api/review/stream and /api/launcher/stream enforce auth, hydrate, push live updates, and close cleanly', async () => {
    const sseRepo = makeTempDir('agy-router-sse-repo-');
    const sseAppData = makeTempDir('agy-router-sse-appdata-');
    const sseData = makeTempDir('agy-router-sse-data-');
    const sseOutside = makeTempDir('agy-router-sse-out-');
    tmpRoots.push(sseRepo, sseAppData, sseData, sseOutside);
    const realSseRepo = fs.realpathSync(sseRepo);
    const sseShas = initFixtureRepo(realSseRepo);
    const sseConvId = 'dddddddd-1111-2222-3333-444444444444';

    const localState = createStateStore(sseData);
    const round1 = (
      await localState.createReviewRound(realSseRepo, 'feat/review', {
        conversationId: null,
        mode: 'copy',
        preReviewSha: sseShas.baseSha,
        generalNote: 'r1',
        registerOpen: false,
      })
    ).round;
    await localState.closeOrReclassifyRound(realSseRepo, 'feat/review', round1.roundId, {
      action: 'close',
      keepShas: [sseShas.planSha],
      postReviewSha: sseShas.planSha,
    });

    const invalidationEvents = [];
    const hub = createChangeHub({ debounceMs: 40, mutationDebounceMs: 10, idleGraceMs: 20 });
    hub.onRepoInvalidated((root, reason) => {
      invalidationEvents.push({ root, reason });
    });

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: sseAppData }),
      state: localState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: sseData,
      changeHub: hub,
      sseKeepaliveMs: 5000,
    });
    const sseServer = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const sseUrl = `http://127.0.0.1:${sseServer.address().port}`;
    try {
      // 405 on GET
      assert.equal((await fetch(`${sseUrl}/api/review/stream`)).status, 405);
      assert.equal((await fetch(`${sseUrl}/api/launcher/stream`)).status, 405);

      // 401 on unauthorized POST / PUT / non-GET static / unknown
      assert.equal((await postJson(sseUrl, '/api/review/stream', {})).status, 401);
      assert.equal((await postJson(sseUrl, '/api/launcher/stream', {})).status, 401);
      assert.equal((await fetch(`${sseUrl}/api/review/stream`, { method: 'PUT' })).status, 401);
      assert.equal((await fetch(`${sseUrl}/review`, { method: 'POST' })).status, 401);
      assert.equal((await fetch(`${sseUrl}/unknown`, { method: 'POST' })).status, 401);

      // 405 on authorized PUT
      assert.equal(
        (
          await fetch(`${sseUrl}/api/review/stream`, {
            method: 'PUT',
            headers: { 'X-Sidecar-Token': UI_TOKEN },
          })
        ).status,
        405,
      );

      await postJson(
        sseUrl,
        '/api/context',
        { conversationId: sseConvId, workspaceUris: [`file://${realSseRepo}`] },
        UI_TOKEN,
      );

      // Pre-stream JSON 403 for unregistered repo
      const unregRes = await postJson(
        sseUrl,
        '/api/launcher/stream',
        { conversationId: sseConvId, repoRoot: sseOutside },
        UI_TOKEN,
      );
      assert.equal(unregRes.status, 403);
      assert.match(unregRes.headers.get('content-type') || '', /application\/json/);

      // Pre-stream JSON 404 for unknown compareRoundId
      const missingRoundRes = await postJson(
        sseUrl,
        '/api/review/stream',
        { conversationId: sseConvId, repoRoot: realSseRepo, compareRoundId: 'round-999' },
        UI_TOKEN,
      );
      assert.equal(missingRoundRes.status, 404);
      assert.match(missingRoundRes.headers.get('content-type') || '', /application\/json/);

      // Stream honors compareRoundPoint: 'pre' and 'post'
      const preCtrl = new AbortController();
      const preResp = await fetch(`${sseUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: sseConvId,
          repoRoot: realSseRepo,
          compareRoundId: round1.roundId,
          compareRoundPoint: 'pre',
        }),
        signal: preCtrl.signal,
      });
      assert.equal(preResp.status, 200);
      assert.match(preResp.headers.get('content-type') || '', /text\/event-stream/);
      const preReader = readSseEvents(preResp);
      const preEvt = await preReader.next();
      assert.equal(preEvt.event, 'snapshot');
      assert.equal(preEvt.data.baseRefInfo.baseSha, sseShas.baseSha);
      preCtrl.abort();
      await preReader.close();

      // Open live review stream
      const reviewCtrl = new AbortController();
      const reviewResp = await fetch(`${sseUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: sseConvId, repoRoot: realSseRepo }),
        signal: reviewCtrl.signal,
      });
      assert.equal(reviewResp.status, 200);
      const reviewReader = readSseEvents(reviewResp);
      const initialSnap = await reviewReader.next();
      assert.equal(initialSnap.event, 'snapshot');
      assert.equal(initialSnap.data.activeRepo.repoRoot, realSseRepo);

      // Reconnecting with matching lastEtag returns event: unchanged
      const launcherCtrl = new AbortController();
      const launcherResp1 = await fetch(`${sseUrl}/api/launcher/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: sseConvId, repoRoot: realSseRepo }),
        signal: launcherCtrl.signal,
      });
      const launcherReader1 = readSseEvents(launcherResp1);
      const sumEvt1 = await launcherReader1.next();
      assert.equal(sumEvt1.event, 'summary');
      const launcherEtag = sumEvt1.data.etag;

      const unchangedCtrl = new AbortController();
      const unchangedResp = await fetch(`${sseUrl}/api/launcher/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: sseConvId,
          repoRoot: realSseRepo,
          lastEtag: launcherEtag,
        }),
        signal: unchangedCtrl.signal,
      });
      const unchangedReader = readSseEvents(unchangedResp);
      const unchEvt = await unchangedReader.next();
      assert.equal(unchEvt.event, 'unchanged');
      assert.equal(unchEvt.data.etag, launcherEtag);
      unchangedCtrl.abort();
      await unchangedReader.close();

      // Live comment mutation pushes snapshot without invalidating gitLayerCache
      invalidationEvents.length = 0;
      const commentAdd = await postJson(
        sseUrl,
        '/api/review/comments/add',
        {
          repoRoot: realSseRepo,
          branch: 'feat/review',
          filePath: 'plan-file.txt',
          side: 'additions',
          lineNumber: 1,
          body: 'Live SSE comment',
        },
        UI_TOKEN,
      );
      assert.equal(commentAdd.status, 200);
      const commentEvt = await reviewReader.next();
      assert.equal(commentEvt.event, 'snapshot');
      assert.equal(commentEvt.data.comments.length, 1);
      assert.equal(
        invalidationEvents.length,
        0,
        'state mutation must NOT invalidate gitLayerCache',
      );

      // Live tracked FS edit invalidates gitLayerCache and pushes updated snapshot
      fs.writeFileSync(path.join(realSseRepo, 'sse-live.txt'), 'live change\n', 'utf8');
      const fsEvt = await reviewReader.next();
      assert.equal(fsEvt.event, 'snapshot');
      assert.ok(fsEvt.data.files.some((f) => f.path === 'sse-live.txt'));
      assert.ok(invalidationEvents.length >= 1, 'FS git edit must invalidate gitLayerCache');

      // Clean shutdown via server.close() terminates open streams without hanging
      await new Promise((resolve) => sseServer.close(() => resolve()));
      await reviewReader.close();
      await launcherReader1.close();
      reviewCtrl.abort();
      launcherCtrl.abort();
    } finally {
      hub.close();
      if (sseServer.listening) {
        await new Promise((resolve) => sseServer.close(() => resolve()));
      }
    }
  });

  test('20. attachRouterHttpHandler delegates authorized /_sidecar/* to fallback, rejects unauthorized, serves SSE & pre-gzipped static', async () => {
    assert.equal(typeof mainModule.attachRouterHttpHandler, 'function');

    const hostDist = makeTempDir('agy-router-hostdist-');
    tmpRoots.push(hostDist);
    const jsBody = `export const host = "${'z'.repeat(1500)}";\n`;
    fs.mkdirSync(path.join(hostDist, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(hostDist, 'index.html'),
      '<!doctype html><html><body>host</body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(hostDist, 'assets', 'host.js'), jsBody, 'utf8');

    const hub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      distDir: hostDist,
      changeHub: hub,
    });

    let fallbackCalls = 0;
    const mockServer = http.createServer((req, res) => {
      fallbackCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    const [sdkHandler] = mockServer.listeners('request');
    mockServer.removeAllListeners('request');
    mainModule.attachRouterHttpHandler(mockServer, {
      router,
      uiToken: UI_TOKEN,
      fallbackHandler: sdkHandler,
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const hostPort = mockServer.address().port;
    const hostUrl = `http://127.0.0.1:${hostPort}`;
    try {
      // Unauthorized POST /_sidecar/ping -> 401 before reaching fallback
      const unauthSidecar = await postJson(hostUrl, '/_sidecar/ping', { hello: 1 });
      assert.equal(unauthSidecar.status, 401);
      assert.equal(fallbackCalls, 0);

      // Authorized POST /_sidecar/ping -> falls through to fallback handler
      const authSidecar = await postJson(hostUrl, '/_sidecar/ping', { hello: 1 }, UI_TOKEN);
      assert.equal(authSidecar.status, 200);
      assert.equal(authSidecar.json.ok, true);
      assert.equal(fallbackCalls, 1);

      // SSE stream works through attachRouterHttpHandler
      const ctrl = new AbortController();
      const sseResp = await fetch(`${hostUrl}/api/launcher/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: CONV_ID }),
        signal: ctrl.signal,
      });
      assert.equal(sseResp.status, 200);
      assert.match(sseResp.headers.get('content-type') || '', /text\/event-stream/);
      const reader = readSseEvents(sseResp);
      const evt = await reader.next();
      assert.equal(evt.event, 'summary');
      ctrl.abort();
      await reader.close();

      // Pre-gzipped static asset served
      const gzResp = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: hostPort,
            path: '/review/assets/host.js',
            method: 'GET',
            headers: { 'Accept-Encoding': 'gzip' },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(gzResp.status, 200);
      assert.equal(gzResp.headers['content-encoding'], 'gzip');
      assert.equal(zlib.gunzipSync(gzResp.body).toString('utf8'), jsBody);
    } finally {
      hub.close();
      await new Promise((resolve) => mockServer.close(() => resolve()));
    }
  });

  test('21. coalesceInFlight isolates caller aborts and threads shared signal into collectLiveWorktrees', {
    timeout: 10_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-coalesce-repo-');
    const tmpData = makeTempDir('agy-router-coalesce-data-');
    const tmpAppData = makeTempDir('agy-router-coalesce-appdata-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const tmpShas = initFixtureRepo(realTmpRepo);
    const cConvId = '11111111-aaaa-bbbb-cccc-222222222222';

    const createDeferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const resolveCalls = [];
    let currentGate = null;
    let detectWaiters = [];
    let detectDone = 0;
    const waitForDetects = (target) =>
      detectDone >= target
        ? Promise.resolve()
        : new Promise((resolve) => detectWaiters.push({ target, resolve }));

    let resolveWaiter = null;
    const waitForNextResolveCall = () =>
      new Promise((resolve) => {
        resolveWaiter = resolve;
      });

    const mockGit = {
      ...git,
      async detectGitRoots(roots) {
        const res = await git.detectGitRoots(roots);
        detectDone += 1;
        detectWaiters = detectWaiters.filter((w) => {
          if (detectDone >= w.target) {
            w.resolve();
            return false;
          }
          return true;
        });
        return res;
      },
      async resolveBaseRef(repoRoot, opts) {
        const call = { signal: opts?.signal, repoRoot };
        resolveCalls.push(call);
        if (resolveWaiter) {
          const r = resolveWaiter;
          resolveWaiter = null;
          r();
        }
        if (currentGate) {
          await currentGate.promise;
        }
        return git.resolveBaseRef(repoRoot, opts);
      },
    };

    const router = createReviewRouter({
      env,
      git: mockGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });

    await router.postRoutes.get('/api/context')({
      conversationId: cConvId,
      workspaceUris: [`file://${realTmpRepo}`],
    });

    const snapHandler = router.postRoutes.get('/api/review/snapshot');

    // Part A: Caller A aborts mid-flight; Caller B still resolves 200.
    currentGate = createDeferred();
    detectDone = 0;
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pAResolve = waitForNextResolveCall();
    const pA = snapHandler(
      { conversationId: cConvId, repoRoot: realTmpRepo },
      { signal: ctrlA.signal },
    );
    const pB = snapHandler(
      { conversationId: cConvId, repoRoot: realTmpRepo },
      { signal: ctrlB.signal },
    );

    // Deterministically wait until both callers have passed detectGitRoots and coalesced.
    await Promise.all([pAResolve, waitForDetects(2)]);
    await new Promise((r) => setImmediate(r));
    assert.equal(resolveCalls.length, 1, 'concurrent callers must coalesce onto 1 resolveBaseRef');

    ctrlA.abort();
    const resA = await pA;
    assert.notEqual(resA.status, 200, 'aborted Caller A should fail with AbortError');
    assert.equal(
      resolveCalls[0].signal?.aborted,
      false,
      'sharedSignal must NOT abort while Caller B is still active',
    );

    currentGate.resolve();
    const resB = await pB;
    assert.equal(resB.status, 200, 'Caller B must still resolve 200');
    const bodyB = JSON.parse(resB.body);
    assert.equal(bodyB.activeRepo.repoRoot, realTmpRepo);
    assert.equal(bodyB.baseRefInfo.baseSha, tmpShas.baseSha);

    // Part B: When ALL callers abort, sharedController aborts and key is evicted so next caller gets fresh run.
    currentGate = createDeferred();
    detectDone = 0;
    const ctrlC = new AbortController();
    const ctrlD = new AbortController();
    const pCResolve = waitForNextResolveCall();
    const pC = snapHandler(
      { conversationId: cConvId, repoRoot: realTmpRepo },
      { signal: ctrlC.signal },
    );
    const pD = snapHandler(
      { conversationId: cConvId, repoRoot: realTmpRepo },
      { signal: ctrlD.signal },
    );
    await Promise.all([pCResolve, waitForDetects(2)]);
    await new Promise((r) => setImmediate(r));
    assert.equal(resolveCalls.length, 2);

    const sharedSignalCD = resolveCalls[1].signal;
    ctrlC.abort();
    ctrlD.abort();
    await Promise.all([pC, pD]);
    assert.equal(sharedSignalCD?.aborted, true, 'sharedSignal must abort when all callers abort');

    // Immediately launch Caller E with no abort: must start fresh run with non-aborted signal.
    currentGate = null;
    const resE = await snapHandler(
      { conversationId: cConvId, repoRoot: realTmpRepo },
      { signal: new AbortController().signal },
    );
    assert.equal(resolveCalls.length, 3, 'Caller E must NOT attach to aborted entry');
    assert.equal(resolveCalls[2].signal?.aborted, false);
    assert.equal(resE.status, 200);
    router.close();
  });

  test('22. server.close() during SSE initial hydration returns 503 promptly without hijacking 404/403', {
    timeout: 10_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-sse-shutdown-repo-');
    const tmpData = makeTempDir('agy-router-sse-shutdown-data-');
    const tmpAppData = makeTempDir('agy-router-sse-shutdown-appdata-');
    const tmpOut = makeTempDir('agy-router-sse-shutdown-out-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData, tmpOut);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);
    const sConvId = '22222222-aaaa-bbbb-cccc-333333333333';

    let hydrationStarted;
    const hydrationStartedPromise = new Promise((res) => {
      hydrationStarted = res;
    });

    const slowGit = {
      ...git,
      async resolveBaseRef(_repoRoot, opts) {
        hydrationStarted();
        await new Promise((_resolve, reject) => {
          const t = setTimeout(reject, 5000, new Error('timed out waiting for abort'));
          t.unref?.();
          opts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              const err = new Error('aborted');
              err.name = 'AbortError';
              err.code = 'ABORT_ERR';
              reject(err);
            },
            { once: true },
          );
        });
      },
    };

    const hub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router = createReviewRouter({
      env,
      git: slowGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: sConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const streamReqPromise = fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: sConvId, repoRoot: realTmpRepo }),
      });

      await hydrationStartedPromise;
      const closeStart = Date.now();
      await new Promise((resolve) => srv.close(() => resolve()));
      const closeElapsed = Date.now() - closeStart;
      assert.ok(closeElapsed < 2000, `server.close() took too long: ${closeElapsed}ms`);

      const resp = await streamReqPromise;
      assert.equal(resp.status, 503);
      const body = await resp.json();
      assert.match(body.error || '', /shutting down/i);
    } finally {
      hub.close();
      if (srv.listening) {
        await new Promise((resolve) => srv.close(() => resolve()));
      }
    }

    // Verify normal pre-stream 404 and 403 are NOT hijacked by 503
    const hub2 = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router2 = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub2,
    });
    const srv2 = await createStandaloneServer({ router: router2, uiToken: UI_TOKEN, port: 0 });
    const srv2Url = `http://127.0.0.1:${srv2.address().port}`;
    try {
      await postJson(
        srv2Url,
        '/api/context',
        { conversationId: sConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );
      const r404 = await postJson(
        srv2Url,
        '/api/review/stream',
        { conversationId: sConvId, repoRoot: realTmpRepo, compareRoundId: 'round-999' },
        UI_TOKEN,
      );
      assert.equal(r404.status, 404);
      const r403 = await postJson(
        srv2Url,
        '/api/review/stream',
        { conversationId: sConvId, repoRoot: tmpOut },
        UI_TOKEN,
      );
      assert.equal(r403.status, 403);
    } finally {
      hub2.close();
      await new Promise((resolve) => srv2.close(() => resolve()));
    }
  });

  test('23. POST /api/review/file-diffs rejects duplicate keys (400) and isolates vanished share worktree (404)', {
    timeout: 10_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-batch-iso-repo-');
    const tmpData = makeTempDir('agy-router-batch-iso-data-');
    const tmpAppData = makeTempDir('agy-router-batch-iso-appdata-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const bShas = initFixtureRepo(realTmpRepo);
    const bConvId = '33333333-aaaa-bbbb-cccc-444444444444';

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: bConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      // Duplicate key rejected with 400
      const dupRes = await postJson(
        srvUrl,
        '/api/review/file-diffs',
        {
          conversationId: bConvId,
          repoRoot: realTmpRepo,
          baseSha: bShas.baseSha,
          files: [
            { key: 'same-key', filePath: 'plan-file.txt' },
            { key: 'same-key', filePath: 'oneoff.txt' },
          ],
        },
        UI_TOKEN,
      );
      assert.equal(dupRes.status, 400);

      // Mixed batch: 1 valid tracked file + 1 vanished share worktree (404)
      const vanishedWt = path.join(os.tmpdir(), 'definitely-vanished-wt-agy-99999');
      const mixedRes = await postJson(
        srvUrl,
        '/api/review/file-diffs',
        {
          conversationId: bConvId,
          repoRoot: realTmpRepo,
          baseSha: bShas.baseSha,
          files: [
            { key: 'valid', filePath: 'plan-file.txt' },
            { key: 'vanished', filePath: 'wt-file.txt', worktreePath: vanishedWt },
          ],
        },
        UI_TOKEN,
      );
      assert.equal(mixedRes.status, 200);
      assert.match(mixedRes.json.diffs.valid.patch, /\+from plan/);
      assert.deepEqual(mixedRes.json.diffs.vanished, {
        path: 'wt-file.txt',
        worktreePath: null,
        patch: '',
        isBinary: false,
        truncated: false,
      });

      // Path traversal still fails fast with 403
      const travRes = await postJson(
        srvUrl,
        '/api/review/file-diffs',
        {
          conversationId: bConvId,
          repoRoot: realTmpRepo,
          baseSha: bShas.baseSha,
          files: [
            { key: 'valid', filePath: 'plan-file.txt' },
            { key: 'bad', filePath: '../../etc/passwd' },
          ],
        },
        UI_TOKEN,
      );
      assert.equal(travRes.status, 403);
    } finally {
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  });

  test('24. pre-stream SSE INVALID_REF / EINVAL maps to HTTP 400', {
    timeout: 10_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-sse-400-repo-');
    const tmpData = makeTempDir('agy-router-sse-400-data-');
    const tmpAppData = makeTempDir('agy-router-sse-400-appdata-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);
    const rConvId = '44444444-aaaa-bbbb-cccc-555555555555';

    let nextCode = 'INVALID_REF';
    const badRefGit = {
      ...git,
      async resolveBaseRef() {
        const err = new Error(`bad ref (${nextCode})`);
        err.code = nextCode;
        throw err;
      },
    };

    const hub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router = createReviewRouter({
      env,
      git: badRefGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: rConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      nextCode = 'INVALID_REF';
      const r1 = await postJson(
        srvUrl,
        '/api/review/stream',
        { conversationId: rConvId, repoRoot: realTmpRepo },
        UI_TOKEN,
      );
      assert.equal(r1.status, 400);
      assert.match(r1.headers.get('content-type') || '', /application\/json/);

      nextCode = 'EINVAL';
      const r2 = await postJson(
        srvUrl,
        '/api/review/stream',
        { conversationId: rConvId, repoRoot: realTmpRepo },
        UI_TOKEN,
      );
      assert.equal(r2.status, 400);
      assert.match(r2.headers.get('content-type') || '', /application\/json/);
    } finally {
      hub.close();
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  });

  test('25. useGitCache separation in coalescing keys and deterministic launcher ETag across review snapshots', {
    timeout: 10_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-cache-sep-repo-');
    const tmpData = makeTempDir('agy-router-cache-sep-data-');
    const tmpAppData = makeTempDir('agy-router-cache-sep-appdata-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);
    const eConvId = '55555555-aaaa-bbbb-cccc-666666666666';

    // Part A: Launcher ETag must remain identical before and after a full review snapshot runs.
    const hub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: eConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      // Keep a review stream open so diffSummaryCache is active and populated with full hash mode (includeNumstat=true, skipContentHash=false).
      const revCtrl = new AbortController();
      const revResp = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: eConvId, repoRoot: realTmpRepo }),
        signal: revCtrl.signal,
      });
      const revReader = readSseEvents(revResp);
      await revReader.next();

      // Open launcher stream (lean mode: includeNumstat=false, skipContentHash=true) while full entry is already in diffSummaryCache.
      const lCtrl1 = new AbortController();
      const lResp1 = await fetch(`${srvUrl}/api/launcher/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: eConvId, repoRoot: realTmpRepo }),
        signal: lCtrl1.signal,
      });
      const lReader1 = readSseEvents(lResp1);
      const lEvt1 = await lReader1.next();
      assert.equal(lEvt1.event, 'summary');

      // Compare against a fresh uncached direct POST /api/launcher/summary (always lean mode).
      const directSum = await postJson(
        srvUrl,
        '/api/launcher/summary',
        { conversationId: eConvId, repoRoot: realTmpRepo },
        UI_TOKEN,
      );
      assert.equal(directSum.status, 200);
      assert.equal(
        lEvt1.data.etag,
        directSum.json.etag,
        'cached launcher SSE ETag must match lean direct launcher summary ETag even after full review snapshot',
      );

      lCtrl1.abort();
      revCtrl.abort();
      await lReader1.close();
      await revReader.close();
    } finally {
      hub.close();
      await new Promise((resolve) => srv.close(() => resolve()));
    }

    // Part B: Direct POST (useGitCache: false) must NOT coalesce onto cached SSE work (useGitCache: true).
    let callCount = 0;
    let firstEnteredResolve;
    const firstEntered = new Promise((res) => {
      firstEnteredResolve = res;
    });
    let firstGateResolve;
    const firstGate = new Promise((res) => {
      firstGateResolve = res;
    });
    const countGit = {
      ...git,
      async resolveBaseRef(repoRoot, opts) {
        callCount += 1;
        if (callCount === 1) {
          firstEnteredResolve();
          await firstGate;
        }
        return git.resolveBaseRef(repoRoot, opts);
      },
    };
    const hub2 = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router2 = createReviewRouter({
      env,
      git: countGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub2,
    });
    const srv2 = await createStandaloneServer({ router: router2, uiToken: UI_TOKEN, port: 0 });
    const srv2Url = `http://127.0.0.1:${srv2.address().port}`;
    try {
      await postJson(
        srv2Url,
        '/api/context',
        { conversationId: eConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );
      const sseCtrl = new AbortController();
      const ssePromise = fetch(`${srv2Url}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: eConvId, repoRoot: realTmpRepo }),
        signal: sseCtrl.signal,
      });
      await firstEntered;
      assert.equal(callCount, 1);

      const postRes = await postJson(
        srv2Url,
        '/api/review/snapshot',
        { conversationId: eConvId, repoRoot: realTmpRepo },
        UI_TOKEN,
      );
      assert.equal(postRes.status, 200);
      assert.equal(
        callCount,
        2,
        'direct POST (useGitCache: false) must not coalesce onto cached SSE work',
      );

      firstGateResolve();
      const sseResp = await ssePromise;
      const sseReader = readSseEvents(sseResp);
      await sseReader.next();
      sseCtrl.abort();
      await sseReader.close();
    } finally {
      hub2.close();
      await new Promise((resolve) => srv2.close(() => resolve()));
    }
  });

  test('26. early disconnect before POST body end and broken SSE socket invoke cleanup with zero leaked subscribers', {
    timeout: 10_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-leak-repo-');
    const tmpData = makeTempDir('agy-router-leak-data-');
    const tmpAppData = makeTempDir('agy-router-leak-appdata-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);
    const lConvId = '66666666-aaaa-bbbb-cccc-777777777777';

    // Part A: Broken SSE socket during keepalive invokes cleanup() leaving zero ChangeHub subscribers.
    const hub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub,
      sseKeepaliveMs: 25,
    });

    await router.postRoutes.get('/api/context')({
      conversationId: lConvId,
      workspaceUris: [`file://${realTmpRepo}`],
    });

    const { EventEmitter } = await import('node:events');
    const fakeRes = new EventEmitter();
    fakeRes.writableEnded = false;
    fakeRes.destroyed = false;
    fakeRes.headersSent = false;
    fakeRes.writeHead = () => {
      fakeRes.headersSent = true;
    };
    fakeRes.flushHeaders = () => {};
    let writeCount = 0;
    fakeRes.write = () => {
      writeCount += 1;
      if (writeCount >= 2) {
        throw new Error('EPIPE broken pipe');
      }
      return true;
    };
    fakeRes.end = () => {
      fakeRes.writableEnded = true;
    };

    const streamCtrl = new AbortController();
    await router.streamRoutes.get('/api/launcher/stream')(
      { conversationId: lConvId, repoRoot: realTmpRepo },
      {
        req: {},
        res: fakeRes,
        signal: streamCtrl.signal,
        startStream: () => {
          fakeRes.headersSent = true;
        },
      },
    );
    assert.equal(hub.getStats().subscribers, 1);

    // Wait for keepalive interval to hit the throwing fakeRes.write()
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      hub.getStats().subscribers,
      0,
      'throwing keepalive write must invoke cleanup() and unsubscribe',
    );

    // Part B: attachRouterHttpHandler wires abort listener before readJsonRequestBody.
    let handlerSawAborted = null;
    const mockRouter = {
      staticRoutes: new Map(),
      postRoutes: new Map([
        [
          '/api/check-abort',
          async (_data, { signal }) => {
            handlerSawAborted = signal.aborted;
            return { status: 200, contentType: 'application/json', body: '{}' };
          },
        ],
      ]),
    };
    const mockServer = http.createServer();
    mainModule.attachRouterHttpHandler(mockServer, { router: mockRouter, uiToken: UI_TOKEN });

    const reqEmitter = new EventEmitter();
    reqEmitter.url = '/api/check-abort';
    reqEmitter.method = 'POST';
    reqEmitter.headers = { 'x-sidecar-token': UI_TOKEN, 'content-type': 'application/json' };
    reqEmitter.destroy = () => {};

    const resEmitter = new EventEmitter();
    resEmitter.writableEnded = false;
    resEmitter.destroyed = false;
    resEmitter.closed = false;
    resEmitter.headersSent = false;
    resEmitter.writeHead = () => {
      resEmitter.headersSent = true;
    };
    resEmitter.end = () => {
      resEmitter.writableEnded = true;
    };

    mockServer.emit('request', reqEmitter, resEmitter);
    // Simulate client disconnect BEFORE body 'end' event arrives.
    resEmitter.closed = true;
    resEmitter.destroyed = true;
    resEmitter.emit('close');
    reqEmitter.emit('data', Buffer.from('{}'));
    reqEmitter.emit('end');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      handlerSawAborted,
      true,
      'abort controller must reflect disconnect that happened before body end',
    );

    router.close();
    hub.close();
  });

  test('27. state-only SSE mutations reuse cached git/swarm state with 0 git calls and exact ETag parity', {
    timeout: 15_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-state-sse-repo-');
    const tmpWt = makeTempDir('agy-router-state-sse-wt-');
    const tmpData = makeTempDir('agy-router-state-sse-data-');
    const tmpAppData = makeTempDir('agy-router-state-sse-appdata-');
    tmpRoots.push(tmpRepo, tmpWt, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const { baseSha, planSha } = initFixtureRepo(realTmpRepo);

    const wtPath = path.join(tmpWt, 'worker-1');
    runGitSync(realTmpRepo, ['worktree', 'add', '-b', 'wt/state-sse-worker', wtPath, 'HEAD']);
    const realWtPath = fs.realpathSync(wtPath);
    fs.writeFileSync(path.join(realWtPath, 'worker-note.txt'), 'worker edit\n', 'utf8');

    const sConvId = '77777777-aaaa-bbbb-cccc-888888888888';
    const swarmDir = path.join(tmpAppData, 'brain', sConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: 'state-sse-swarm',
        created_at: '2026-01-01T00:00:00Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'State SSE Swarm',
        members: {
          'worker-1': {
            role: 'worker',
            phase: 'WORKING',
            workspace_mode: 'share',
            workspace: realWtPath,
          },
        },
        threads: [{ id: 'wave-1', tasks: ['worker-1'] }],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, type: 'status', worker: 'worker-1', text: 'working' })}\n`,
      'utf8',
    );

    const gitCounts = {
      detectGitRoots: 0,
      getWorktreeChanges: 0,
      resolveBaseRef: 0,
      getBranchDiffSummary: 0,
      listCommits: 0,
    };
    const countedGit = {
      ...git,
      async detectGitRoots(...args) {
        gitCounts.detectGitRoots += 1;
        return git.detectGitRoots(...args);
      },
      async getWorktreeChanges(...args) {
        gitCounts.getWorktreeChanges += 1;
        return git.getWorktreeChanges(...args);
      },
      async resolveBaseRef(...args) {
        gitCounts.resolveBaseRef += 1;
        return git.resolveBaseRef(...args);
      },
      async getBranchDiffSummary(...args) {
        gitCounts.getBranchDiffSummary += 1;
        return git.getBranchDiffSummary(...args);
      },
      async listCommits(...args) {
        gitCounts.listCommits += 1;
        return git.listCommits(...args);
      },
    };
    const resetCounts = () => {
      gitCounts.detectGitRoots = 0;
      gitCounts.getWorktreeChanges = 0;
      gitCounts.resolveBaseRef = 0;
      gitCounts.getBranchDiffSummary = 0;
      gitCounts.listCommits = 0;
    };

    const hub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git: countedGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: sConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const revCtrl = new AbortController();
      const revResp = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: sConvId, repoRoot: realTmpRepo }),
        signal: revCtrl.signal,
      });
      const revReader = readSseEvents(revResp);
      const revInit = await revReader.next();
      assert.equal(revInit.event, 'snapshot');
      assert.equal(revInit.data.worktrees.length, 1);

      const sumCtrl = new AbortController();
      const sumResp = await fetch(`${srvUrl}/api/launcher/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: sConvId, repoRoot: realTmpRepo }),
        signal: sumCtrl.signal,
      });
      const sumReader = readSseEvents(sumResp);
      const sumInit = await sumReader.next();
      assert.equal(sumInit.event, 'summary');
      assert.equal(hub.hasActiveWatch(realTmpRepo), true);

      // Reset counters after initial hydration.
      resetCounts();

      // 1) POST /api/review/viewed
      const viewedRes = await postJson(
        srvUrl,
        '/api/review/viewed',
        {
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          filePath: 'plan-file.txt',
          shaOrHash: revInit.data.files[0]?.contentHash ?? 'hash',
          viewed: true,
        },
        UI_TOKEN,
      );
      assert.equal(viewedRes.status, 200);
      const revViewed = await revReader.next();
      assert.equal(revViewed.event, 'snapshot');
      assert.ok(revViewed.data.viewed['plan-file.txt']);
      const sumViewed = await sumReader.next();
      assert.equal(sumViewed.event, 'summary');
      assert.equal(
        gitCounts.detectGitRoots,
        0,
        'viewed SSE update must not call git.detectGitRoots',
      );
      assert.equal(
        gitCounts.getWorktreeChanges,
        0,
        'viewed SSE update must not call git.getWorktreeChanges',
      );
      assert.equal(gitCounts.resolveBaseRef, 0);
      assert.equal(gitCounts.getBranchDiffSummary, 0);
      assert.equal(gitCounts.listCommits, 0);

      // 2) POST /api/review/comments/add
      const addRes = await postJson(
        srvUrl,
        '/api/review/comments/add',
        {
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          filePath: 'plan-file.txt',
          side: 'additions',
          lineNumber: 1,
          body: 'First state-only comment',
        },
        UI_TOKEN,
      );
      assert.equal(addRes.status, 200);
      const commentId = addRes.json.comment.id;
      const revAdded = await revReader.next();
      assert.equal(revAdded.event, 'snapshot');
      assert.equal(revAdded.data.comments.length, 1);
      const sumAdded = await sumReader.next();
      assert.equal(sumAdded.event, 'summary');
      assert.equal(sumAdded.data.unresolvedCommentCount, 1);

      // 3) POST /api/review/comments/update
      const updRes = await postJson(
        srvUrl,
        '/api/review/comments/update',
        {
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          id: commentId,
          body: 'Updated state-only comment',
          resolved: true,
        },
        UI_TOKEN,
      );
      assert.equal(updRes.status, 200);
      const revUpdated = await revReader.next();
      assert.equal(revUpdated.event, 'snapshot');
      assert.equal(revUpdated.data.comments[0].body, 'Updated state-only comment');
      assert.equal(revUpdated.data.comments[0].resolved, true);
      const sumUpdated = await sumReader.next();
      assert.equal(sumUpdated.event, 'summary');
      assert.equal(sumUpdated.data.unresolvedCommentCount, 0);

      // 4) POST /api/review/comments/delete
      const delRes = await postJson(
        srvUrl,
        '/api/review/comments/delete',
        {
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          id: commentId,
        },
        UI_TOKEN,
      );
      assert.equal(delRes.status, 200);
      const revDeleted = await revReader.next();
      assert.equal(revDeleted.event, 'snapshot');
      assert.equal(revDeleted.data.comments.length, 0);
      const sumDeleted = await sumReader.next();
      assert.equal(sumDeleted.event, 'summary');
      assert.equal(sumDeleted.data.unresolvedCommentCount, 0);

      assert.equal(
        gitCounts.detectGitRoots,
        0,
        'all state-only SSE mutations must make 0 detectGitRoots calls',
      );
      assert.equal(
        gitCounts.getWorktreeChanges,
        0,
        'all state-only SSE mutations must make 0 getWorktreeChanges calls',
      );
      assert.equal(gitCounts.resolveBaseRef, 0);
      assert.equal(gitCounts.getBranchDiffSummary, 0);
      assert.equal(gitCounts.listCommits, 0);

      // Verify identical ETag against fresh direct full snapshots.
      const directSnap = await postJson(
        srvUrl,
        '/api/review/snapshot',
        { conversationId: sConvId, repoRoot: realTmpRepo },
        UI_TOKEN,
      );
      assert.equal(directSnap.status, 200);
      assert.equal(
        revDeleted.data.etag,
        directSnap.json.etag,
        'state-only review SSE ETag must match direct full snapshot ETag',
      );
      const directSum = await postJson(
        srvUrl,
        '/api/launcher/summary',
        { conversationId: sConvId, repoRoot: realTmpRepo },
        UI_TOKEN,
      );
      assert.equal(directSum.status, 200);
      assert.equal(
        sumDeleted.data.etag,
        directSum.json.etag,
        'state-only launcher SSE ETag must match direct full summary ETag',
      );

      // 5) POST /api/review/base-ref MUST trigger full git recompute and update baseRefInfo/commits/files.
      resetCounts();
      const baseRefRes = await postJson(
        srvUrl,
        '/api/review/base-ref',
        {
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          baseRef: planSha,
        },
        UI_TOKEN,
      );
      assert.equal(baseRefRes.status, 200);
      const revBaseRef = await revReader.next();
      assert.equal(revBaseRef.event, 'snapshot');
      assert.equal(revBaseRef.data.baseRefInfo.baseSha, planSha);
      assert.equal(revBaseRef.data.commits.length, 1);
      const sumBaseRef = await sumReader.next();
      assert.equal(sumBaseRef.event, 'summary');
      assert.ok(gitCounts.detectGitRoots >= 1, 'base-ref mutation must trigger full git recompute');
      assert.ok(gitCounts.getWorktreeChanges >= 1, 'base-ref mutation must recompute worktrees');

      // Reset baseRef back to baseSha and verify tracked file edit triggers full git recompute.
      await postJson(
        srvUrl,
        '/api/review/base-ref',
        { repoRoot: realTmpRepo, branch: 'feat/review', baseRef: baseSha },
        UI_TOKEN,
      );
      await revReader.next();
      await sumReader.next();
      resetCounts();

      fs.writeFileSync(path.join(realTmpRepo, 'README.md'), 'modified line\n', 'utf8');
      const revGitEdit = await revReader.next();
      assert.equal(revGitEdit.event, 'snapshot');
      assert.ok(revGitEdit.data.files.some((f) => f.path === 'README.md'));
      assert.ok(
        gitCounts.detectGitRoots >= 1,
        'tracked file modification must trigger full git recompute',
      );

      revCtrl.abort();
      sumCtrl.abort();
      await revReader.close();
      await sumReader.close();
    } finally {
      hub.close();
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  });

  test('28. SSE state-only fast path falls back on degraded, unwatched, aborted git scope, and compared round SHA change', {
    timeout: 15_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-state-fb-repo-');
    const tmpData = makeTempDir('agy-router-state-fb-data-');
    const tmpAppData = makeTempDir('agy-router-state-fb-appdata-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const { planSha, oneOffSha } = initFixtureRepo(realTmpRepo);
    const fbConvId = '88888888-aaaa-bbbb-cccc-999999999999';

    // Part A: degraded: true, hasActiveWatch: false, and aborted in-flight 'git' scope followed by 'state' scope.
    let activeWatch = true;
    let subscriberCallback = null;
    let fakeRev = 1;
    const fakeHub = {
      subscribe(_targets, onEvent) {
        subscriberCallback = onEvent;
        return {
          updateTargets() {},
          unsubscribe() {
            subscriberCallback = null;
          },
        };
      },
      onRepoInvalidated() {
        return () => {};
      },
      hasActiveWatch() {
        return activeWatch;
      },
      notifyMutation() {},
      getRevision() {
        return fakeRev;
      },
      close() {},
    };

    let detectCalls = 0;
    let blockNextDetect = false;
    let detectEnteredResolve = null;
    let detectGateResolve = null;
    const controlledGit = {
      ...git,
      async detectGitRoots(...args) {
        detectCalls += 1;
        if (blockNextDetect) {
          blockNextDetect = false;
          detectEnteredResolve?.();
          await new Promise((resolve) => {
            detectGateResolve = resolve;
          });
        }
        return git.detectGitRoots(...args);
      },
    };

    const stateStore = createStateStore(tmpData);
    const router = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git: controlledGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: stateStore,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: fakeHub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: fbConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const ctrl = new AbortController();
      const resp = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: fbConvId, repoRoot: realTmpRepo }),
        signal: ctrl.signal,
      });
      const reader = readSseEvents(resp);
      await reader.next();
      assert.ok(subscriberCallback, 'expected subscriber callback');

      // 1) degraded: true with scope ['state'] must run full recompute.
      detectCalls = 0;
      await stateStore.setFileViewed(realTmpRepo, 'feat/review', 'plan-file.txt', {
        shaOrHash: 'h1',
        viewed: true,
      });
      fakeRev += 1;
      subscriberCallback({ rev: fakeRev, scopes: ['state'], degraded: true });
      const evtDegraded = await reader.next();
      assert.equal(evtDegraded.event, 'snapshot');
      assert.equal(detectCalls, 1, 'degraded: true must bypass state-only cache');

      // 2) hasActiveWatch: false with scope ['state'] must run full recompute.
      detectCalls = 0;
      activeWatch = false;
      await stateStore.setFileViewed(realTmpRepo, 'feat/review', 'plan-file.txt', {
        shaOrHash: 'h1',
        viewed: false,
      });
      fakeRev += 1;
      subscriberCallback({ rev: fakeRev, scopes: ['state'], degraded: false });
      const evtUnwatched = await reader.next();
      assert.equal(evtUnwatched.event, 'snapshot');
      assert.equal(detectCalls, 1, 'hasActiveWatch: false must bypass state-only cache');
      activeWatch = true;

      // 3) Aborted in-flight 'git' recompute followed by 'state' event must preserve 'git' scope.
      detectCalls = 0;
      blockNextDetect = true;
      const detectEntered = new Promise((resolve) => {
        detectEnteredResolve = resolve;
      });
      fakeRev += 1;
      subscriberCallback({ rev: fakeRev, scopes: ['git'], degraded: false });
      await detectEntered;
      assert.equal(detectCalls, 1);

      // Now trigger a state-only event while the 'git' recompute is still in flight.
      await stateStore.setFileViewed(realTmpRepo, 'feat/review', 'oneoff.txt', {
        shaOrHash: 'h2',
        viewed: true,
      });
      fakeRev += 1;
      subscriberCallback({ rev: fakeRev, scopes: ['state'], degraded: false });
      detectGateResolve?.();

      const evtAfterAbort = await reader.next();
      assert.equal(evtAfterAbort.event, 'snapshot');
      assert.equal(
        detectCalls,
        2,
        'aborted git recompute followed by state event must still run full git recompute',
      );

      ctrl.abort();
      await reader.close();
    } finally {
      await new Promise((resolve) => srv.close(() => resolve()));
      router.close();
    }

    // Part B: Compared round postReviewSha change falls back to full recompute even on state-only scope.
    const hub2 = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    let detectCalls2 = 0;
    const countedGit2 = {
      ...git,
      async detectGitRoots(...args) {
        detectCalls2 += 1;
        return git.detectGitRoots(...args);
      },
    };
    const stateStore2 = createStateStore(tmpData);
    const { round } = await stateStore2.createReviewRound(realTmpRepo, 'feat/review', {
      conversationId: fbConvId,
      mode: 'quick-fix',
      preReviewSha: planSha,
      registerOpen: true,
    });

    const router2 = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git: countedGit2,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: stateStore2,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub2,
    });
    const srv2 = await createStandaloneServer({ router: router2, uiToken: UI_TOKEN, port: 0 });
    const srv2Url = `http://127.0.0.1:${srv2.address().port}`;
    try {
      await postJson(
        srv2Url,
        '/api/context',
        { conversationId: fbConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );
      const ctrl2 = new AbortController();
      const resp2 = await fetch(`${srv2Url}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: fbConvId,
          repoRoot: realTmpRepo,
          compareRoundId: round.roundId,
        }),
        signal: ctrl2.signal,
      });
      const reader2 = readSseEvents(resp2);
      const init2 = await reader2.next();
      assert.equal(init2.event, 'snapshot');
      assert.equal(init2.data.baseRefInfo.baseSha, planSha);

      // Closing the round updates postReviewSha (which emits scope: 'state').
      // Because compareRoundId's postReviewSha changed, the stream must fall back to full git recompute.
      detectCalls2 = 0;
      const closeRes = await postJson(
        srv2Url,
        '/api/review/rounds/update',
        {
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          roundId: round.roundId,
          action: 'close',
          keepShas: [oneOffSha],
          postReviewSha: oneOffSha,
        },
        UI_TOKEN,
      );
      assert.equal(closeRes.status, 200);

      const evtClosed = await reader2.next();
      assert.equal(evtClosed.event, 'snapshot');
      assert.equal(evtClosed.data.baseRefInfo.baseSha, oneOffSha);
      assert.ok(
        detectCalls2 >= 1,
        'compared round postReviewSha change must fall back to full git recompute',
      );

      ctrl2.abort();
      await reader2.close();
    } finally {
      hub2.close();
      await new Promise((resolve) => srv2.close(() => resolve()));
    }
  });

  test('29. POST /api/review/file-diffs runs multi-worktree groups concurrently, deduplicates worktree lookups, preserves order, and aborts siblings on failure', {
    timeout: 10_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-conc-repo-');
    const tmpOut = makeTempDir('agy-router-conc-out-');
    const tmpData = makeTempDir('agy-router-conc-data-');
    const tmpAppData = makeTempDir('agy-router-conc-appdata-');
    tmpRoots.push(tmpRepo, tmpOut, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const realTmpOut = fs.realpathSync(tmpOut);
    const concConvId = '55555555-aaaa-bbbb-cccc-666666666666';

    runGitSync(realTmpRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(realTmpRepo, 'a.txt'), 'a1\n', 'utf8');
    fs.writeFileSync(path.join(realTmpRepo, 'b.txt'), 'b1\n', 'utf8');
    runGitSync(realTmpRepo, ['add', '.']);
    runGitSync(realTmpRepo, ['commit', '-m', 'init']);
    const baseSha = runGitSync(realTmpRepo, ['rev-parse', 'HEAD']);

    const wtPaths = [];
    const members = {};
    for (let i = 1; i <= 3; i += 1) {
      const wtDir = path.join(realTmpOut, `wt-share-${i}`);
      runGitSync(realTmpRepo, ['worktree', 'add', '-b', `wt/share-${i}`, wtDir, 'HEAD']);
      const realWt = fs.realpathSync(wtDir);
      wtPaths.push(realWt);
      members[`worker-${i}`] = {
        role: 'worker',
        phase: 'WORKING',
        workspace_mode: 'share',
        workspace: realWt,
      };
    }

    const swarmDir = path.join(tmpAppData, 'brain', concConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'native', swarm_id: 's-conc' }),
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({ title: 'Conc', members }),
    );

    let mode = 'concurrent';
    let verifiedCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let barrierResolve = null;
    const barrierPromise = new Promise((resolve) => {
      barrierResolve = resolve;
    });

    let failModeInFlight = 0;
    let failModeBothStartedResolve = null;
    const failModeBothStarted = new Promise((resolve) => {
      failModeBothStartedResolve = resolve;
    });
    let siblingSignal = null;

    const mockGit = {
      ...git,
      async listVerifiedWorktrees(repoRoot) {
        verifiedCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return git.listVerifiedWorktrees(repoRoot);
      },
      async getFilePatchesBatch(targetRoot, _baseSha, _headRef, items, opts) {
        if (mode === 'concurrent') {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          if (inFlight >= 3) {
            barrierResolve();
          }
          await Promise.race([barrierPromise, new Promise((r) => setTimeout(r, 500))]);
          inFlight -= 1;
          const out = {};
          for (const item of items) {
            out[item.key] = {
              path: item.filePath,
              patch: `diff --git a/${item.filePath} b/${item.filePath}\n+${path.basename(targetRoot)}\n`,
              isBinary: false,
              truncated: false,
            };
          }
          return out;
        }

        // mode === 'fail-sibling'
        failModeInFlight += 1;
        if (failModeInFlight >= 2) {
          failModeBothStartedResolve();
        }
        if (targetRoot === wtPaths[0]) {
          siblingSignal = opts?.signal ?? null;
          return await new Promise((_resolve, reject) => {
            const onAbort = () => reject(new Error('sibling aborted'));
            if (opts?.signal?.aborted) {
              onAbort();
              return;
            }
            opts?.signal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => reject(new Error('timed out waiting for sibling abort')), 2000);
          });
        }
        await Promise.race([failModeBothStarted, new Promise((r) => setTimeout(r, 500))]);
        throw new Error('simulated group failure');
      },
    };

    const router = createReviewRouter({
      env,
      git: mockGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: concConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const vanishedWt = path.join(os.tmpdir(), 'definitely-vanished-conc-wt-99999');
      const res = await postJson(
        srvUrl,
        '/api/review/file-diffs',
        {
          conversationId: concConvId,
          repoRoot: realTmpRepo,
          baseSha,
          files: [
            { key: 'wt1-a', filePath: 'a.txt', worktreePath: wtPaths[0] },
            { key: 'vanished', filePath: 'gone.txt', worktreePath: vanishedWt },
            { key: 'wt2-a', filePath: 'a.txt', worktreePath: wtPaths[1] },
            { key: 'wt1-b', filePath: 'b.txt', worktreePath: wtPaths[0] },
            { key: 'wt3-a', filePath: 'a.txt', worktreePath: wtPaths[2] },
            { key: 'wt2-b', filePath: 'b.txt', worktreePath: wtPaths[1] },
            { key: 'wt3-b', filePath: 'b.txt', worktreePath: wtPaths[2] },
          ],
        },
        UI_TOKEN,
      );
      assert.equal(res.status, 200);
      assert.ok(
        maxInFlight >= 2,
        `expected concurrent worktree batch calls (maxInFlight >= 2), got ${maxInFlight}`,
      );
      assert.equal(maxInFlight, 3, 'all 3 worktree groups should run concurrently');
      assert.equal(
        verifiedCalls,
        1,
        'concurrent validation items should share a single listVerifiedWorktrees call',
      );
      assert.deepEqual(Object.keys(res.json.diffs), [
        'vanished',
        'wt1-a',
        'wt1-b',
        'wt2-a',
        'wt2-b',
        'wt3-a',
        'wt3-b',
      ]);
      assert.equal(res.json.diffs.vanished.worktreePath, null);
      assert.equal(res.json.diffs['wt1-a'].worktreePath, wtPaths[0]);
      assert.equal(res.json.diffs['wt2-b'].worktreePath, wtPaths[1]);
      assert.equal(res.json.diffs['wt3-b'].worktreePath, wtPaths[2]);

      // Input-order error precedence preserved under parallel validation (item 0 -> 400 beats item 1 -> 403)
      const orderRes = await postJson(
        srvUrl,
        '/api/review/file-diffs',
        {
          conversationId: concConvId,
          repoRoot: realTmpRepo,
          baseSha,
          files: [null, { key: 'bad', filePath: '../../etc/passwd' }],
        },
        UI_TOKEN,
      );
      assert.equal(orderRes.status, 400);

      // Group failure aborts sibling in-flight worktree batch signal cleanly
      mode = 'fail-sibling';
      const failRes = await postJson(
        srvUrl,
        '/api/review/file-diffs',
        {
          conversationId: concConvId,
          repoRoot: realTmpRepo,
          baseSha,
          files: [
            { key: 'wt1-a', filePath: 'a.txt', worktreePath: wtPaths[0] },
            { key: 'wt2-a', filePath: 'a.txt', worktreePath: wtPaths[1] },
          ],
        },
        UI_TOKEN,
      );
      assert.equal(failRes.status, 500);
      assert.ok(siblingSignal, 'sibling group should receive an AbortSignal');
      assert.equal(
        siblingSignal.aborted,
        true,
        'sibling group AbortSignal should be aborted when another group fails',
      );
    } finally {
      router.close?.();
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  });

  test('30. POST /api/review/snapshot returns swarm state and ignores unknown request properties', async () => {
    const tmpRepo = makeTempDir('agy-router-nodelta-repo-');
    const tmpAppData = makeTempDir('agy-router-nodelta-appdata-');
    const tmpData = makeTempDir('agy-router-nodelta-data-');
    tmpRoots.push(tmpRepo, tmpAppData, tmpData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    const repoShas = initFixtureRepo(realTmpRepo);

    const activeConvId = '88888888-1111-2222-3333-444444444444';
    const noRepoConvId = '88888888-5555-6666-7777-888888888888';

    for (const cid of [activeConvId, noRepoConvId]) {
      const swarmDir = path.join(tmpAppData, 'brain', cid, '.system_generated', 'swarm');
      fs.mkdirSync(swarmDir, { recursive: true });
      fs.writeFileSync(
        path.join(swarmDir, 'swarm.json'),
        JSON.stringify({
          version: 1,
          backend: 'native',
          swarm_id: `swarm-${cid.slice(0, 4)}`,
          created_at: '2026-01-01T00:00:00Z',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(swarmDir, 'plan.json'),
        JSON.stringify({
          goal: { title: 'No-Delta Plan', line: 'Keep snapshots lean' },
          tasks: { 'api-worker': 'Implement API' },
          threads: [{ id: 'wave-1', title: 'Wave 1', goal: 'Build API', tasks: ['api-worker'] }],
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(swarmDir, 'members.json'),
        JSON.stringify({
          title: 'No-Delta Swarm',
          members: {
            'api-worker': { role: 'worker', phase: 'DONE', workspace_mode: 'inherit' },
          },
        }),
        'utf8',
      );
      const entries = [
        {
          seq: 1,
          agent: 'coordinator',
          time: '2026-01-01T00:00:01Z',
          kind: 'brief',
          text: '@api-worker Build the API.',
        },
        {
          seq: 2,
          agent: 'api-worker',
          time: '2026-01-01T00:00:02Z',
          kind: 'status',
          text: 'Completed implementation.',
        },
        {
          seq: 3,
          agent: 'coordinator',
          time: '2026-01-01T00:00:03Z',
          text: `gate: base=${repoShas.baseSha.slice(0, 7)} wave=wave-1 landed: api-worker=${repoShas.planSha.slice(0, 7)}`,
        },
      ];
      fs.writeFileSync(
        path.join(swarmDir, 'board.jsonl'),
        `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
        'utf8',
      );
    }

    const router = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });

    try {
      const snapHandler = router.postRoutes.get('/api/review/snapshot');

      // No active repo preserves schema and swarm snapshot
      const resNoRepo = await snapHandler({
        conversationId: noRepoConvId,
      });
      assert.equal(resNoRepo.status, 200);
      const bodyNoRepo = JSON.parse(resNoRepo.body.toString('utf8'));
      assert.equal(bodyNoRepo.activeRepo, null);
      assert.equal(bodyNoRepo.swarm.active, true);

      await router.postRoutes.get('/api/context')({
        conversationId: activeConvId,
        workspaceUris: [`file://${realTmpRepo}`],
      });

      // Active repo returns normalized swarm state
      const resActive = await snapHandler({
        conversationId: activeConvId,
        repoRoot: realTmpRepo,
      });
      assert.equal(resActive.status, 200);
      const bodyActive = JSON.parse(resActive.body.toString('utf8'));
      assert.equal(bodyActive.swarm.active, true);
      assert.equal(bodyActive.swarm.goal.title, 'No-Delta Plan');
      assert.equal(bodyActive.swarm.members['api-worker']?.phase, 'DONE');
      assert.equal(bodyActive.swarm.briefs['api-worker']?.text, '@api-worker Build the API.');

      // Active repo with unknown extra JSON properties is accepted with identical ETag
      const resWithExtra = await snapHandler({
        conversationId: activeConvId,
        repoRoot: realTmpRepo,
        unknownExtraField: 1,
      });
      assert.equal(resWithExtra.status, 200);
      const bodyWithExtra = JSON.parse(resWithExtra.body.toString('utf8'));
      assert.equal(bodyWithExtra.etag, bodyActive.etag);
      assert.equal(bodyWithExtra.swarm.active, true);
    } finally {
      router.close();
    }
  });

  test('31. POST /api/review/stream emits initial and updated SSE snapshot events on swarm updates', {
    timeout: 15_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-nodelta-sse-repo-');
    const tmpAppData = makeTempDir('agy-router-nodelta-sse-appdata-');
    const tmpData = makeTempDir('agy-router-nodelta-sse-data-');
    tmpRoots.push(tmpRepo, tmpAppData, tmpData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);

    const streamConvId = '99999999-1111-2222-3333-444444444444';
    const swarmDir = path.join(tmpAppData, 'brain', streamConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: 'sse-nodelta-swarm',
        created_at: '2026-01-01T00:00:00Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'SSE No-Delta Swarm',
        members: {
          'worker-1': { role: 'worker', phase: 'WORKING', workspace_mode: 'inherit' },
        },
      }),
      'utf8',
    );
    const boardPath = path.join(swarmDir, 'board.jsonl');
    fs.writeFileSync(
      boardPath,
      `${[
        JSON.stringify({ seq: 1, agent: 'coordinator', text: 'start' }),
        JSON.stringify({ seq: 2, agent: 'worker-1', text: 'in progress' }),
      ].join('\n')}\n`,
      'utf8',
    );

    const hub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const router = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: streamConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const ctrl = new AbortController();
      const resp = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: streamConvId, repoRoot: realTmpRepo }),
        signal: ctrl.signal,
      });
      assert.equal(resp.status, 200);
      const reader = readSseEvents(resp);

      const initEvt = await reader.next();
      assert.equal(initEvt.event, 'snapshot');
      assert.equal(initEvt.data.swarm.active, true);

      // Append a new board.jsonl entry and verify the updated SSE snapshot event
      fs.appendFileSync(
        boardPath,
        `${JSON.stringify({ seq: 3, agent: 'worker-1', text: 'done' })}\n`,
        'utf8',
      );
      hub.notifyMutation({ scope: 'swarm', repoRoot: realTmpRepo });

      const nextEvt = await reader.next();
      assert.equal(nextEvt.event, 'snapshot');
      assert.notEqual(nextEvt.data.etag, initEvt.data.etag);
      assert.equal(nextEvt.data.swarm.active, true);

      ctrl.abort();
      await reader.close();
    } finally {
      hub.close();
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  });

  test('32. worktree-only SSE refresh recomputes only dirty worktrees with 0 main-repo git calls and exact ETag parity', {
    timeout: 15_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-wt-sse-repo-');
    const tmpWts = makeTempDir('agy-router-wt-sse-wts-');
    const tmpData = makeTempDir('agy-router-wt-sse-data-');
    const tmpAppData = makeTempDir('agy-router-wt-sse-appdata-');
    tmpRoots.push(tmpRepo, tmpWts, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);

    const wtPaths = [];
    const members = {};
    for (let i = 1; i <= 3; i++) {
      const wtDir = path.join(tmpWts, `worker-${i}`);
      runGitSync(realTmpRepo, ['worktree', 'add', '-b', `wt/fast-${i}`, wtDir, 'HEAD']);
      const realWt = fs.realpathSync(wtDir);
      fs.writeFileSync(path.join(realWt, `w${i}.txt`), `initial ${i}\n`, 'utf8');
      wtPaths.push(realWt);
      members[`worker-${i}`] = {
        role: 'worker',
        phase: 'WORKING',
        workspace_mode: 'share',
        workspace: realWt,
      };
    }

    const wtConvId = '99999999-aaaa-bbbb-cccc-111111111111';
    const swarmDir = path.join(tmpAppData, 'brain', wtConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: 'wt-fast-swarm',
        created_at: '2026-01-01T00:00:00Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Worktree Fast SSE Swarm',
        members,
        threads: [{ id: 'wave-1', tasks: ['worker-1', 'worker-2', 'worker-3'] }],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, type: 'status', worker: 'worker-1', text: 'working' })}\n`,
      'utf8',
    );

    const gitCounts = {
      detectGitRoots: 0,
      resolveBaseRef: 0,
      listCommits: 0,
      getBranchDiffSummary: 0,
      worktreeCalls: [],
    };
    const countedGit = {
      ...git,
      async detectGitRoots(...args) {
        gitCounts.detectGitRoots += 1;
        return git.detectGitRoots(...args);
      },
      async resolveBaseRef(...args) {
        gitCounts.resolveBaseRef += 1;
        return git.resolveBaseRef(...args);
      },
      async listCommits(...args) {
        gitCounts.listCommits += 1;
        return git.listCommits(...args);
      },
      async getBranchDiffSummary(...args) {
        gitCounts.getBranchDiffSummary += 1;
        return git.getBranchDiffSummary(...args);
      },
      async getWorktreeChanges(worktreePath, ...rest) {
        gitCounts.worktreeCalls.push(worktreePath);
        return git.getWorktreeChanges(worktreePath, ...rest);
      },
    };

    const hub = createChangeHub({ debounceMs: 40, mutationDebounceMs: 10, idleGraceMs: 50 });
    const router = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git: countedGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: hub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: wtConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const ctrl = new AbortController();
      const resp = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: wtConvId, repoRoot: realTmpRepo }),
        signal: ctrl.signal,
      });
      assert.equal(resp.status, 200);
      const reader = readSseEvents(resp);
      const initEvt = await reader.next();
      assert.equal(initEvt.event, 'snapshot');
      assert.equal(initEvt.data.worktrees.length, 3);
      for (const wt of wtPaths) {
        assert.equal(hub.hasActiveWorktreeWatch(wt), true);
      }

      // Let initial watcher registration events settle
      await new Promise((r) => setTimeout(r, 150));

      gitCounts.detectGitRoots = 0;
      gitCounts.resolveBaseRef = 0;
      gitCounts.listCommits = 0;
      gitCounts.getBranchDiffSummary = 0;
      gitCounts.worktreeCalls.length = 0;

      // Edit only worker-1's worktree
      fs.writeFileSync(path.join(wtPaths[0], 'w1.txt'), 'updated by worker 1\n', 'utf8');
      const nextEvt = await reader.next();
      assert.equal(nextEvt.event, 'snapshot');
      assert.notEqual(nextEvt.data.etag, initEvt.data.etag);
      assert.equal(nextEvt.data.worktrees.length, 3);

      // Must reuse main-repo state (0 main-repo git calls) and refresh only worker-1
      assert.equal(gitCounts.detectGitRoots, 0, 'worktree edit must not call detectGitRoots');
      assert.equal(gitCounts.resolveBaseRef, 0, 'worktree edit must not call resolveBaseRef');
      assert.equal(gitCounts.listCommits, 0, 'worktree edit must not call listCommits');
      assert.equal(
        gitCounts.getBranchDiffSummary,
        0,
        'worktree edit must not call getBranchDiffSummary',
      );
      assert.deepEqual(
        gitCounts.worktreeCalls,
        [wtPaths[0]],
        'only dirty worktree must be recomputed',
      );

      // Verify exact ETag parity with a fresh full snapshot
      const directSnap = await postJson(
        srvUrl,
        '/api/review/snapshot',
        { conversationId: wtConvId, repoRoot: realTmpRepo },
        UI_TOKEN,
      );
      assert.equal(directSnap.status, 200);
      assert.equal(
        nextEvt.data.etag,
        directSnap.json.etag,
        'worktree-only SSE ETag must match direct full snapshot ETag',
      );

      // Main-repo git invalidation must evict worktree caches and trigger full recompute
      gitCounts.detectGitRoots = 0;
      gitCounts.worktreeCalls.length = 0;
      fs.writeFileSync(path.join(realTmpRepo, 'main-change.txt'), 'main edit\n', 'utf8');
      const mainEvt = await reader.next();
      assert.equal(mainEvt.event, 'snapshot');
      assert.ok(gitCounts.detectGitRoots >= 1, 'main-repo git edit must run full recompute');
      assert.equal(
        gitCounts.worktreeCalls.length,
        3,
        'main-repo git invalidation must evict worktreeChangesCache for all repo worktrees',
      );

      ctrl.abort();
      await reader.close();
    } finally {
      await new Promise((resolve) => srv.close(() => resolve()));
      router.close();
    }
  });

  test('33. worktree-only SSE fast path falls back on degraded, unwatched worktree, repoEpoch change, and mixed git/swarm scopes', {
    timeout: 15_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-wt-fb-repo-');
    const tmpWts = makeTempDir('agy-router-wt-fb-wts-');
    const tmpData = makeTempDir('agy-router-wt-fb-data-');
    const tmpAppData = makeTempDir('agy-router-wt-fb-appdata-');
    tmpRoots.push(tmpRepo, tmpWts, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);

    const wtDir = path.join(tmpWts, 'worker-1');
    runGitSync(realTmpRepo, ['worktree', 'add', '-b', 'wt/fb-worker', wtDir, 'HEAD']);
    const realWt = fs.realpathSync(wtDir);
    fs.writeFileSync(path.join(realWt, 'w1.txt'), 'v0\n', 'utf8');

    const fbConvId = '99999999-aaaa-bbbb-cccc-222222222222';
    const swarmDir = path.join(tmpAppData, 'brain', fbConvId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: 'wt-fb-swarm',
        created_at: '2026-01-01T00:00:00Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Worktree Fallback Swarm',
        members: {
          'worker-1': {
            role: 'worker',
            phase: 'WORKING',
            workspace_mode: 'share',
            workspace: realWt,
          },
        },
        threads: [{ id: 'wave-1', tasks: ['worker-1'] }],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, type: 'status', worker: 'worker-1', text: 'working' })}\n`,
      'utf8',
    );

    let activeWatch = true;
    let activeWtWatch = true;
    let subscriberCallback = null;
    let repoInvalidationCb = null;
    let wtInvalidationCb = null;
    let fakeRev = 1;
    const fakeHub = {
      subscribe(_targets, onEvent) {
        subscriberCallback = onEvent;
        return {
          updateTargets() {},
          unsubscribe() {
            subscriberCallback = null;
          },
        };
      },
      onRepoInvalidated(cb) {
        repoInvalidationCb = cb;
        return () => {
          repoInvalidationCb = null;
        };
      },
      onWorktreeInvalidated(cb) {
        wtInvalidationCb = cb;
        return () => {
          wtInvalidationCb = null;
        };
      },
      hasActiveWatch() {
        return activeWatch;
      },
      hasActiveWorktreeWatch() {
        return activeWtWatch;
      },
      notifyMutation() {},
      getRevision() {
        return fakeRev;
      },
      close() {},
    };

    let detectCalls = 0;
    const controlledGit = {
      ...git,
      async detectGitRoots(...args) {
        detectCalls += 1;
        return git.detectGitRoots(...args);
      },
    };

    const router = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git: controlledGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: fakeHub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: fbConvId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const ctrl = new AbortController();
      const resp = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: fbConvId, repoRoot: realTmpRepo }),
        signal: ctrl.signal,
      });
      const reader = readSseEvents(resp);
      await reader.next();
      assert.ok(subscriberCallback && wtInvalidationCb && repoInvalidationCb);

      let editSeq = 1;
      const triggerWorktreeEdit = (eventOpts) => {
        fs.writeFileSync(path.join(realWt, 'w1.txt'), `v${editSeq++}\n`, 'utf8');
        wtInvalidationCb(realTmpRepo, realWt, 'change');
        fakeRev += 1;
        subscriberCallback({ rev: fakeRev, ...eventOpts });
      };

      // 1) degraded: true must bypass worktree fast path
      detectCalls = 0;
      triggerWorktreeEdit({ scopes: ['worktree'], degraded: true });
      await reader.next();
      assert.equal(detectCalls, 1, 'degraded: true must bypass worktree fast path');

      // 2) hasActiveWorktreeWatch: false must bypass worktree fast path
      detectCalls = 0;
      activeWtWatch = false;
      triggerWorktreeEdit({ scopes: ['worktree'], degraded: false });
      await reader.next();
      assert.equal(detectCalls, 1, 'hasActiveWorktreeWatch: false must bypass worktree fast path');
      activeWtWatch = true;

      // 3) hasActiveWatch: false must bypass worktree fast path
      detectCalls = 0;
      activeWatch = false;
      triggerWorktreeEdit({ scopes: ['worktree'], degraded: false });
      await reader.next();
      assert.equal(detectCalls, 1, 'hasActiveWatch: false must bypass worktree fast path');
      activeWatch = true;

      // 4) Mixed ['worktree', 'git'] and ['worktree', 'swarm'] scopes must fall back
      detectCalls = 0;
      triggerWorktreeEdit({ scopes: ['worktree', 'git'], degraded: false });
      await reader.next();
      assert.equal(detectCalls, 1, 'mixed worktree+git scopes must fall back to full rebuild');

      detectCalls = 0;
      triggerWorktreeEdit({ scopes: ['worktree', 'swarm'], degraded: false });
      await reader.next();
      assert.equal(detectCalls, 1, 'mixed worktree+swarm scopes must fall back to full rebuild');

      // 5) repoEpoch change must fall back even on ['worktree'] scope
      detectCalls = 0;
      repoInvalidationCb(realTmpRepo, 'change');
      triggerWorktreeEdit({ scopes: ['worktree'], degraded: false });
      await reader.next();
      assert.equal(detectCalls, 1, 'repoEpoch drift must fall back to full rebuild');

      ctrl.abort();
      await reader.close();
    } finally {
      await new Promise((resolve) => srv.close(() => resolve()));
      router.close();
    }
  });

  test('34. SSE state-only recompute skips sub.updateTargets when no promotion is pending and calls it when awaiting promotion', {
    timeout: 15_000,
  }, async () => {
    const tmpRepo = makeTempDir('agy-router-skip-target-repo-');
    const tmpData = makeTempDir('agy-router-skip-target-data-');
    const tmpAppData = makeTempDir('agy-router-skip-target-appdata-');
    tmpRoots.push(tmpRepo, tmpData, tmpAppData);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);
    const convId = '77777777-aaaa-bbbb-cccc-888888888888';

    let subscriberCallback = null;
    let fakeRev = 1;
    let updateTargetsCalls = 0;
    let pendingPromotion = false;
    let exposeHasPendingPromotion = true;

    const fakeHub = {
      subscribe(_targets, onEvent) {
        subscriberCallback = onEvent;
        const handle = {
          updateTargets() {
            updateTargetsCalls += 1;
          },
          unsubscribe() {
            if (subscriberCallback === onEvent) {
              subscriberCallback = null;
            }
          },
        };
        if (exposeHasPendingPromotion) {
          handle.hasPendingPromotion = () => pendingPromotion;
        }
        return handle;
      },
      onRepoInvalidated() {
        return () => {};
      },
      hasActiveWatch() {
        return true;
      },
      notifyMutation() {},
      getRevision() {
        return fakeRev;
      },
      close() {},
    };

    let detectCalls = 0;
    const controlledGit = {
      ...git,
      async detectGitRoots(...args) {
        detectCalls += 1;
        return git.detectGitRoots(...args);
      },
    };

    const stateStore = createStateStore(tmpData);
    const router = createReviewRouter({
      env: { ...env, resolveAppDataDir: () => tmpAppData },
      git: controlledGit,
      swarm: createSwarmWatcher({ appDataDir: tmpAppData }),
      state: stateStore,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 4173,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: fakeHub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const srvUrl = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        srvUrl,
        '/api/context',
        { conversationId: convId, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      const ctrl = new AbortController();
      const resp = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: convId, repoRoot: realTmpRepo }),
        signal: ctrl.signal,
      });
      const reader = readSseEvents(resp);
      await reader.next();
      assert.ok(subscriberCallback, 'expected subscriber callback');
      assert.equal(updateTargetsCalls, 1, 'initial hydration must call updateTargets once');

      // 1) State-only fast path with hasPendingPromotion() === false skips updateTargets
      detectCalls = 0;
      updateTargetsCalls = 0;
      pendingPromotion = false;
      await stateStore.setFileViewed(realTmpRepo, 'feat/review', 'plan-file.txt', {
        shaOrHash: 'h1',
        viewed: true,
      });
      fakeRev += 1;
      subscriberCallback({ rev: fakeRev, scopes: ['state'], degraded: false });
      const evtSkipped = await reader.next();
      assert.equal(evtSkipped.event, 'snapshot');
      assert.equal(detectCalls, 0, 'state-only recompute must stay on fast path');
      assert.equal(
        updateTargetsCalls,
        0,
        'state-only recompute must skip sub.updateTargets when no promotion is pending',
      );

      // 2) State-only fast path with hasPendingPromotion() === true still calls updateTargets
      detectCalls = 0;
      updateTargetsCalls = 0;
      pendingPromotion = true;
      await stateStore.setFileViewed(realTmpRepo, 'feat/review', 'plan-file.txt', {
        shaOrHash: 'h1',
        viewed: false,
      });
      fakeRev += 1;
      subscriberCallback({ rev: fakeRev, scopes: ['state'], degraded: false });
      const evtPromote = await reader.next();
      assert.equal(evtPromote.event, 'snapshot');
      assert.equal(detectCalls, 0, 'state-only recompute must stay on fast path');
      assert.equal(
        updateTargetsCalls,
        1,
        'state-only recompute must still call sub.updateTargets when promotion is pending',
      );

      ctrl.abort();
      await reader.close();

      // 3) Test doubles omitting hasPendingPromotion() fall through to sub.updateTargets unchanged
      exposeHasPendingPromotion = false;
      updateTargetsCalls = 0;
      const ctrl2 = new AbortController();
      const resp2 = await fetch(`${srvUrl}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: convId, repoRoot: realTmpRepo }),
        signal: ctrl2.signal,
      });
      const reader2 = readSseEvents(resp2);
      await reader2.next();
      assert.equal(updateTargetsCalls, 1);

      detectCalls = 0;
      updateTargetsCalls = 0;
      await stateStore.setFileViewed(realTmpRepo, 'feat/review', 'plan-file.txt', {
        shaOrHash: 'h1',
        viewed: true,
      });
      fakeRev += 1;
      subscriberCallback({ rev: fakeRev, scopes: ['state'], degraded: false });
      const evtCompat = await reader2.next();
      assert.equal(evtCompat.event, 'snapshot');
      assert.equal(detectCalls, 0);
      assert.equal(
        updateTargetsCalls,
        1,
        'subscribers omitting hasPendingPromotion() must fall through to sub.updateTargets',
      );

      ctrl2.abort();
      await reader2.close();
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('image blob route, magic-byte sniffing, and LFS detection', () => {
  const tmpRoots = [];
  const UI_TOKEN = 'test-blob-token-99999';
  const CONV_ID = '22222222-3333-4444-5555-666666666666';

  const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const PNG_BYTES_V2 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x53,
  ]);
  const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const WEBP_BYTES = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x10, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.from('VP8 ', 'ascii'),
  ]);
  const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
  const BMP_BYTES = Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const ICO_BYTES = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
  const CUR_BYTES = Buffer.from([0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x10, 0x10]);
  const AVIF_MAJOR_BYTES = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x14]),
    Buffer.from('ftyp', 'ascii'),
    Buffer.from('avif', 'ascii'),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('mif1', 'ascii'),
  ]);
  const AVIF_COMPAT_BYTES = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftyp', 'ascii'),
    Buffer.from('mif1', 'ascii'),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('miaf', 'ascii'),
    Buffer.from('avis', 'ascii'),
  ]);
  const SVG_BYTES = Buffer.from(
    '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- comment -->\n<!DOCTYPE svg>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    'utf8',
  );
  const LFS_POINTER_BYTES = Buffer.from(
    'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n',
    'utf8',
  );

  let appDataDir;
  let dataDir;
  let repoDir;
  let realRepoDir;
  let wtDir;
  let realWtDir;
  let baseSha;
  let headSha;
  let server;
  let baseUrl;
  let port;
  let router;

  async function postRaw(route, body, token = UI_TOKEN) {
    const headers = { 'Content-Type': 'application/json' };
    if (token !== null) {
      headers['X-Sidecar-Token'] = token;
    }
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    let json = null;
    try {
      json = JSON.parse(buffer.toString('utf8'));
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, buffer, json };
  }

  before(async () => {
    appDataDir = makeTempDir('agy-blob-appdata-');
    dataDir = makeTempDir('agy-blob-data-');
    repoDir = makeTempDir('agy-blob-repo-');
    const wtParent = makeTempDir('agy-blob-wt-');
    wtDir = path.join(wtParent, 'worker-wt');
    tmpRoots.push(appDataDir, dataDir, repoDir, wtParent);

    realRepoDir = fs.realpathSync(repoDir);
    runGitSync(realRepoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(realRepoDir, 'README.md'), 'hello\n', 'utf8');
    fs.writeFileSync(path.join(realRepoDir, 'logo.png'), PNG_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'photo.jpg'), JPEG_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'banner.webp'), WEBP_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'anim.gif'), GIF_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'tile.bmp'), BMP_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'favicon.ico'), ICO_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'hero.avif'), AVIF_MAJOR_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'icon.svg'), SVG_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'deleted.png'), PNG_BYTES);
    fs.writeFileSync(path.join(realRepoDir, 'old-name.png'), PNG_BYTES);
    fs.writeFileSync(
      path.join(realRepoDir, 'fake.png'),
      Buffer.from('<html><body>hi</body></html>', 'utf8'),
    );
    fs.writeFileSync(path.join(realRepoDir, 'lfs.png'), LFS_POINTER_BYTES);
    fs.symlinkSync('logo.png', path.join(realRepoDir, 'link.png'));
    runGitSync(realRepoDir, ['add', '.']);
    runGitSync(realRepoDir, ['commit', '-m', 'chore: initial images']);
    baseSha = runGitSync(realRepoDir, ['rev-parse', 'HEAD']);

    // Commit changes for modified, added, deleted, renamed
    fs.writeFileSync(path.join(realRepoDir, 'logo.png'), PNG_BYTES_V2);
    fs.writeFileSync(path.join(realRepoDir, 'added.png'), PNG_BYTES);
    fs.rmSync(path.join(realRepoDir, 'deleted.png'));
    runGitSync(realRepoDir, ['mv', 'old-name.png', 'new-name.png']);
    runGitSync(realRepoDir, ['add', '-A']);
    runGitSync(realRepoDir, ['commit', '-m', 'feat: update images']);
    headSha = runGitSync(realRepoDir, ['rev-parse', 'HEAD']);

    // Uncommitted override on logo.png to verify includeUncommitted: false vs true
    const UNCOMMITTED_PNG = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x54,
    ]);
    fs.writeFileSync(path.join(realRepoDir, 'logo.png'), UNCOMMITTED_PNG);

    // Oversized file (just over MAX_IMAGE_BLOB_BYTES)
    const oversized = Buffer.alloc(git.MAX_IMAGE_BLOB_BYTES + 16, 0x41);
    PNG_BYTES.copy(oversized, 0);
    fs.writeFileSync(path.join(realRepoDir, 'huge.png'), oversized);

    // Share worktree
    runGitSync(realRepoDir, ['worktree', 'add', '-b', 'wt/img-worker', wtDir, headSha]);
    realWtDir = fs.realpathSync(wtDir);
    fs.writeFileSync(path.join(realWtDir, 'wt-image.png'), PNG_BYTES_V2);

    // Swarm state allowing realWtDir as active share worktree
    const swarmDir = path.join(appDataDir, 'brain', CONV_ID, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: 's-blob',
        created_at: '2026-01-01T00:00:00Z',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Blob Swarm',
        members: {
          'img-worker': {
            role: 'worker',
            phase: 'WORKING',
            workspace_mode: 'share',
            workspace: realWtDir,
          },
        },
      }),
      'utf8',
    );

    const swarm = createSwarmWatcher({ appDataDir });
    const state = createStateStore(dataDir);
    router = createReviewRouter({
      env,
      git,
      swarm,
      state,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => port,
      uiToken: UI_TOKEN,
    });

    server = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    await postRaw('/api/context', {
      conversationId: CONV_ID,
      workspaceUris: [`file://${realRepoDir}`],
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    for (const dir of tmpRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('HttpError supports optional details payload', () => {
    const plain = new HttpError(400, 'bad');
    assert.equal(plain.status, 400);
    assert.equal(plain.message, 'bad');
    assert.equal(plain.details, null);

    const detailed = new HttpError(413, 'too big', {
      code: 'BLOB_TOO_LARGE',
      byteLength: 11,
      maxBytes: 10,
    });
    assert.equal(detailed.details.code, 'BLOB_TOO_LARGE');
    assert.equal(detailed.details.byteLength, 11);
    assert.equal(detailed.details.maxBytes, 10);
  });

  test('isGitLfsPointer detects valid LFS pointers and rejects invalid inputs', () => {
    assert.equal(isGitLfsPointer(LFS_POINTER_BYTES), true);
    assert.equal(
      isGitLfsPointer(
        Buffer.from(
          'version https://git-lfs.github.com/spec/v1\r\noid sha256:abcdef\r\nsize 10\r\n',
          'utf8',
        ),
      ),
      true,
    );
    assert.equal(isGitLfsPointer(Buffer.alloc(0)), false);
    assert.equal(isGitLfsPointer(PNG_BYTES), false);
    assert.equal(
      isGitLfsPointer(Buffer.from('version https://git-lfs.github.com/spec/v1\nsize 10\n', 'utf8')),
      false,
    );
    assert.equal(isGitLfsPointer(Buffer.alloc(1025, 0x61)), false);
  });

  test('sniffImageMime identifies all supported formats and enforces svg/raster isolation', () => {
    assert.equal(sniffImageMime(PNG_BYTES, 'a.png'), 'image/png');
    assert.equal(sniffImageMime(JPEG_BYTES, 'a.jpg'), 'image/jpeg');
    assert.equal(sniffImageMime(WEBP_BYTES, 'a.webp'), 'image/webp');
    assert.equal(sniffImageMime(GIF_BYTES, 'a.gif'), 'image/gif');
    assert.equal(sniffImageMime(BMP_BYTES, 'a.bmp'), 'image/bmp');
    assert.equal(sniffImageMime(ICO_BYTES, 'a.ico'), 'image/x-icon');
    assert.equal(sniffImageMime(CUR_BYTES, 'a.ico'), 'image/x-icon');
    assert.equal(sniffImageMime(AVIF_MAJOR_BYTES, 'a.avif'), 'image/avif');
    assert.equal(sniffImageMime(AVIF_COMPAT_BYTES, 'a.avif'), 'image/avif');
    assert.equal(sniffImageMime(SVG_BYTES, 'a.svg'), 'image/svg+xml');
    assert.equal(sniffImageMime(SVG_BYTES, 'a.png'), null);
    assert.equal(sniffImageMime(PNG_BYTES, 'a.svg'), null);
    assert.equal(sniffImageMime(Buffer.concat([SVG_BYTES, Buffer.from([0])]), 'a.svg'), null);
    assert.equal(sniffImageMime(Buffer.from('<html></html>', 'utf8'), 'a.png'), null);
    assert.equal(sniffImageMime(Buffer.alloc(0), 'a.png'), null);
  });

  test('POST /api/review/file-blob serves raw bytes and security headers for all supported image formats', async () => {
    const cases = [
      { filePath: 'logo.png', side: 'old', mime: 'image/png', bytes: PNG_BYTES },
      { filePath: 'photo.jpg', side: 'old', mime: 'image/jpeg', bytes: JPEG_BYTES },
      { filePath: 'banner.webp', side: 'old', mime: 'image/webp', bytes: WEBP_BYTES },
      { filePath: 'anim.gif', side: 'old', mime: 'image/gif', bytes: GIF_BYTES },
      { filePath: 'tile.bmp', side: 'old', mime: 'image/bmp', bytes: BMP_BYTES },
      { filePath: 'favicon.ico', side: 'old', mime: 'image/x-icon', bytes: ICO_BYTES },
      { filePath: 'hero.avif', side: 'old', mime: 'image/avif', bytes: AVIF_MAJOR_BYTES },
      { filePath: 'icon.svg', side: 'old', mime: 'image/svg+xml', bytes: SVG_BYTES },
    ];

    for (const tc of cases) {
      const res = await postRaw('/api/review/file-blob', {
        conversationId: CONV_ID,
        repoRoot: realRepoDir,
        baseSha,
        headRef: headSha,
        filePath: tc.filePath,
        side: tc.side,
      });
      assert.equal(res.status, 200, `expected 200 for ${tc.filePath}`);
      assert.equal(res.headers.get('content-type'), tc.mime);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-blob-byte-length'), String(tc.bytes.length));
      assert.deepEqual(res.buffer, tc.bytes);
      if (tc.mime === 'image/svg+xml') {
        assert.equal(
          res.headers.get('content-security-policy'),
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
      } else {
        assert.equal(res.headers.get('content-security-policy'), null);
      }
    }
  });

  test('GET returns 405 and unauthenticated POST returns 401', async () => {
    const getRes = await fetch(
      `${baseUrl}/api/review/file-blob?token=${encodeURIComponent(UI_TOKEN)}`,
    );
    assert.equal(getRes.status, 405);

    const unauthRes = await postRaw(
      '/api/review/file-blob',
      {
        conversationId: CONV_ID,
        repoRoot: realRepoDir,
        baseSha,
        filePath: 'logo.png',
        side: 'old',
      },
      null,
    );
    assert.equal(unauthRes.status, 401);
  });

  test('resolves old/new sides across modified, added, deleted, renamed, includeUncommitted, and share worktrees', async () => {
    // Modified with includeUncommitted: false -> committed headSha bytes
    const modCommitted = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      headRef: headSha,
      includeUncommitted: false,
      filePath: 'logo.png',
      status: 'M',
      side: 'new',
    });
    assert.equal(modCommitted.status, 200);
    assert.deepEqual(modCommitted.buffer, PNG_BYTES_V2);

    // Added: old is 404, new is 200
    const addedOld = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      headRef: headSha,
      filePath: 'added.png',
      status: 'A',
      side: 'old',
    });
    assert.equal(addedOld.status, 404);
    assert.equal(addedOld.json?.code, 'BLOB_MISSING');

    const addedNew = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      headRef: headSha,
      filePath: 'added.png',
      status: 'A',
      side: 'new',
    });
    assert.equal(addedNew.status, 200);
    assert.deepEqual(addedNew.buffer, PNG_BYTES);

    // Deleted: old is 200, new is 404
    const delOld = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      headRef: headSha,
      filePath: 'deleted.png',
      status: 'D',
      side: 'old',
    });
    assert.equal(delOld.status, 200);
    assert.deepEqual(delOld.buffer, PNG_BYTES);

    const delNew = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      headRef: headSha,
      filePath: 'deleted.png',
      status: 'D',
      side: 'new',
    });
    assert.equal(delNew.status, 404);
    assert.equal(delNew.json?.code, 'BLOB_MISSING');

    // Renamed: old uses oldPath
    const renOld = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      headRef: headSha,
      filePath: 'new-name.png',
      oldPath: 'old-name.png',
      status: 'R',
      side: 'old',
    });
    assert.equal(renOld.status, 200);
    assert.deepEqual(renOld.buffer, PNG_BYTES);

    const renNew = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      headRef: headSha,
      filePath: 'new-name.png',
      oldPath: 'old-name.png',
      status: 'R',
      side: 'new',
    });
    assert.equal(renNew.status, 200);
    assert.deepEqual(renNew.buffer, PNG_BYTES);

    // Verified share worktree
    const wtRes = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      worktreePath: realWtDir,
      baseSha,
      headRef: headSha,
      filePath: 'wt-image.png',
      status: 'A',
      side: 'new',
    });
    assert.equal(wtRes.status, 200);
    assert.deepEqual(wtRes.buffer, PNG_BYTES_V2);

    // Vanished worktree -> 404 BLOB_MISSING
    const vanishedRes = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      worktreePath: path.join(path.dirname(realWtDir), 'does-not-exist'),
      baseSha,
      filePath: 'wt-image.png',
      side: 'new',
    });
    assert.equal(vanishedRes.status, 404);
    assert.equal(vanishedRes.json?.code, 'BLOB_MISSING');
  });

  test('rejects invalid side, traversal, non-image, fake PNG, LFS pointer, oversized blob, symlink, and missing file', async () => {
    const badSide = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      filePath: 'logo.png',
      side: 'middle',
    });
    assert.equal(badSide.status, 400);

    const traversal = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      filePath: '../secret.png',
      side: 'new',
    });
    assert.equal(traversal.status, 403);

    const nonImage = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      filePath: 'README.md',
      side: 'old',
    });
    assert.equal(nonImage.status, 415);
    assert.equal(nonImage.json?.code, 'UNSUPPORTED_IMAGE');

    const fakePng = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      filePath: 'fake.png',
      side: 'old',
    });
    assert.equal(fakePng.status, 415);
    assert.equal(fakePng.json?.code, 'UNSUPPORTED_IMAGE');

    const lfs = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      filePath: 'lfs.png',
      side: 'old',
    });
    assert.equal(lfs.status, 415);
    assert.equal(lfs.json?.code, 'LFS_POINTER');

    const huge = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      includeUncommitted: true,
      filePath: 'huge.png',
      side: 'new',
    });
    assert.equal(huge.status, 413);
    assert.equal(huge.json?.code, 'BLOB_TOO_LARGE');
    assert.ok(huge.json?.byteLength > git.MAX_IMAGE_BLOB_BYTES);
    assert.equal(huge.json?.maxBytes, git.MAX_IMAGE_BLOB_BYTES);

    const symlink = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      includeUncommitted: true,
      filePath: 'link.png',
      side: 'new',
    });
    assert.equal(symlink.status, 415);
    assert.equal(symlink.json?.code, 'UNSUPPORTED_IMAGE');

    const missing = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      filePath: 'nonexistent.png',
      side: 'old',
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json?.code, 'BLOB_MISSING');
  });

  test('supports valid SVG with internal DTD subset and rejects unclosed DTD subset', async () => {
    const validDtdSvg = Buffer.from(
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [ <!ENTITY ns "http://www.w3.org/2000/svg"> ]><svg xmlns="&ns;"></svg>',
      'utf8',
    );
    const unclosedDtdSvg = Buffer.from(
      '<!DOCTYPE svg [ <!ENTITY ns "http://www.w3.org/2000/svg">',
      'utf8',
    );

    assert.equal(sniffImageMime(validDtdSvg, 'dtd.svg'), 'image/svg+xml');
    assert.equal(sniffImageMime(unclosedDtdSvg, 'bad-dtd.svg'), null);

    fs.writeFileSync(path.join(realRepoDir, 'dtd.svg'), validDtdSvg);
    fs.writeFileSync(path.join(realRepoDir, 'bad-dtd.svg'), unclosedDtdSvg);

    const okRes = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      includeUncommitted: true,
      filePath: 'dtd.svg',
      side: 'new',
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(
      okRes.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    assert.deepEqual(okRes.buffer, validDtdSvg);

    const badRes = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRepoDir,
      baseSha,
      includeUncommitted: true,
      filePath: 'bad-dtd.svg',
      side: 'new',
    });
    assert.equal(badRes.status, 415);
    assert.equal(badRes.json?.code, 'UNSUPPORTED_IMAGE');
  });

  test('rejects cross-workspace relative traversal across registered repos with 403', async () => {
    const parent = makeTempDir('agy-multi-ws-');
    tmpRoots.push(parent);
    const repoA = path.join(parent, 'repoA');
    const repoB = path.join(parent, 'repoB');
    fs.mkdirSync(repoA);
    fs.mkdirSync(repoB);
    runGitSync(repoA, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoA, 'a.txt'), 'alpha\n', 'utf8');
    runGitSync(repoA, ['add', 'a.txt']);
    runGitSync(repoA, ['commit', '-m', 'chore: init repoA']);
    const repoABaseSha = runGitSync(repoA, ['rev-parse', 'HEAD']);

    runGitSync(repoB, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoB, 'secret.png'), PNG_BYTES);
    fs.writeFileSync(path.join(repoB, 'secret.txt'), 'beta secret\n', 'utf8');
    runGitSync(repoB, ['add', '.']);
    runGitSync(repoB, ['commit', '-m', 'chore: init repoB']);

    const realRepoA = fs.realpathSync(repoA);
    const realRepoB = fs.realpathSync(repoB);
    const multiConvId = '33333333-4444-5555-6666-777777777777';

    await postRaw('/api/context', {
      conversationId: multiConvId,
      workspaceUris: [`file://${realRepoA}`, `file://${realRepoB}`],
    });

    const blobTraversal = await postRaw('/api/review/file-blob', {
      conversationId: multiConvId,
      repoRoot: realRepoA,
      baseSha: repoABaseSha,
      includeUncommitted: true,
      filePath: `../${path.basename(realRepoB)}/secret.png`,
      side: 'new',
    });
    assert.equal(blobTraversal.status, 403);

    const diffTraversal = await postRaw('/api/review/file-diff', {
      conversationId: multiConvId,
      repoRoot: realRepoA,
      baseSha: repoABaseSha,
      includeUncommitted: true,
      filePath: `../${path.basename(realRepoB)}/secret.txt`,
    });
    assert.equal(diffTraversal.status, 403);
  });

  test('file-blob regressions: omitted status with oldPath, trailing-slash dir, nonexistent baseSha, historical dir replaced by file', async () => {
    const regRepo = makeTempDir('agy-blob-reg-');
    tmpRoots.push(regRepo);
    const realRegRepo = fs.realpathSync(regRepo);

    runGitSync(realRegRepo, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(realRegRepo, 'dir.png'));
    fs.writeFileSync(path.join(realRegRepo, 'dir.png', 'inside.txt'), 'not an image\n', 'utf8');
    fs.mkdirSync(path.join(realRegRepo, 'dir'));
    fs.writeFileSync(path.join(realRegRepo, 'dir', 'old.png'), PNG_BYTES);
    fs.writeFileSync(path.join(realRegRepo, 'orig.png'), PNG_BYTES);
    runGitSync(realRegRepo, ['add', '-A']);
    runGitSync(realRegRepo, ['commit', '-m', 'chore: base']);
    const regBaseSha = runGitSync(realRegRepo, ['rev-parse', 'HEAD']);

    // Replace dir/ with a regular file on disk and commit rename of orig.png
    fs.rmSync(path.join(realRegRepo, 'dir'), { recursive: true, force: true });
    fs.writeFileSync(path.join(realRegRepo, 'dir'), 'now a regular file\n', 'utf8');
    runGitSync(realRegRepo, ['mv', 'orig.png', 'moved.png']);
    runGitSync(realRegRepo, ['add', '-A']);
    runGitSync(realRegRepo, ['commit', '-m', 'feat: replace dir and rename']);
    const regHeadSha = runGitSync(realRegRepo, ['rev-parse', 'HEAD']);

    await postRaw('/api/context', {
      conversationId: CONV_ID,
      workspaceUris: [`file://${realRepoDir}`, `file://${realRegRepo}`],
    });

    // 1. side: 'old' with oldPath and omitted status reads oldPath cleanly (200)
    const omittedStatusOld = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRegRepo,
      baseSha: regBaseSha,
      headRef: regHeadSha,
      filePath: 'moved.png',
      oldPath: 'orig.png',
      side: 'old',
    });
    assert.equal(omittedStatusOld.status, 200);
    assert.deepEqual(omittedStatusOld.buffer, PNG_BYTES);

    // 2. trailing-slash committed dir dir.png/ returns 415 UNSUPPORTED_IMAGE
    const trailingSlashDir = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRegRepo,
      baseSha: regBaseSha,
      headRef: regHeadSha,
      filePath: 'dir.png/',
      side: 'old',
    });
    assert.equal(trailingSlashDir.status, 415);
    assert.equal(trailingSlashDir.json?.code, 'UNSUPPORTED_IMAGE');

    // 3. nonexistent 40-char baseSha returns 404 BLOB_MISSING
    const nonexistentSha = 'deadbeef'.repeat(5);
    const badBase = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRegRepo,
      baseSha: nonexistentSha,
      filePath: 'orig.png',
      side: 'old',
    });
    assert.equal(badBase.status, 404);
    assert.equal(badBase.json?.code, 'BLOB_MISSING');

    // 4. historical dir/old.png after dir is replaced by a regular file on disk returns 200 on side: 'old'
    const historicalDir = await postRaw('/api/review/file-blob', {
      conversationId: CONV_ID,
      repoRoot: realRegRepo,
      baseSha: regBaseSha,
      headRef: regHeadSha,
      filePath: 'dir/old.png',
      side: 'old',
    });
    assert.equal(historicalDir.status, 200);
    assert.deepEqual(historicalDir.buffer, PNG_BYTES);
  });
});

describe('standalone preload token isolation and API CSRF hardening', () => {
  const UI_TOKEN = 'csrf-hardening-token-98765';
  let server;
  let baseUrl;
  let port;
  let receivedBodies = [];

  before(async () => {
    const router = {
      staticRoutes: new Map(),
      postRoutes: new Map([
        [
          '/api/context',
          async (data) => {
            receivedBodies.push(data);
            return {
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ ok: true, received: data }),
            };
          },
        ],
      ]),
    };
    server = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });

  test('GET /preload.js sets CORP: same-origin and nosniff, and rejects cross-site or cross-origin requests with 403', async () => {
    const okRes = await fetch(`${baseUrl}/preload.js`, {
      headers: { Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    const preloadBody = await okRes.text();
    assert.match(preloadBody, /window\.sidecar/);

    const crossSiteRes = await fetch(`${baseUrl}/preload.js`, {
      headers: {
        Origin: 'https://example.invalid',
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Dest': 'script',
      },
    });
    assert.equal(crossSiteRes.status, 403);
    assert.equal(crossSiteRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.doesNotMatch(await crossSiteRes.text(), new RegExp(UI_TOKEN));

    const sameSiteOtherPortRes = await fetch(`${baseUrl}/preload.js`, {
      headers: {
        Origin: `http://127.0.0.1:${port + 1}`,
        'Sec-Fetch-Site': 'same-site',
      },
    });
    assert.equal(sameSiteOtherPortRes.status, 403);
    assert.doesNotMatch(await sameSiteOtherPortRes.text(), new RegExp(UI_TOKEN));

    const badOriginOnlyRes = await fetch(`${baseUrl}/preload.js`, {
      headers: { Origin: 'https://example.invalid' },
    });
    assert.equal(badOriginOnlyRes.status, 403);
  });

  test('preload window.sidecar.fetch attaches X-Sidecar-Token only to same-origin URLs', async () => {
    const { default: vm } = await import('node:vm');
    const preloadRes = await fetch(`${baseUrl}/preload.js`);
    assert.equal(preloadRes.status, 200);
    const script = await preloadRes.text();

    const fetchCalls = [];
    const windowObj = {
      location: { href: `${baseUrl}/review/`, origin: baseUrl, search: '' },
      addEventListener() {},
      fetch(url, options = {}) {
        fetchCalls.push({ url, headers: new Headers(options.headers || {}) });
        return Promise.resolve({ ok: true });
      },
      open() {},
    };
    const context = vm.createContext({
      window: windowObj,
      document: { documentElement: { style: { setProperty() {} } } },
      Headers,
      URL,
      URLSearchParams,
      Request,
    });
    vm.runInContext(script, context);

    await windowObj.sidecar.fetch('/api/context', { method: 'POST', body: '{}' });
    await windowObj.sidecar.fetch('https://example.invalid/exfil', { method: 'POST', body: '{}' });

    assert.equal(fetchCalls[0].headers.get('X-Sidecar-Token'), UI_TOKEN);
    assert.equal(fetchCalls[1].headers.get('X-Sidecar-Token'), null);
  });

  test('rejects cross-site simple POST with text/plain and ?token=, enforces header-only token, and requires application/json for non-empty bodies', async () => {
    receivedBodies = [];

    // 1. Cross-site simple POST with text/plain and ?token= -> 403
    const csrfRes = await fetch(`${baseUrl}/api/context?token=${encodeURIComponent(UI_TOKEN)}`, {
      method: 'POST',
      headers: {
        Origin: 'https://example.invalid',
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(csrfRes.status, 403);

    // 2. Cross-origin Origin header even with valid X-Sidecar-Token and application/json -> 403
    const badOriginRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: {
        Origin: 'https://example.invalid',
        'X-Sidecar-Token': UI_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(badOriginRes.status, 403);

    // 3. Origin: null -> 403
    const nullOriginRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: {
        Origin: 'null',
        'X-Sidecar-Token': UI_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(nullOriginRes.status, 403);

    // 4. Query-string ?token= without X-Sidecar-Token header -> 401
    const queryTokenRes = await fetch(
      `${baseUrl}/api/context?token=${encodeURIComponent(UI_TOKEN)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceUris: [] }),
      },
    );
    assert.equal(queryTokenRes.status, 401);

    // 5. Non-empty body with Content-Type: text/plain or missing Content-Type -> 415
    const textPlainRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: {
        'X-Sidecar-Token': UI_TOKEN,
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(textPlainRes.status, 415);

    const missingContentTypeRes = await new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ workspaceUris: [] }), 'utf8');
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/context',
          method: 'POST',
          headers: {
            'X-Sidecar-Token': UI_TOKEN,
            'Content-Length': payload.length,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode }));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
    assert.equal(missingContentTypeRes.status, 415);

    // 6. Empty-body POST without Content-Type -> 200
    const emptyBodyRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': UI_TOKEN },
    });
    assert.equal(emptyBodyRes.status, 200);

    // 7. Same-origin POST with X-Sidecar-Token and application/json; charset=utf-8 -> 200
    const validRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'Sec-Fetch-Site': 'same-origin',
        'X-Sidecar-Token': UI_TOKEN,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ workspaceUris: ['file:///repo'] }),
    });
    assert.equal(validRes.status, 200);

    // 8. Embedded host webview POST with same-origin loopback Origin + Sec-Fetch-Site: cross-site -> 200
    const embeddedRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'Sec-Fetch-Site': 'cross-site',
        'X-Sidecar-Token': UI_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceUris: ['file:///repo'] }),
    });
    assert.equal(embeddedRes.status, 200);

    // 9. Missing Origin with Sec-Fetch-Site: cross-site -> 403
    const crossSiteNoOriginRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        'X-Sidecar-Token': UI_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(crossSiteNoOriginRes.status, 403);
    assert.equal(receivedBodies.length, 3);
  });

  test('attachRouterHttpHandler preserves /_sidecar/* ?token= fallback while still blocking cross-origin CSRF', async () => {
    let fallbackHits = 0;
    const mockServer = http.createServer((req, res) => {
      fallbackHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    const [sdkHandler] = mockServer.listeners('request');
    mockServer.removeAllListeners('request');
    const router = { staticRoutes: new Map(), postRoutes: new Map() };
    mainModule.attachRouterHttpHandler(mockServer, {
      router,
      uiToken: UI_TOKEN,
      fallbackHandler: sdkHandler,
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const sdkPort = mockServer.address().port;
    const sdkBase = `http://127.0.0.1:${sdkPort}`;
    try {
      const csrfFallback = await fetch(
        `${sdkBase}/_sidecar/ping?token=${encodeURIComponent(UI_TOKEN)}`,
        {
          method: 'POST',
          headers: { Origin: 'https://example.invalid', 'Sec-Fetch-Site': 'cross-site' },
        },
      );
      assert.equal(csrfFallback.status, 403);
      assert.equal(fallbackHits, 0);

      const queryFallback = await fetch(
        `${sdkBase}/_sidecar/ping?token=${encodeURIComponent(UI_TOKEN)}`,
        {
          method: 'POST',
          headers: { Origin: sdkBase },
        },
      );
      assert.equal(queryFallback.status, 200);
      assert.equal(fallbackHits, 1);
    } finally {
      await new Promise((resolve) => mockServer.close(() => resolve()));
    }
  });

  test('rejects non-loopback Host header (DNS rebinding) on POST /api/* and GET /preload.js with 403', async () => {
    const sendWithHost = (reqPath, method, hostHeader, extraHeaders = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: reqPath,
            method,
            headers: {
              Host: hostHeader,
              ...extraHeaders,
            },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode, body }));
          },
        );
        req.on('error', reject);
        if (method === 'POST') {
          req.end(JSON.stringify({ workspaceUris: [] }));
        } else {
          req.end();
        }
      });

    const rebindApi = await sendWithHost('/api/context', 'POST', `attacker.invalid:${port}`, {
      'X-Sidecar-Token': UI_TOKEN,
      'Content-Type': 'application/json',
    });
    assert.equal(rebindApi.status, 403);

    const wrongPortApi = await sendWithHost('/api/context', 'POST', `127.0.0.1:${port + 1}`, {
      'X-Sidecar-Token': UI_TOKEN,
      'Content-Type': 'application/json',
    });
    assert.equal(wrongPortApi.status, 403);

    const rebindPreload = await sendWithHost('/preload.js', 'GET', `attacker.invalid:${port}`);
    assert.equal(rebindPreload.status, 403);
    assert.doesNotMatch(rebindPreload.body, new RegExp(UI_TOKEN));

    const validLocalhostApi = await sendWithHost('/api/context', 'POST', `localhost:${port}`, {
      Origin: `http://localhost:${port}`,
      'X-Sidecar-Token': UI_TOKEN,
      'Content-Type': 'application/json',
    });
    assert.equal(validLocalhostApi.status, 200);
  });

  test('attachRouterHttpHandler resolves port from socket.localPort or explicit port when server.address() is null', async () => {
    const router = {
      staticRoutes: new Map(),
      postRoutes: new Map([
        [
          '/api/context',
          async () => ({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          }),
        ],
      ]),
    };

    const mockServer = http.createServer();
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const livePort = mockServer.address().port;
    // Simulate server.address() being unavailable at request time
    mockServer.address = () => null;
    mainModule.attachRouterHttpHandler(mockServer, {
      router,
      uiToken: UI_TOKEN,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${livePort}/api/context`, {
        method: 'POST',
        headers: {
          Origin: `http://127.0.0.1:${livePort}`,
          'X-Sidecar-Token': UI_TOKEN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workspaceUris: [] }),
      });
      assert.equal(res.status, 200);
    } finally {
      await new Promise((resolve) => mockServer.close(() => resolve()));
    }
  });

  test('rejects missing/empty uiToken in createStandaloneServer while attachRouterHttpHandler fails closed with 401 without throwing', async () => {
    const dummyRouter = {
      staticRoutes: new Map([
        [
          '/health',
          () => ({
            status: 200,
            contentType: 'text/plain; charset=utf-8',
            body: 'ok',
          }),
        ],
      ]),
      postRoutes: new Map([
        [
          '/api/context',
          async () => ({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          }),
        ],
      ]),
    };

    for (const invalidToken of [undefined, '', null, 123]) {
      await assert.rejects(
        () => createStandaloneServer({ router: dummyRouter, uiToken: invalidToken, port: 0 }),
        /non-empty uiToken/i,
      );
    }

    const mockServer = http.createServer();
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const livePort = mockServer.address().port;
    assert.doesNotThrow(() =>
      mainModule.attachRouterHttpHandler(mockServer, {
        router: dummyRouter,
        uiToken: '',
      }),
    );
    try {
      const getRes = await fetch(`http://127.0.0.1:${livePort}/health`);
      assert.equal(getRes.status, 200);

      const postNoHeader = await fetch(`http://127.0.0.1:${livePort}/api/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(postNoHeader.status, 401);

      const postWithHeader = await fetch(`http://127.0.0.1:${livePort}/api/context`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sidecar-Token': 'any-token',
        },
        body: JSON.stringify({}),
      });
      assert.equal(postWithHeader.status, 401);
    } finally {
      await new Promise((resolve) => mockServer.close(() => resolve()));
    }
  });

  test('standalone server enforces loopback origin guard while host mode disables it with token and content-type checks intact', async () => {
    // Standalone server (default enforceLoopbackGuard: true) rejects plugin:// origin with 403.
    const standalonePluginRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: {
        Origin: 'plugin://agy-review-board',
        'Sec-Fetch-Site': 'same-origin',
        'X-Sidecar-Token': UI_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(standalonePluginRes.status, 403);

    // Host mode (enforceLoopbackGuard: false) permits embedded/proxied origins with valid auth
    // while keeping header-only X-Sidecar-Token (401) and JSON Content-Type (415) checks intact.
    let fallbackHits = 0;
    const mockServer = http.createServer((req, res) => {
      fallbackHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    const [sdkHandler] = mockServer.listeners('request');
    mockServer.removeAllListeners('request');
    const router = {
      staticRoutes: new Map(),
      postRoutes: new Map([
        [
          '/api/context',
          async () => ({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          }),
        ],
      ]),
    };
    mainModule.attachRouterHttpHandler(mockServer, {
      router,
      uiToken: UI_TOKEN,
      enforceLoopbackGuard: false,
      fallbackHandler: sdkHandler,
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const sdkBase = `http://127.0.0.1:${mockServer.address().port}`;
    try {
      for (const headers of [
        { Origin: 'plugin://agy-review-board', 'Sec-Fetch-Site': 'same-origin' },
        { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
        { Origin: 'https://gateway.example', 'Sec-Fetch-Site': 'cross-site' },
      ]) {
        const res = await fetch(`${sdkBase}/api/context`, {
          method: 'POST',
          headers: {
            ...headers,
            'X-Sidecar-Token': UI_TOKEN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceUris: [] }),
        });
        assert.equal(res.status, 200, `expected 200 for Origin=${headers.Origin}`);
      }

      const fallbackRes = await fetch(`${sdkBase}/_sidecar/ping`, {
        method: 'POST',
        headers: {
          Origin: 'null',
          'X-Sidecar-Token': UI_TOKEN,
        },
      });
      assert.equal(fallbackRes.status, 200);
      assert.equal(fallbackHits, 1);

      const missingTokenRes = await fetch(`${sdkBase}/api/context`, {
        method: 'POST',
        headers: {
          Origin: 'plugin://agy-review-board',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workspaceUris: [] }),
      });
      assert.equal(missingTokenRes.status, 401);

      const queryOnlyRes = await fetch(
        `${sdkBase}/api/context?token=${encodeURIComponent(UI_TOKEN)}`,
        {
          method: 'POST',
          headers: {
            Origin: 'plugin://agy-review-board',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceUris: [] }),
        },
      );
      assert.equal(queryOnlyRes.status, 401);

      const textPlainRes = await fetch(`${sdkBase}/api/context`, {
        method: 'POST',
        headers: {
          Origin: 'plugin://agy-review-board',
          'X-Sidecar-Token': UI_TOKEN,
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify({ workspaceUris: [] }),
      });
      assert.equal(textPlainRes.status, 415);
    } finally {
      await new Promise((resolve) => mockServer.close(() => resolve()));
    }
  });
});

describe('Task 6: per-turn endpoints and stateDir SSE sync', () => {
  const UI_TOKEN = 'test-turn-ui-token-12345';
  const CONV_ID = '11111111-2222-3333-4444-555555555555';
  const tmpRoots = [];
  let appDataDir;

  before(() => {
    appDataDir = makeTempDir('agy-router-turns-appdata-');
    tmpRoots.push(appDataDir);
  });

  after(() => {
    for (const dir of tmpRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Task 6: snapshot returns turns[] summaries without overlays and turns: [] when dataDir is omitted', async () => {
    const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
    const turnDataDir = makeTempDir('agy-router-turns-nodir-');
    const turnRepoDir = makeTempDir('agy-router-turns-repo-');
    tmpRoots.push(turnDataDir, turnRepoDir);
    const realTurnRepo = fs.realpathSync(turnRepoDir);
    initFixtureRepo(realTurnRepo);

    const turnStore = createTurnStore(turnDataDir);
    const beforeCap = await captureRepoState(realTurnRepo, turnDataDir);
    fs.writeFileSync(path.join(realTurnRepo, 'turn-note.txt'), 'turn 1 content\n', 'utf8');
    const afterCap = await captureRepoState(realTurnRepo, turnDataDir);
    const diff = await reconcileSnapshotDiff(realTurnRepo, beforeCap.state, afterCap.state);
    await turnStore.appendTurn(realTurnRepo, afterCap.branch, {
      conversationId: CONV_ID,
      prompt: 'Add turn note',
      startedAt: nowIso(-5_000),
      endedAt: nowIso(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: beforeCap.state,
      afterState: afterCap.state,
      files: diff.files,
    });

    const swarm = createSwarmWatcher({ appDataDir });
    const withDataState = createStateStore(turnDataDir);
    const routerWithData = createReviewRouter({
      env,
      git,
      swarm,
      state: withDataState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: turnDataDir,
    });
    const srvWithData = await createStandaloneServer({
      router: routerWithData,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const urlWithData = `http://127.0.0.1:${srvWithData.address().port}`;

    const routerNoData = createReviewRouter({
      env,
      git,
      swarm,
      state: withDataState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
    });
    const srvNoData = await createStandaloneServer({
      router: routerNoData,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const urlNoData = `http://127.0.0.1:${srvNoData.address().port}`;

    try {
      await postJson(
        urlWithData,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTurnRepo}`] },
        UI_TOKEN,
      );
      const snap = await postJson(
        urlWithData,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realTurnRepo },
        UI_TOKEN,
      );
      assert.equal(snap.status, 200);
      assert.equal(Array.isArray(snap.json.turns), true);
      assert.equal(snap.json.turns.length, 1);
      assert.equal(snap.json.turns[0].turnId, 'turn-1');
      assert.equal(snap.json.turns[0].prompt, 'Add turn note');
      assert.equal(snap.json.turns[0].changedFileCount, 1);
      assert.equal(snap.json.turns[0].hasImages, false);
      assert.equal(Object.hasOwn(snap.json.turns[0], 'beforeState'), false);
      assert.equal(Object.hasOwn(snap.json.turns[0], 'afterState'), false);

      await postJson(
        urlNoData,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTurnRepo}`] },
        UI_TOKEN,
      );
      const snapNoData = await postJson(
        urlNoData,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realTurnRepo },
        UI_TOKEN,
      );
      assert.equal(snapNoData.status, 200);
      assert.deepEqual(snapNoData.json.turns, []);

      const missingTurnFiles = await postJson(
        urlNoData,
        '/api/review/turn-files',
        { conversationId: CONV_ID, repoRoot: realTurnRepo, turnId: 'turn-1', mode: 'turn' },
        UI_TOKEN,
      );
      assert.equal(missingTurnFiles.status, 404);
    } finally {
      routerWithData.close();
      routerNoData.close();
      await new Promise((resolve) => srvWithData.close(resolve));
      await new Promise((resolve) => srvNoData.close(resolve));
    }
  });

  test('Task 3: snapshot coerces null and missing turn.prompt values to empty string', async () => {
    const turnDataDir = makeTempDir('agy-router-nullprompt-data-');
    const turnRepoDir = makeTempDir('agy-router-nullprompt-repo-');
    tmpRoots.push(turnDataDir, turnRepoDir);
    const realTurnRepo = fs.realpathSync(turnRepoDir);
    initFixtureRepo(realTurnRepo);

    const cap = await captureRepoState(realTurnRepo, turnDataDir);
    const stateDir = getBranchStateDir(turnDataDir, realTurnRepo, cap.branch);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'turns.json'),
      JSON.stringify({
        version: 1,
        repoRoot: realTurnRepo,
        branch: cap.branch,
        turns: [
          {
            turnId: 'turn-null',
            index: 1,
            conversationId: CONV_ID,
            prompt: null,
            startedAt: '2026-12-29T19:00:00Z',
            endedAt: '2026-12-29T19:01:00Z',
            terminationReason: 'NO_TOOL_CALL',
            roundId: null,
            files: [],
          },
          {
            turnId: 'turn-missing',
            index: 2,
            conversationId: CONV_ID,
            startedAt: '2026-12-29T19:02:00Z',
            endedAt: '2026-12-29T19:03:00Z',
            terminationReason: 'NO_TOOL_CALL',
            roundId: null,
            files: [],
          },
        ],
      }),
      'utf8',
    );

    const swarm = createSwarmWatcher({ appDataDir });
    const stateStore = createStateStore(turnDataDir);
    const router = createReviewRouter({
      env,
      git,
      swarm,
      state: stateStore,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: turnDataDir,
    });
    const srv = await createStandaloneServer({
      router,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTurnRepo}`] },
        UI_TOKEN,
      );
      const snap = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realTurnRepo },
        UI_TOKEN,
      );
      assert.equal(snap.status, 200);
      assert.equal(snap.json.turns.length, 2);
      assert.equal(snap.json.turns[0].prompt, '');
      assert.equal(snap.json.turns[1].prompt, '');
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 6: /api/review/turn-files returns reconciled turn/since files, expiredHead, 400 and 404', async () => {
    const turnDataDir = makeTempDir('agy-router-turnfiles-data-');
    const turnRepoDir = makeTempDir('agy-router-turnfiles-repo-');
    tmpRoots.push(turnDataDir, turnRepoDir);
    const realTurnRepo = fs.realpathSync(turnRepoDir);
    initFixtureRepo(realTurnRepo);

    const turnStore = createTurnStore(turnDataDir);
    const beforeCap = await captureRepoState(realTurnRepo, turnDataDir);
    fs.writeFileSync(path.join(realTurnRepo, 'feature.txt'), 'line 1\nline 2\n', 'utf8');
    const afterCap = await captureRepoState(realTurnRepo, turnDataDir);
    const diff = await reconcileSnapshotDiff(realTurnRepo, beforeCap.state, afterCap.state);
    await turnStore.appendTurn(realTurnRepo, afterCap.branch, {
      conversationId: CONV_ID,
      prompt: 'Create feature.txt',
      startedAt: new Date(Date.now() - 4_000).toISOString(),
      endedAt: new Date().toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: beforeCap.state,
      afterState: afterCap.state,
      files: diff.files,
    });

    // Also append a turn with a pruned/nonexistent headSha to verify expiredHead reporting.
    await turnStore.appendTurn(realTurnRepo, afterCap.branch, {
      conversationId: CONV_ID,
      prompt: 'Expired head turn',
      startedAt: new Date(Date.now() - 2_000).toISOString(),
      endedAt: new Date().toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: { headSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', overlays: {} },
      afterState: afterCap.state,
      files: [],
    });

    // Edit working tree AFTER turn-1 for mode: 'since'.
    fs.writeFileSync(path.join(realTurnRepo, 'since-extra.txt'), 'after turn\n', 'utf8');

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(turnDataDir),
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: turnDataDir,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTurnRepo}`] },
        UI_TOKEN,
      );

      const turnModeRes = await postJson(
        url,
        '/api/review/turn-files',
        { conversationId: CONV_ID, repoRoot: realTurnRepo, turnId: 'turn-1', mode: 'turn' },
        UI_TOKEN,
      );
      assert.equal(turnModeRes.status, 200);
      assert.equal(turnModeRes.json.turnId, 'turn-1');
      assert.equal(turnModeRes.json.mode, 'turn');
      assert.equal(turnModeRes.json.isLiveRightSide, false);
      assert.equal(turnModeRes.json.expiredHead, false);
      assert.equal(turnModeRes.json.totalAdditions, 2);
      assert.equal(turnModeRes.json.totalDeletions, 0);
      assert.deepEqual(
        turnModeRes.json.files.map((f) => f.path),
        ['feature.txt'],
      );

      const sinceModeRes = await postJson(
        url,
        '/api/review/turn-files',
        { conversationId: CONV_ID, repoRoot: realTurnRepo, turnId: 'turn-1', mode: 'since' },
        UI_TOKEN,
      );
      assert.equal(sinceModeRes.status, 200);
      assert.equal(sinceModeRes.json.mode, 'since');
      assert.equal(sinceModeRes.json.isLiveRightSide, true);
      assert.equal(sinceModeRes.json.expiredHead, false);
      assert.deepEqual(
        sinceModeRes.json.files.map((f) => f.path),
        ['since-extra.txt'],
      );

      const expiredRes = await postJson(
        url,
        '/api/review/turn-files',
        { conversationId: CONV_ID, repoRoot: realTurnRepo, turnId: 'turn-2', mode: 'turn' },
        UI_TOKEN,
      );
      assert.equal(expiredRes.status, 200);
      assert.equal(expiredRes.json.expiredHead, true);

      const badMode = await postJson(
        url,
        '/api/review/turn-files',
        { conversationId: CONV_ID, repoRoot: realTurnRepo, turnId: 'turn-1', mode: 'bogus' },
        UI_TOKEN,
      );
      assert.equal(badMode.status, 400);

      const missingTurn = await postJson(
        url,
        '/api/review/turn-files',
        { conversationId: CONV_ID, repoRoot: realTurnRepo, turnId: 'turn-999', mode: 'turn' },
        UI_TOKEN,
      );
      assert.equal(missingTurn.status, 404);
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 6: file-diff, file-diffs, and file-blob serve historical turn patches and untracked PNG blobs with baseSha: null', async () => {
    const turnDataDir = makeTempDir('agy-router-turnblob-data-');
    const turnRepoDir = makeTempDir('agy-router-turnblob-repo-');
    tmpRoots.push(turnDataDir, turnRepoDir);
    const realTurnRepo = fs.realpathSync(turnRepoDir);
    initFixtureRepo(realTurnRepo);

    const pngV1 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const pngV2 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c63f80f00000101010018dd8db40000000049454e44ae426082',
      'hex',
    );

    const imgPath = path.join(realTurnRepo, 'preview.png');
    fs.writeFileSync(imgPath, pngV1);
    fs.writeFileSync(path.join(realTurnRepo, 'notes.txt'), 'v1\n', 'utf8');

    const turnStore = createTurnStore(turnDataDir);
    const beforeCap = await captureRepoState(realTurnRepo, turnDataDir);

    fs.writeFileSync(imgPath, pngV2);
    fs.writeFileSync(path.join(realTurnRepo, 'notes.txt'), 'v2\n', 'utf8');
    const afterCap = await captureRepoState(realTurnRepo, turnDataDir);
    const diff = await reconcileSnapshotDiff(realTurnRepo, beforeCap.state, afterCap.state);
    await turnStore.appendTurn(realTurnRepo, afterCap.branch, {
      conversationId: CONV_ID,
      prompt: 'Update preview.png and notes.txt',
      startedAt: new Date(Date.now() - 3_000).toISOString(),
      endedAt: new Date().toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: beforeCap.state,
      afterState: afterCap.state,
      files: diff.files,
    });

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(turnDataDir),
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: turnDataDir,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTurnRepo}`] },
        UI_TOKEN,
      );

      // Single file-diff without explicit branch
      const singleDiff = await postJson(
        url,
        '/api/review/file-diff',
        {
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          filePath: 'notes.txt',
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
        },
        UI_TOKEN,
      );
      assert.equal(singleDiff.status, 200);
      assert.match(singleDiff.json.patch, /-v1/);
      assert.match(singleDiff.json.patch, /\+v2/);
      assert.equal(singleDiff.json.worktreePath, null);

      // Batch file-diffs with explicit branch
      const batchDiff = await postJson(
        url,
        '/api/review/file-diffs',
        {
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          branch: 'feat/review',
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
          files: [{ key: 'notes', filePath: 'notes.txt' }],
        },
        UI_TOKEN,
      );
      assert.equal(batchDiff.status, 200);
      assert.match(batchDiff.json.diffs.notes.patch, /-v1/);
      assert.match(batchDiff.json.diffs.notes.patch, /\+v2/);

      // Untracked PNG blob: old (v1) and new (v2) with explicit branch and without branch
      const oldBlobRes = await fetch(`${url}/api/review/file-blob`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          branch: 'feat/review',
          filePath: 'preview.png',
          side: 'old',
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
        }),
      });
      assert.equal(oldBlobRes.status, 200);
      assert.equal(oldBlobRes.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await oldBlobRes.arrayBuffer()), pngV1);

      const newBlobRes = await fetch(`${url}/api/review/file-blob`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          filePath: 'preview.png',
          side: 'new',
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
        }),
      });
      assert.equal(newBlobRes.status, 200);
      assert.equal(newBlobRes.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await newBlobRes.arrayBuffer()), pngV2);

      // Reject non-empty worktreePath with HTTP 400 on all turn-scoped endpoints
      const wtSingleRes = await postJson(
        url,
        '/api/review/file-diff',
        {
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          filePath: 'notes.txt',
          worktreePath: '/tmp/some-worktree',
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
        },
        UI_TOKEN,
      );
      assert.equal(wtSingleRes.status, 400);

      const wtBatchRes = await postJson(
        url,
        '/api/review/file-diffs',
        {
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
          files: [{ key: 'notes', filePath: 'notes.txt', worktreePath: '/tmp/some-worktree' }],
        },
        UI_TOKEN,
      );
      assert.equal(wtBatchRes.status, 400);

      const wtBlobRes = await fetch(`${url}/api/review/file-blob`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          filePath: 'preview.png',
          worktreePath: '/tmp/some-worktree',
          side: 'new',
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
        }),
      });
      assert.equal(wtBlobRes.status, 400);

      // Pruned overlay blob returns 410 BLOB_EXPIRED
      const prunedBlobHash = afterCap.state.overlays['preview.png'].sha256;
      const prunedBlobFile = path.join(
        turnDataDir,
        'blobs',
        prunedBlobHash.slice(0, 2),
        prunedBlobHash,
      );
      fs.rmSync(prunedBlobFile, { force: true });
      const expiredBlobRes = await fetch(`${url}/api/review/file-blob`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          filePath: 'preview.png',
          side: 'new',
          baseSha: null,
          turnId: 'turn-1',
          turnMode: 'turn',
        }),
      });
      assert.equal(expiredBlobRes.status, 410);
      const expiredBlobJson = await expiredBlobRes.json();
      assert.equal(expiredBlobJson.code, 'BLOB_EXPIRED');

      // Pruned headSha returns 410 BLOB_EXPIRED
      await turnStore.appendTurn(realTurnRepo, afterCap.branch, {
        conversationId: CONV_ID,
        prompt: 'Turn with pruned headSha',
        startedAt: new Date(Date.now() - 2_000).toISOString(),
        endedAt: new Date().toISOString(),
        terminationReason: 'NO_TOOL_CALL',
        roundId: null,
        beforeState: { headSha: 'f'.repeat(40), overlays: {} },
        afterState: { headSha: 'f'.repeat(40), overlays: {} },
        files: [],
      });
      const expiredHeadRes = await fetch(`${url}/api/review/file-blob`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({
          conversationId: CONV_ID,
          repoRoot: realTurnRepo,
          filePath: 'preview.png',
          side: 'old',
          baseSha: null,
          turnId: 'turn-2',
          turnMode: 'turn',
        }),
      });
      assert.equal(expiredHeadRes.status, 410);
      const expiredHeadJson = await expiredHeadRes.json();
      assert.equal(expiredHeadJson.code, 'BLOB_EXPIRED');
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 6: /api/review/stream pushes updated snapshot when turns.json is written into stateDir', async () => {
    const turnDataDir = makeTempDir('agy-router-turns-sse-data-');
    const turnRepoDir = makeTempDir('agy-router-turns-sse-repo-');
    tmpRoots.push(turnDataDir, turnRepoDir);
    const realTurnRepo = fs.realpathSync(turnRepoDir);
    initFixtureRepo(realTurnRepo);

    const expectedStateDir = getBranchStateDir(turnDataDir, realTurnRepo, 'feat/review');
    let recordedStateDir = null;
    const realHub = createChangeHub();
    const wrappedHub = {
      ...realHub,
      subscribe(targets, onEvent) {
        recordedStateDir = targets.stateDir ?? null;
        const inner = realHub.subscribe(targets, onEvent);
        return {
          ...inner,
          updateTargets(patch) {
            if (Object.hasOwn(patch, 'stateDir')) {
              recordedStateDir = patch.stateDir;
            }
            return inner.updateTargets(patch);
          },
        };
      },
    };

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(turnDataDir),
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: turnDataDir,
      changeHub: wrappedHub,
      sseKeepaliveMs: 60_000,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    const abortCtrl = new AbortController();

    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTurnRepo}`] },
        UI_TOKEN,
      );

      const streamRes = await fetch(`${url}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: CONV_ID, repoRoot: realTurnRepo }),
        signal: abortCtrl.signal,
      });
      assert.equal(streamRes.status, 200);

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const nextSnapshotEvent = async () => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const splitIdx = buffer.indexOf('\n\n');
          if (splitIdx !== -1) {
            const chunk = buffer.slice(0, splitIdx);
            buffer = buffer.slice(splitIdx + 2);
            const lines = chunk.split('\n');
            const eventLine = lines.find((l) => l.startsWith('event: '));
            const dataLine = lines.find((l) => l.startsWith('data: '));
            if (eventLine?.slice(7).trim() === 'snapshot' && dataLine) {
              return JSON.parse(dataLine.slice(6));
            }
            continue;
          }
          const { value, done } = await reader.read();
          if (done) throw new Error('SSE stream ended unexpectedly');
          buffer += decoder.decode(value, { stream: true });
        }
        throw new Error('Timed out waiting for SSE snapshot event');
      };

      const first = await nextSnapshotEvent();
      assert.deepEqual(first.turns, []);
      assert.equal(recordedStateDir, expectedStateDir);

      // Write turns.json into stateDir (which did not exist before stream subscribed).
      const turnStore = createTurnStore(turnDataDir);
      const beforeCap = await captureRepoState(realTurnRepo, turnDataDir);
      fs.writeFileSync(path.join(realTurnRepo, 'sse-turn.txt'), 'live sse\n', 'utf8');
      const afterCap = await captureRepoState(realTurnRepo, turnDataDir);
      const diff = await reconcileSnapshotDiff(realTurnRepo, beforeCap.state, afterCap.state);
      await turnStore.appendTurn(realTurnRepo, afterCap.branch, {
        conversationId: CONV_ID,
        prompt: 'Live SSE turn',
        startedAt: new Date(Date.now() - 2_000).toISOString(),
        endedAt: new Date().toISOString(),
        terminationReason: 'NO_TOOL_CALL',
        roundId: null,
        beforeState: beforeCap.state,
        afterState: afterCap.state,
        files: diff.files,
      });

      const second = await nextSnapshotEvent();
      assert.equal(second.turns.length, 1);
      assert.equal(second.turns[0].turnId, 'turn-1');
      assert.equal(second.turns[0].prompt, 'Live SSE turn');
    } finally {
      abortCtrl.abort();
      router.close();
      realHub.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 3: triage, bulk triage, context-file, snapshot contextFiles, launcher counts, and send round gate', async () => {
    const tDataDir = makeTempDir('agy-router-t3-data-');
    const tRepoDir = makeTempDir('agy-router-t3-repo-');
    tmpRoots.push(tDataDir, tRepoDir);
    const realTRepo = fs.realpathSync(tRepoDir);
    initFixtureRepo(realTRepo);

    // Commit untouched binary file and oversized (>1 MiB) file on main/feat so they stay outside diff
    runGitSync(realTRepo, ['checkout', 'main']);
    fs.writeFileSync(path.join(realTRepo, 'outside.bin'), Buffer.from([0x61, 0x00, 0x62, 0x63]));
    fs.writeFileSync(path.join(realTRepo, 'huge.txt'), 'a'.repeat(1024 * 1024 + 64), 'utf8');
    runGitSync(realTRepo, ['add', 'outside.bin', 'huge.txt']);
    runGitSync(realTRepo, ['commit', '-m', 'chore: add outside binary and huge fixture files']);
    runGitSync(realTRepo, ['checkout', 'feat/review']);
    runGitSync(realTRepo, ['rebase', 'main']);

    const localState = createStateStore(tDataDir);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: localState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tDataDir,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      // Check !activeRepo fallbacks before registering any workspace
      const noRepoSummaryRes = await postJson(url, '/api/launcher/summary', {}, UI_TOKEN);
      assert.equal(noRepoSummaryRes.status, 200);
      assert.equal(noRepoSummaryRes.json.unresolvedCommentCount, 0);
      assert.equal(noRepoSummaryRes.json.proposedCommentCount, 0);

      const noRepoSnapshotRes = await postJson(url, '/api/review/snapshot', {}, UI_TOKEN);
      assert.equal(noRepoSnapshotRes.status, 200);
      assert.deepEqual(noRepoSnapshotRes.json.contextFiles, []);

      // Register repo
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTRepo}`] },
        UI_TOKEN,
      );

      // Seed findings via store
      const imported = await localState.importFindings(realTRepo, 'feat/review', {
        source: 'software-review',
        findings: [
          {
            filePath: 'plan-file.txt',
            lineNumber: 1,
            severity: 'critical',
            body: 'Critical finding in diff',
          },
          {
            filePath: 'README.md',
            lineNumber: 1,
            severity: 'warning',
            body: 'Warning outside diff',
          },
          {
            filePath: 'gone.txt',
            lineNumber: 1,
            severity: 'note',
            body: 'Missing file finding',
          },
          {
            filePath: 'outside.bin',
            lineNumber: 0,
            severity: 'note',
            body: 'Binary outside diff',
          },
        ],
      });
      const blastImported = await localState.importFindings(realTRepo, 'feat/review', {
        source: 'blast-radius',
        findings: [
          {
            filePath: 'README.md',
            lineNumber: 1,
            severity: 'critical',
            body: 'Blast critical outside diff',
          },
        ],
      });

      const [criticalId, warningId] = imported.commentIds;
      const [blastId] = blastImported.commentIds;

      // Add a human comment and an agent reply on it
      const humanComment = await localState.addComment(realTRepo, 'feat/review', {
        filePath: 'plan-file.txt',
        side: 'additions',
        lineNumber: 1,
        body: 'Human review comment',
      });
      await localState.replyToComment(realTRepo, 'feat/review', humanComment.id, {
        body: 'Agent note on human comment',
      });

      // Launcher summary counts exclude proposed/dismissed/replies from unresolvedCommentCount
      const summaryRes = await postJson(
        url,
        '/api/launcher/summary',
        { conversationId: CONV_ID, repoRoot: realTRepo },
        UI_TOKEN,
      );
      assert.equal(summaryRes.status, 200);
      assert.equal(summaryRes.json.unresolvedCommentCount, 1);
      assert.equal(summaryRes.json.proposedCommentCount, 5);

      // Snapshot includes contextFiles for unique non-diff commented files
      const snapRes = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realTRepo },
        UI_TOKEN,
      );
      assert.equal(snapRes.status, 200);
      assert.ok(Array.isArray(snapRes.json.contextFiles));
      const readmeCtx = snapRes.json.contextFiles.find((cf) => cf.path === 'README.md');
      assert.equal(readmeCtx?.exists, true);
      assert.equal(readmeCtx?.isBinary, false);
      const goneCtx = snapRes.json.contextFiles.find((cf) => cf.path === 'gone.txt');
      assert.equal(goneCtx?.exists, false);
      const binCtx = snapRes.json.contextFiles.find((cf) => cf.path === 'outside.bin');
      assert.equal(binCtx?.exists, true);
      assert.equal(binCtx?.isBinary, true);

      // POST /api/review/context-file checks
      const validCtxRes = await postJson(
        url,
        '/api/review/context-file',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          filePath: 'README.md',
        },
        UI_TOKEN,
      );
      assert.equal(validCtxRes.status, 200);
      assert.equal(validCtxRes.json.path, 'README.md');
      assert.equal(validCtxRes.json.contents, 'base line\n');
      assert.equal(validCtxRes.json.missing, false);
      assert.equal(validCtxRes.json.isBinary, false);
      assert.equal(validCtxRes.json.truncated, false);

      const missingCtxRes = await postJson(
        url,
        '/api/review/context-file',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          filePath: 'gone.txt',
        },
        UI_TOKEN,
      );
      assert.equal(missingCtxRes.status, 200);
      assert.equal(missingCtxRes.json.missing, true);
      assert.equal(missingCtxRes.json.contents, null);

      const binaryCtxRes = await postJson(
        url,
        '/api/review/context-file',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          filePath: 'outside.bin',
        },
        UI_TOKEN,
      );
      assert.equal(binaryCtxRes.status, 200);
      assert.equal(binaryCtxRes.json.isBinary, true);
      assert.equal(binaryCtxRes.json.contents, null);

      const hugeCtxRes = await postJson(
        url,
        '/api/review/context-file',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          filePath: 'huge.txt',
        },
        UI_TOKEN,
      );
      assert.equal(hugeCtxRes.status, 200);
      assert.equal(hugeCtxRes.json.truncated, true);
      assert.equal(hugeCtxRes.json.contents, null);

      const traversalRes = await postJson(
        url,
        '/api/review/context-file',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          filePath: '../secret.txt',
        },
        UI_TOKEN,
      );
      assert.equal(traversalRes.status, 403);

      const absPathRes = await postJson(
        url,
        '/api/review/context-file',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          filePath: path.join(realTRepo, 'README.md'),
        },
        UI_TOKEN,
      );
      assert.equal(absPathRes.status, 403);

      // Sending a proposed comment ID fails with 400 INVALID_ROUND_COMMENTS
      const rejectedSendRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          mode: 'copy',
          commentIds: [criticalId],
        },
        UI_TOKEN,
      );
      assert.equal(rejectedSendRes.status, 400);

      // Single triage: edit & approve warningId (outside diff)
      const approveRes = await postJson(
        url,
        '/api/review/comments/triage',
        {
          repoRoot: realTRepo,
          branch: 'feat/review',
          id: warningId,
          action: 'approve',
          body: 'Approved warning outside diff',
        },
        UI_TOKEN,
      );
      assert.equal(approveRes.status, 200);
      assert.equal(approveRes.json.comment.triageStatus, 'approved');
      assert.equal(approveRes.json.comment.body, 'Approved warning outside diff');

      // Invalid triage action returns 400
      const badTriageRes = await postJson(
        url,
        '/api/review/comments/triage',
        { repoRoot: realTRepo, branch: 'feat/review', id: warningId, action: 'bogus' },
        UI_TOKEN,
      );
      assert.equal(badTriageRes.status, 400);

      // Bulk triage filtered by source + severity
      const bulkBothRes = await postJson(
        url,
        '/api/review/comments/triage-bulk',
        {
          repoRoot: realTRepo,
          branch: 'feat/review',
          action: 'dismiss',
          source: 'blast-radius',
          severity: 'critical',
        },
        UI_TOKEN,
      );
      assert.equal(bulkBothRes.status, 200);
      assert.equal(bulkBothRes.json.updatedCount, 1);
      assert.equal(bulkBothRes.json.comments[0].id, blastId);

      // Bulk triage filtered by severity only
      const bulkSevRes = await postJson(
        url,
        '/api/review/comments/triage-bulk',
        {
          repoRoot: realTRepo,
          branch: 'feat/review',
          action: 'approve',
          severity: 'critical',
        },
        UI_TOKEN,
      );
      assert.equal(bulkSevRes.status, 200);
      assert.equal(bulkSevRes.json.updatedCount, 1);
      assert.equal(bulkSevRes.json.comments[0].id, criticalId);

      // Bulk triage filtered by source only
      const bulkSrcRes = await postJson(
        url,
        '/api/review/comments/triage-bulk',
        {
          repoRoot: realTRepo,
          branch: 'feat/review',
          action: 'dismiss',
          source: 'software-review',
        },
        UI_TOKEN,
      );
      assert.equal(bulkSrcRes.status, 200);
      assert.equal(bulkSrcRes.json.updatedCount, 2);

      // Send review embeds (outside diff) for approved README.md comment
      const sendRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realTRepo,
          branch: 'feat/review',
          mode: 'copy',
          commentIds: [warningId, criticalId],
        },
        UI_TOKEN,
      );
      assert.equal(sendRes.status, 200);
      assert.match(sendRes.json.markdown, /\(outside diff\)/);
      assert.match(sendRes.json.markdown, /Approved warning outside diff/);
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 3: SSE /api/review/stream pushes external importFindings and ingests live round-N-result.json', async () => {
    const sseDataDir = makeTempDir('agy-router-t3-sse-data-');
    const sseRepoDir = makeTempDir('agy-router-t3-sse-repo-');
    tmpRoots.push(sseDataDir, sseRepoDir);
    const realSseRepo = fs.realpathSync(sseRepoDir);
    const { planSha, oneOffSha } = initFixtureRepo(realSseRepo);

    const sidecarState = createStateStore(sseDataDir);
    const externalState = createStateStore(sseDataDir);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: sidecarState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: sseDataDir,
      sseKeepaliveMs: 60_000,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    const abortCtrl = new AbortController();

    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realSseRepo}`] },
        UI_TOKEN,
      );

      // Create an open round so round-1-result.json can be ingested live
      const sendRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realSseRepo,
          branch: 'feat/review',
          mode: 'quick-fix',
        },
        UI_TOKEN,
      );
      assert.equal(sendRes.status, 200);
      assert.equal(sendRes.json.round.roundId, 'round-1');

      const streamRes = await fetch(`${url}/api/review/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
        body: JSON.stringify({ conversationId: CONV_ID, repoRoot: realSseRepo }),
        signal: abortCtrl.signal,
      });
      assert.equal(streamRes.status, 200);

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const nextSnapshotEvent = async () => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const splitIdx = buffer.indexOf('\n\n');
          if (splitIdx !== -1) {
            const chunk = buffer.slice(0, splitIdx);
            buffer = buffer.slice(splitIdx + 2);
            const lines = chunk.split('\n');
            const eventLine = lines.find((l) => l.startsWith('event: '));
            const dataLine = lines.find((l) => l.startsWith('data: '));
            if (eventLine?.slice(7).trim() === 'snapshot' && dataLine) {
              return JSON.parse(dataLine.slice(6));
            }
            continue;
          }
          const { value, done } = await reader.read();
          if (done) throw new Error('SSE stream ended unexpectedly');
          buffer += decoder.decode(value, { stream: true });
        }
        throw new Error('Timed out waiting for SSE snapshot event');
      };

      const first = await nextSnapshotEvent();
      assert.equal(first.comments.length, 0);
      assert.equal(first.rounds[0].status, 'open');

      // 1. External process writes proposed finding on outside-diff README.md
      await externalState.importFindings(realSseRepo, 'feat/review', {
        source: 'code-review',
        findings: [
          {
            filePath: 'README.md',
            lineNumber: 1,
            severity: 'suggestion',
            body: 'External MCP finding',
          },
        ],
      });

      const afterImport = await nextSnapshotEvent();
      assert.equal(afterImport.comments.length, 1);
      assert.equal(afterImport.comments[0].body, 'External MCP finding');
      assert.ok(
        afterImport.contextFiles.some((cf) => cf.path === 'README.md' && cf.exists === true),
        'expected SSE snapshot to recompute contextFiles for newly commented outside-diff file',
      );

      // 2. Live round-1-result.json written into reviewsDir triggers async ingestion
      const { repoHash, branchSlug } = env.normalizeRepoKey(realSseRepo, 'feat/review');
      const resultPath = path.join(
        sseDataDir,
        'reviews',
        repoHash,
        branchSlug,
        'round-1-result.json',
      );
      fs.mkdirSync(path.dirname(resultPath), { recursive: true });
      fs.writeFileSync(
        resultPath,
        JSON.stringify({
          roundId: 'round-1',
          conversationId: CONV_ID,
          outcome: 'completed',
          preReviewSha: planSha,
          postReviewSha: oneOffSha,
          reportedShas: [oneOffSha],
        }),
        'utf8',
      );

      const afterIngest = await nextSnapshotEvent();
      assert.equal(afterIngest.rounds[0].status, 'completed');
      assert.deepEqual(afterIngest.rounds[0].reportedShas, [oneOffSha]);
      assert.equal(fs.existsSync(resultPath), false, 'round-1-result.json should be unlinked');
    } finally {
      abortCtrl.abort();
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 3 (red): live dist/ reload serves updated index.html/assets, keeps snapshot during missing index.html, and updates uiBuildId', async () => {
    const liveDataDir = makeTempDir('agy-router-live-dist-data-');
    const liveRepoDir = makeTempDir('agy-router-live-dist-repo-');
    const liveDistDir = makeTempDir('agy-router-live-dist-');
    tmpRoots.push(liveDataDir, liveRepoDir, liveDistDir);
    const realLiveRepo = fs.realpathSync(liveRepoDir);
    initFixtureRepo(realLiveRepo);

    const assetsDir = path.join(liveDistDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const indexPath = path.join(liveDistDir, 'index.html');
    const oldHtml = '<!doctype html><html><body>v1</body></html>';
    fs.writeFileSync(indexPath, oldHtml, 'utf8');
    fs.writeFileSync(path.join(assetsDir, 'index-old.js'), 'console.log("v1");', 'utf8');

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(liveDataDir),
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: liveDataDir,
      distDir: liveDistDir,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realLiveRepo}`] },
        UI_TOKEN,
      );

      const initialHtmlRes = await fetch(`${url}/review`);
      assert.equal(initialHtmlRes.status, 200);
      assert.equal(await initialHtmlRes.text(), oldHtml);

      const snap1 = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLiveRepo },
        UI_TOKEN,
      );
      assert.equal(snap1.status, 200);
      assert.match(snap1.json.uiBuildId, /^[0-9a-f]{12}$/);

      // Mid-build delete keeps last valid snapshot instead of 404/500.
      fs.unlinkSync(indexPath);
      const midBuildHtmlRes = await fetch(`${url}/review`);
      assert.equal(midBuildHtmlRes.status, 200);
      assert.equal(await midBuildHtmlRes.text(), oldHtml);
      const snapMid = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLiveRepo, etag: snap1.json.etag },
        UI_TOKEN,
      );
      assert.equal(snapMid.status, 200);
      assert.equal(snapMid.json.unchanged, true);

      // Replace index.html and add a newly hashed asset.
      const newHtml = '<!doctype html><html><body>version-2-updated</body></html>';
      fs.writeFileSync(indexPath, newHtml, 'utf8');
      const nowPlus = new Date(Date.now() + 2000);
      fs.utimesSync(indexPath, nowPlus, nowPlus);
      fs.writeFileSync(path.join(assetsDir, 'index-new.js'), 'console.log("v2");', 'utf8');

      const newAssetRes = await fetch(`${url}/review/assets/index-new.js`);
      assert.equal(newAssetRes.status, 200);
      assert.equal(await newAssetRes.text(), 'console.log("v2");');

      const updatedHtmlRes = await fetch(`${url}/review`);
      assert.equal(updatedHtmlRes.status, 200);
      assert.equal(await updatedHtmlRes.text(), newHtml);

      const snap2 = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLiveRepo, etag: snap1.json.etag },
        UI_TOKEN,
      );
      assert.equal(snap2.status, 200);
      assert.equal(snap2.json.unchanged, false);
      assert.match(snap2.json.uiBuildId, /^[0-9a-f]{12}$/);
      assert.notEqual(snap2.json.uiBuildId, snap1.json.uiBuildId);
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 3 (red): coded HTTP 400 INVALID_ROUND_COMMENTS, sequential & concurrent 409 OPEN_ROUND_EXISTS', async () => {
    const errDataDir = makeTempDir('agy-router-err-codes-data-');
    const errRepoDir = makeTempDir('agy-router-err-codes-repo-');
    tmpRoots.push(errDataDir, errRepoDir);
    const realErrRepo = fs.realpathSync(errRepoDir);
    initFixtureRepo(realErrRepo);

    const errState = createStateStore(errDataDir);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: errState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: errDataDir,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realErrRepo}`] },
        UI_TOKEN,
      );

      // Ineligible commentIds -> 400 with code: 'INVALID_ROUND_COMMENTS'
      const invalidRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realErrRepo,
          branch: 'feat/review',
          mode: 'quick-fix',
          commentIds: ['non-existent-id'],
        },
        UI_TOKEN,
      );
      assert.equal(invalidRes.status, 400);
      assert.equal(invalidRes.json.code, 'INVALID_ROUND_COMMENTS');
      assert.ok(invalidRes.json.error);

      // Concurrent quick-fix sends -> exactly one 200 and one 409 with code: 'OPEN_ROUND_EXISTS'
      const [r1, r2] = await Promise.all([
        postJson(
          url,
          '/api/review/rounds/send',
          {
            conversationId: CONV_ID,
            repoRoot: realErrRepo,
            branch: 'feat/review',
            mode: 'quick-fix',
          },
          UI_TOKEN,
        ),
        postJson(
          url,
          '/api/review/rounds/send',
          {
            conversationId: CONV_ID,
            repoRoot: realErrRepo,
            branch: 'feat/review',
            mode: 'quick-fix',
          },
          UI_TOKEN,
        ),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);
      const conflict = r1.status === 409 ? r1 : r2;
      assert.equal(conflict.json.code, 'OPEN_ROUND_EXISTS');

      // Sequential send while open -> 409 with code: 'OPEN_ROUND_EXISTS'
      const seqConflict = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realErrRepo,
          branch: 'feat/review',
          mode: 'quick-fix',
        },
        UI_TOKEN,
      );
      assert.equal(seqConflict.status, 409);
      assert.equal(seqConflict.json.code, 'OPEN_ROUND_EXISTS');
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('Task 3 (red): orphaned child reply comments on non-diff files do not produce contextFiles entries', async () => {
    const ctxDataDir = makeTempDir('agy-router-orphan-ctx-data-');
    const ctxRepoDir = makeTempDir('agy-router-orphan-ctx-repo-');
    tmpRoots.push(ctxDataDir, ctxRepoDir);
    const realCtxRepo = fs.realpathSync(ctxRepoDir);
    initFixtureRepo(realCtxRepo);

    const ctxState = createStateStore(ctxDataDir);
    const { repoHash, branchSlug } = env.normalizeRepoKey(realCtxRepo, 'feat/review');
    const stateFile = path.join(ctxDataDir, 'state', repoHash, branchSlug, 'branch-state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        comments: [
          {
            id: 'reply-orphan-1',
            parentId: 'missing-parent-id',
            filePath: 'README.md',
            lineNumber: 1,
            side: 'additions',
            body: 'Orphaned reply on non-diff file',
            status: 'unresolved',
            author: 'human',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        rounds: [],
        viewed: {},
        provenance: {},
      }),
      'utf8',
    );

    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: ctxState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: ctxDataDir,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realCtxRepo}`] },
        UI_TOKEN,
      );
      const snap = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realCtxRepo },
        UI_TOKEN,
      );
      assert.equal(snap.status, 200);
      assert.deepEqual(snap.json.contextFiles, []);
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('diffEtag stays stable on comment and triage mutations, emits null without activeRepo, and changes on file edits or commits', async () => {
    const localDataDir = makeTempDir('agy-router-diffetag-data-');
    const localRepoDir = makeTempDir('agy-router-diffetag-repo-');
    tmpRoots.push(localDataDir, localRepoDir);
    const realLocalRepo = fs.realpathSync(localRepoDir);
    initFixtureRepo(realLocalRepo);

    const localState = createStateStore(localDataDir);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: localState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: localDataDir,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;

    try {
      // Without an activeRepo, diffEtag is null
      const noRepoSnap = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID },
        UI_TOKEN,
      );
      assert.equal(noRepoSnap.status, 200);
      assert.equal(noRepoSnap.json.activeRepo, null);
      assert.equal(noRepoSnap.json.diffEtag, null);

      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realLocalRepo}`] },
        UI_TOKEN,
      );

      const imported = await localState.importFindings(realLocalRepo, 'feat/review', {
        source: 'software-review',
        findings: [
          {
            filePath: 'plan-file.txt',
            lineNumber: 1,
            severity: 'warning',
            body: 'Proposed finding for triage',
          },
        ],
      });
      const [findingId] = imported.commentIds;

      const snap0 = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLocalRepo },
        UI_TOKEN,
      );
      assert.equal(snap0.status, 200);
      assert.equal(typeof snap0.json.diffEtag, 'string');
      assert.ok(snap0.json.diffEtag.length > 0);

      // Adding a comment changes etag while keeping diffEtag stable
      const addRes = await postJson(
        url,
        '/api/review/comments/add',
        {
          repoRoot: realLocalRepo,
          branch: 'feat/review',
          filePath: 'plan-file.txt',
          side: 'additions',
          lineNumber: 1,
          body: 'Review note',
        },
        UI_TOKEN,
      );
      assert.equal(addRes.status, 200);

      const snap1 = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLocalRepo },
        UI_TOKEN,
      );
      assert.equal(snap1.status, 200);
      assert.notEqual(snap1.json.etag, snap0.json.etag);
      assert.equal(snap1.json.diffEtag, snap0.json.diffEtag);

      // Triaging a finding changes etag while keeping diffEtag stable
      const triageRes = await postJson(
        url,
        '/api/review/comments/triage',
        {
          repoRoot: realLocalRepo,
          branch: 'feat/review',
          id: findingId,
          action: 'approve',
          body: 'Approved finding',
        },
        UI_TOKEN,
      );
      assert.equal(triageRes.status, 200);

      const snap2 = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLocalRepo },
        UI_TOKEN,
      );
      assert.equal(snap2.status, 200);
      assert.notEqual(snap2.json.etag, snap1.json.etag);
      assert.equal(snap2.json.diffEtag, snap0.json.diffEtag);

      // Editing a tracked file changes diffEtag
      fs.writeFileSync(path.join(realLocalRepo, 'plan-file.txt'), 'from plan\nedited\n', 'utf8');
      const snap3 = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLocalRepo },
        UI_TOKEN,
      );
      assert.equal(snap3.status, 200);
      assert.notEqual(snap3.json.diffEtag, snap0.json.diffEtag);
      assert.notEqual(snap3.json.etag, snap2.json.etag);

      // Committing changes (updating HEAD) changes diffEtag again
      runGitSync(realLocalRepo, ['add', 'plan-file.txt']);
      runGitSync(realLocalRepo, ['commit', '-m', 'chore: update plan file']);
      const snap4 = await postJson(
        url,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realLocalRepo },
        UI_TOKEN,
      );
      assert.equal(snap4.status, 200);
      assert.notEqual(snap4.json.diffEtag, snap3.json.diffEtag);
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('buildContextFilesSummary bounds probe concurrency to 8, coalesces concurrent snapshot builds, and preserves payloads/ETags', async () => {
    const ctxDataDir = makeTempDir('agy-router-ctx-probe-data-');
    const ctxRepoDir = makeTempDir('agy-router-ctx-probe-repo-');
    tmpRoots.push(ctxDataDir, ctxRepoDir);
    const realCtxRepo = fs.realpathSync(ctxRepoDir);

    runGitSync(realCtxRepo, ['init', '-b', 'main']);

    // Create 20 outside-diff files on main: 15 text (>8 KiB), 1 binary, 1 NUL-past-8 KiB,
    // 1 >1 MiB, 1 empty, 1 symlink — plus 1 missing file referenced by a comment.
    const extraPaths = [];
    for (let i = 0; i < 15; i += 1) {
      const rel = `extra-${String(i).padStart(2, '0')}.txt`;
      fs.writeFileSync(path.join(realCtxRepo, rel), `line ${i}\n`.repeat(2000), 'utf8');
      extraPaths.push(rel);
    }
    const binBuf = Buffer.alloc(16 * 1024, 0x41);
    binBuf[64] = 0x00;
    fs.writeFileSync(path.join(realCtxRepo, 'extra-bin.dat'), binBuf);
    extraPaths.push('extra-bin.dat');

    const nulLateBuf = Buffer.alloc(16 * 1024, 0x42);
    nulLateBuf[8192] = 0x00;
    fs.writeFileSync(path.join(realCtxRepo, 'extra-nul-late.txt'), nulLateBuf);
    extraPaths.push('extra-nul-late.txt');

    fs.writeFileSync(
      path.join(realCtxRepo, 'extra-oversized.txt'),
      Buffer.alloc(1024 * 1024 + 32, 0x63),
    );
    extraPaths.push('extra-oversized.txt');

    fs.writeFileSync(path.join(realCtxRepo, 'extra-empty.txt'), Buffer.alloc(0));
    extraPaths.push('extra-empty.txt');

    fs.symlinkSync('extra-00.txt', path.join(realCtxRepo, 'extra-link.txt'));
    extraPaths.push('extra-link.txt');

    runGitSync(realCtxRepo, ['add', '.']);
    runGitSync(realCtxRepo, ['commit', '-m', 'chore: base outside-diff files']);

    runGitSync(realCtxRepo, ['checkout', '-b', 'feat/review']);
    fs.writeFileSync(path.join(realCtxRepo, 'diff-file.txt'), 'changed on branch\n', 'utf8');
    runGitSync(realCtxRepo, ['add', 'diff-file.txt']);
    runGitSync(realCtxRepo, ['commit', '-m', 'feat: branch change']);

    extraPaths.push('extra-missing.txt');

    const ctxState = createStateStore(ctxDataDir);
    const { repoHash, branchSlug } = env.normalizeRepoKey(realCtxRepo, 'feat/review');
    const stateFile = path.join(ctxDataDir, 'state', repoHash, branchSlug, 'branch-state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        comments: extraPaths.map((filePath, idx) => ({
          id: `ctx-c-${idx}`,
          filePath,
          lineNumber: 1,
          side: 'additions',
          body: `Note on ${filePath}`,
          status: 'unresolved',
          author: 'human',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        })),
        rounds: [],
        viewed: {},
        provenance: {},
      }),
      'utf8',
    );

    // Part A: Measure bounded concurrency and coalescing across 3 concurrent POST /api/review/snapshot calls.
    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    let totalProbeCalls = 0;
    let readFileBlobCalls = 0;
    let firstProbeEntered = null;
    const firstProbeReady = new Promise((resolve) => {
      firstProbeEntered = resolve;
    });
    let releaseFirstBatch = null;
    const firstBatchGate = new Promise((resolve) => {
      releaseFirstBatch = resolve;
    });
    let gated = true;

    const trackedGit = {
      ...git,
      async probeWorkingTreeFile(repoRoot, relPath, opts) {
        totalProbeCalls += 1;
        activeProbes += 1;
        if (activeProbes > maxConcurrentProbes) {
          maxConcurrentProbes = activeProbes;
        }
        if (totalProbeCalls === 1 && firstProbeEntered) {
          firstProbeEntered();
        }
        try {
          if (gated) {
            await firstBatchGate;
          }
          await new Promise((r) => setTimeout(r, 5));
          return await git.probeWorkingTreeFile(repoRoot, relPath, opts);
        } finally {
          activeProbes -= 1;
        }
      },
      async readFileBlob(...args) {
        readFileBlobCalls += 1;
        return git.readFileBlob(...args);
      },
    };

    const probeRouter = createReviewRouter({
      env,
      git: trackedGit,
      swarm: createSwarmWatcher({ appDataDir }),
      state: ctxState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: ctxDataDir,
    });
    const probeSrv = await createStandaloneServer({
      router: probeRouter,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const probeUrl = `http://127.0.0.1:${probeSrv.address().port}`;

    let probeSnapJson;
    try {
      await postJson(
        probeUrl,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realCtxRepo}`] },
        UI_TOKEN,
      );

      // Launch 3 concurrent snapshot requests.
      const p1 = postJson(
        probeUrl,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realCtxRepo },
        UI_TOKEN,
      );
      const p2 = postJson(
        probeUrl,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realCtxRepo },
        UI_TOKEN,
      );
      const p3 = postJson(
        probeUrl,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realCtxRepo },
        UI_TOKEN,
      );

      await firstProbeReady;
      // Allow all 3 callers to reach coalesceInFlight for contextFiles before releasing.
      await new Promise((r) => setTimeout(r, 30));
      gated = false;
      releaseFirstBatch();

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
      assert.equal(r1.json.etag, r2.json.etag);
      assert.equal(r2.json.etag, r3.json.etag);
      assert.deepEqual(r1.json.contextFiles, r2.json.contextFiles);
      assert.deepEqual(r2.json.contextFiles, r3.json.contextFiles);

      assert.equal(
        readFileBlobCalls,
        0,
        'snapshot contextFiles must use probeWorkingTreeFile instead of readFileBlob',
      );
      assert.equal(
        totalProbeCalls,
        extraPaths.length,
        `3 concurrent snapshot calls must coalesce to 1 probe per file (expected ${extraPaths.length}, got ${totalProbeCalls})`,
      );
      assert.ok(
        maxConcurrentProbes <= 8,
        `expected max concurrent probes <= 8, got ${maxConcurrentProbes}`,
      );
      assert.ok(
        maxConcurrentProbes > 1,
        `expected concurrent probing (> 1), got ${maxConcurrentProbes}`,
      );

      probeSnapJson = r1.json;
    } finally {
      probeRouter.close();
      await new Promise((resolve) => probeSrv.close(resolve));
    }

    // Part B: Verify identical contextFiles payload and ETag when falling back to readFileBlob-only mock.
    const fallbackGit = { ...git };
    delete fallbackGit.probeWorkingTreeFile;

    const fallbackRouter = createReviewRouter({
      env,
      git: fallbackGit,
      swarm: createSwarmWatcher({ appDataDir }),
      state: ctxState,
      agent: { async sendReviewMessage() {} },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: ctxDataDir,
    });
    const fallbackSrv = await createStandaloneServer({
      router: fallbackRouter,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const fallbackUrl = `http://127.0.0.1:${fallbackSrv.address().port}`;

    try {
      await postJson(
        fallbackUrl,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realCtxRepo}`] },
        UI_TOKEN,
      );
      const fallbackRes = await postJson(
        fallbackUrl,
        '/api/review/snapshot',
        { conversationId: CONV_ID, repoRoot: realCtxRepo },
        UI_TOKEN,
      );
      assert.equal(fallbackRes.status, 200);
      assert.deepEqual(probeSnapJson.contextFiles, fallbackRes.json.contextFiles);
      assert.equal(probeSnapJson.etag, fallbackRes.json.etag);
    } finally {
      fallbackRouter.close();
      await new Promise((resolve) => fallbackSrv.close(resolve));
    }
  });

  test('POST /api/review/models delegates to agent.listModels and falls back when stub omits listModels', async () => {
    const tmpData = makeTempDir('agy-router-models-data-');
    tmpRoots.push(tmpData);
    const listCalls = [];
    const routerWithModels = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(tmpData),
      agent: {
        async listModels(opts) {
          listCalls.push(opts);
          return {
            models: [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }],
            tiers: [{ id: 'pro', label: 'Pro (tier)' }],
            source: 'cli',
            cachedAt: '2026-12-30T00:00:00.000Z',
            error: null,
          };
        },
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv1 = await createStandaloneServer({
      router: routerWithModels,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const url1 = `http://127.0.0.1:${srv1.address().port}`;
    try {
      const res1 = await postJson(url1, '/api/review/models', {}, UI_TOKEN);
      assert.equal(res1.status, 200);
      assert.equal(res1.json.source, 'cli');
      assert.deepEqual(res1.json.models, [
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      ]);
      assert.deepEqual(listCalls[0], { refresh: false });

      const res2 = await postJson(url1, '/api/review/models', { refresh: true }, UI_TOKEN);
      assert.equal(res2.status, 200);
      assert.deepEqual(listCalls[1], { refresh: true });
    } finally {
      routerWithModels.close();
      await new Promise((resolve) => srv1.close(resolve));
    }

    const routerFallback = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv2 = await createStandaloneServer({
      router: routerFallback,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const url2 = `http://127.0.0.1:${srv2.address().port}`;
    try {
      const res = await postJson(url2, '/api/review/models', {}, UI_TOKEN);
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.models, []);
      assert.equal(res.json.source, 'fallback');
      assert.equal(res.json.cachedAt, null);
      assert.equal(res.json.error, null);
      assert.ok(Array.isArray(res.json.tiers) && res.json.tiers.length === 3);
    } finally {
      routerFallback.close();
      await new Promise((resolve) => srv2.close(resolve));
    }
  });

  test('POST /api/review/preferences and /update persist valid patches, reject invalid payloads with 400, and handle null preferences store', async () => {
    const tmpData = makeTempDir('agy-router-prefs-data-');
    tmpRoots.push(tmpData);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      const initial = await postJson(url, '/api/review/preferences', {}, UI_TOKEN);
      assert.equal(initial.status, 200);
      assert.deepEqual(initial.json, {
        version: 1,
        dispatch: {
          plan: { model: null, target: 'current' },
          quickFix: { model: null, target: 'current' },
        },
        navigation: { autoAdvanceTriage: true },
      });

      const updated = await postJson(
        url,
        '/api/review/preferences/update',
        {
          dispatch: { plan: { model: 'gemini-4-neon-high', target: 'new' } },
          navigation: { autoAdvanceTriage: false },
        },
        UI_TOKEN,
      );
      assert.equal(updated.status, 200);
      assert.deepEqual(updated.json, {
        version: 1,
        dispatch: {
          plan: { model: 'gemini-4-neon-high', target: 'new' },
          quickFix: { model: null, target: 'current' },
        },
        navigation: { autoAdvanceTriage: false },
      });

      const reloaded = await postJson(url, '/api/review/preferences', {}, UI_TOKEN);
      assert.equal(reloaded.status, 200);
      assert.deepEqual(reloaded.json, updated.json);

      const badModel = await postJson(
        url,
        '/api/review/preferences/update',
        { dispatch: { quickFix: { model: '--inject' } } },
        UI_TOKEN,
      );
      assert.equal(badModel.status, 400);
      assert.equal(badModel.json.code, 'INVALID_PREFERENCE');

      const badTarget = await postJson(
        url,
        '/api/review/preferences/update',
        { dispatch: { quickFix: { target: 'sidecar' } } },
        UI_TOKEN,
      );
      assert.equal(badTarget.status, 400);
      assert.equal(badTarget.json.code, 'INVALID_PREFERENCE');

      const unknownKey = await postJson(
        url,
        '/api/review/preferences/update',
        { extra: true },
        UI_TOKEN,
      );
      assert.equal(unknownKey.status, 400);
      assert.equal(unknownKey.json.code, 'INVALID_PREFERENCE');
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }

    // Without dataDir / preferences store
    const routerNoPrefs = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: null,
      preferences: null,
    });
    const srvNoPrefs = await createStandaloneServer({
      router: routerNoPrefs,
      uiToken: UI_TOKEN,
      port: 0,
    });
    const urlNoPrefs = `http://127.0.0.1:${srvNoPrefs.address().port}`;
    try {
      const getRes = await postJson(urlNoPrefs, '/api/review/preferences', {}, UI_TOKEN);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.json.version, 1);

      const invalidRes = await postJson(
        urlNoPrefs,
        '/api/review/preferences/update',
        { dispatch: { plan: { model: '--bad' } } },
        UI_TOKEN,
      );
      assert.equal(invalidRes.status, 400);
      assert.equal(invalidRes.json.code, 'INVALID_PREFERENCE');

      const validRes = await postJson(
        urlNoPrefs,
        '/api/review/preferences/update',
        { dispatch: { plan: { model: 'pro' } } },
        UI_TOKEN,
      );
      assert.equal(validRes.status, 503);
    } finally {
      routerNoPrefs.close();
      await new Promise((resolve) => srvNoPrefs.close(resolve));
    }
  });

  test('POST /api/review/rounds/send validates model/target (except copy) and forwards model on current target', async () => {
    const tmpData = makeTempDir('agy-router-send-cur-data-');
    const tmpRepo = makeTempDir('agy-router-send-cur-repo-');
    tmpRoots.push(tmpData, tmpRepo);
    const realTmpRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realTmpRepo);

    const localState = createStateStore(tmpData);
    await localState.addComment(realTmpRepo, 'feat/review', {
      filePath: 'oneoff.txt',
      lineNumber: 1,
      side: 'additions',
      body: 'Fix this',
      author: 'human',
    });

    const calls = [];
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: localState,
      agent: {
        async sendReviewMessage(conversationId, payload) {
          calls.push({ conversationId, payload });
          return { ok: true };
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realTmpRepo}`] },
        UI_TOKEN,
      );

      // Copy mode ignores invalid model & target
      const copyRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          mode: 'copy',
          model: '--bad',
          target: 'invalid',
        },
        UI_TOKEN,
      );
      assert.equal(copyRes.status, 200);
      assert.equal(copyRes.json.dispatched, false);

      // Invalid model/target on quick-fix rejected with 400
      const badModel = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          mode: 'quick-fix',
          target: 'current',
          model: '--bad',
        },
        UI_TOKEN,
      );
      assert.equal(badModel.status, 400);
      assert.equal(badModel.json.code, 'INVALID_PREFERENCE');

      const badTarget = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          mode: 'quick-fix',
          target: 'popup',
        },
        UI_TOKEN,
      );
      assert.equal(badTarget.status, 400);

      // Valid model forwarded to sendReviewMessage and stored on round
      const okRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realTmpRepo,
          branch: 'feat/review',
          mode: 'quick-fix',
          target: 'current',
          model: 'gemini-4-neon-high',
        },
        UI_TOKEN,
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json.dispatched, true);
      assert.equal(okRes.json.round.model, 'gemini-4-neon-high');
      assert.equal(okRes.json.round.target, 'current');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].conversationId, CONV_ID);
      assert.equal(calls[0].payload.model, 'gemini-4-neon-high');
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('POST /api/review/rounds/send with target: new handles optional conversationId, cross-branch open rounds, concurrency, null returned conversationId, and rollback', async () => {
    const tmpData = makeTempDir('agy-router-send-new-data-');
    const tmpRepoA = makeTempDir('agy-router-send-new-repoA-');
    const tmpRepoB = makeTempDir('agy-router-send-new-repoB-');
    tmpRoots.push(tmpData, tmpRepoA, tmpRepoB);
    const realRepoA = fs.realpathSync(tmpRepoA);
    const realRepoB = fs.realpathSync(tmpRepoB);
    initFixtureRepo(realRepoA);
    initFixtureRepo(realRepoB);

    const localState = createStateStore(tmpData);
    await localState.addComment(realRepoA, 'feat/review', {
      filePath: 'oneoff.txt',
      lineNumber: 1,
      side: 'additions',
      body: 'Comment on A',
      author: 'human',
    });
    await localState.addComment(realRepoB, 'feat/review', {
      filePath: 'oneoff.txt',
      lineNumber: 1,
      side: 'additions',
      body: 'Comment on B',
      author: 'human',
    });

    // Existing open round on CONV_ID in repo B must NOT block target: 'new' on repo A
    await localState.createReviewRound(realRepoB, 'feat/review', {
      conversationId: CONV_ID,
      mode: 'quick-fix',
      preReviewSha: null,
      registerOpen: true,
      rejectIfOpen: true,
    });

    const newCalls = [];
    let nextStartImpl = async () => ({
      ok: true,
      conversationId: '22222222-3333-4444-5555-666666666666',
    });
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: localState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
        async startReviewConversation(payload) {
          newCalls.push(payload);
          return nextStartImpl(payload);
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realRepoA}`] },
        UI_TOKEN,
      );

      // Concurrent target: 'new' sends on the same branch -> exactly one 200 and one 409
      let releaseFirst;
      const firstStarted = new Promise((resolve) => {
        nextStartImpl = async () => {
          resolve();
          await new Promise((r) => {
            releaseFirst = r;
          });
          return { ok: true, conversationId: '22222222-3333-4444-5555-666666666666' };
        };
      });

      const p1 = postJson(
        url,
        '/api/review/rounds/send',
        {
          conversationId: CONV_ID,
          repoRoot: realRepoA,
          branch: 'feat/review',
          mode: 'plan',
          target: 'new',
          model: 'pro',
        },
        UI_TOKEN,
      );
      await firstStarted;
      const p2 = postJson(
        url,
        '/api/review/rounds/send',
        {
          repoRoot: realRepoA,
          branch: 'feat/review',
          mode: 'plan',
          target: 'new',
          model: 'pro',
        },
        UI_TOKEN,
      );
      const res2 = await p2;
      releaseFirst();
      const res1 = await p1;

      assert.equal(res2.status, 409);
      assert.equal(res2.json.code, 'OPEN_ROUND_EXISTS');
      assert.equal(res1.status, 200);
      assert.equal(res1.json.dispatched, true);
      assert.equal(res1.json.targetConversationId, '22222222-3333-4444-5555-666666666666');
      assert.equal(res1.json.round.model, 'pro');
      assert.equal(res1.json.round.target, 'new');
      assert.equal(res1.json.round.dispatchConversationId, '22222222-3333-4444-5555-666666666666');
      assert.equal(newCalls[0].sourceConversationId, CONV_ID);
      assert.ok(localState.getOpenRoundForConversation('22222222-3333-4444-5555-666666666666'));

      // Close round-1
      const close1 = await postJson(
        url,
        '/api/review/rounds/update',
        {
          repoRoot: realRepoA,
          branch: 'feat/review',
          roundId: res1.json.round.roundId,
          action: 'close',
          keepShas: [],
        },
        UI_TOKEN,
      );
      assert.equal(close1.status, 200);

      // Returns conversationId: null -> skips registerOpenRound, round remains open
      nextStartImpl = async () => ({ ok: true, conversationId: null });
      const nullRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          repoRoot: realRepoA,
          branch: 'feat/review',
          mode: 'quick-fix',
          target: 'new',
        },
        UI_TOKEN,
      );
      assert.equal(nullRes.status, 200);
      assert.equal(nullRes.json.dispatched, true);
      assert.equal(nullRes.json.targetConversationId, null);
      assert.equal(nullRes.json.round.status, 'open');
      assert.equal(newCalls.at(-1).sourceConversationId, null);

      const blockedRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          repoRoot: realRepoA,
          branch: 'feat/review',
          mode: 'quick-fix',
          target: 'new',
        },
        UI_TOKEN,
      );
      assert.equal(blockedRes.status, 409);
      assert.equal(blockedRes.json.code, 'OPEN_ROUND_EXISTS');

      await postJson(
        url,
        '/api/review/rounds/update',
        {
          repoRoot: realRepoA,
          branch: 'feat/review',
          roundId: nullRes.json.round.roundId,
          action: 'close',
          keepShas: [],
        },
        UI_TOKEN,
      );

      // Throws -> rolls back via markRoundFailed
      nextStartImpl = async () => {
        throw new Error('agentapi exploded');
      };
      const failRes = await postJson(
        url,
        '/api/review/rounds/send',
        {
          repoRoot: realRepoA,
          branch: 'feat/review',
          mode: 'quick-fix',
          target: 'new',
        },
        UI_TOKEN,
      );
      assert.equal(failRes.status, 500);
      const afterFail = localState.loadBranchState(realRepoA, 'feat/review');
      const failedRound = afterFail.rounds.at(-1);
      assert.equal(failedRound.status, 'failed');
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('POST /api/review/rounds/send (target: new) returns 200 and notifies mutation when registerOpenRound throws after startReviewConversation succeeds', async () => {
    const tmpData = makeTempDir('agy-router-reg-err-data-');
    const tmpRepo = makeTempDir('agy-router-reg-err-repo-');
    tmpRoots.push(tmpData, tmpRepo);
    const realRepo = fs.realpathSync(tmpRepo);
    initFixtureRepo(realRepo);

    const realState = createStateStore(tmpData);
    await realState.addComment(realRepo, 'feat/review', {
      filePath: 'oneoff.txt',
      lineNumber: 1,
      side: 'additions',
      body: 'Comment',
      author: 'human',
    });

    const wrappedState = {
      ...realState,
      async registerOpenRound() {
        throw new Error('open-rounds write failed');
      },
    };
    const mutations = [];
    const mockHub = createChangeHub({ debounceMs: 30, mutationDebounceMs: 10, idleGraceMs: 20 });
    const origNotify = mockHub.notifyMutation.bind(mockHub);
    mockHub.notifyMutation = (payload) => {
      mutations.push(payload);
      return origNotify(payload);
    };

    const newConvId = '33333333-4444-4555-8666-777777777777';
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: wrappedState,
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
        async startReviewConversation() {
          return { ok: true, conversationId: newConvId };
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
      changeHub: mockHub,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      await postJson(
        url,
        '/api/context',
        { conversationId: CONV_ID, workspaceUris: [`file://${realRepo}`] },
        UI_TOKEN,
      );
      const res = await postJson(
        url,
        '/api/review/rounds/send',
        {
          repoRoot: realRepo,
          branch: 'feat/review',
          mode: 'quick-fix',
          target: 'new',
        },
        UI_TOKEN,
      );
      assert.equal(res.status, 200);
      assert.equal(res.json.dispatched, true);
      assert.equal(res.json.targetConversationId, newConvId);
      assert.ok(res.json.round?.roundId);
      assert.ok(
        mutations.some((m) => m?.scope === 'state' && m?.repoRoot === realRepo),
        'expected hub.notifyMutation({ scope: "state", repoRoot }) to be called',
      );
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  test('readJsonRequestBody rejects non-plain-object non-empty JSON payloads with 400 and keeps empty body as {}', async () => {
    const tmpData = makeTempDir('agy-router-json-obj-');
    tmpRoots.push(tmpData);
    const router = createReviewRouter({
      env,
      git,
      swarm: createSwarmWatcher({ appDataDir }),
      state: createStateStore(tmpData),
      agent: {
        async sendReviewMessage() {
          return { ok: true };
        },
      },
      getPort: () => 0,
      uiToken: UI_TOKEN,
      dataDir: tmpData,
    });
    const srv = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      for (const rawBody of ['null', '[]', '123']) {
        const resp = await fetch(`${url}/api/review/preferences/update`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Sidecar-Token': UI_TOKEN,
          },
          body: rawBody,
        });
        assert.equal(resp.status, 400, `expected 400 for body ${rawBody}`);
        const json = await resp.json();
        assert.deepEqual(json, { error: 'JSON body must be an object' });
      }

      const emptyResp = await fetch(`${url}/api/review/preferences`, {
        method: 'POST',
        headers: { 'X-Sidecar-Token': UI_TOKEN },
        body: '',
      });
      assert.equal(emptyResp.status, 200);
    } finally {
      router.close();
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
