import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import * as env from '../sidecars/review/lib/env.mjs';
import * as git from '../sidecars/review/lib/git.mjs';
import { createSwarmWatcher } from '../sidecars/review/lib/swarm.mjs';
import { createStateStore } from '../sidecars/review/lib/state.mjs';
import { createReviewRouter, HttpError } from '../sidecars/review/lib/router.mjs';
import { createStandaloneServer } from '../sidecars/review/main.mjs';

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
      JSON.stringify({ version: 1, backend: 'native', swarm_id: 's1', created_at: '2026-01-01T00:00:00Z' }),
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
      { seq: 1, agent: 'coordinator', time: '2026-01-01T00:00:01Z', kind: 'brief', text: '@api-worker Build the API.' },
      { seq: 2, agent: 'coordinator', time: '2026-01-01T00:00:02Z', text: `gate: base=${shortBase} wave=wave-1 landed: api-worker=${shortPlan}` },
    ];
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), `${boardLines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(brainConvDir, 'implementation_plan.md'), '# Plan\n\nHello.\n', 'utf8');

    // Fixture launcher assets
    fs.writeFileSync(path.join(launcherDir, 'index.html'), '<!doctype html><html><body>launcher</body></html>', 'utf8');
    fs.writeFileSync(path.join(launcherDir, 'launcher.css'), 'body { color: black; }', 'utf8');
    fs.writeFileSync(path.join(launcherDir, 'launcher.js'), 'console.log("launcher");', 'utf8');

    // Fixture built Vite dist assets
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>review app</body></html>', 'utf8');
    fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(distDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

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
    const missingTokenSummary = await postJson(baseUrl, '/api/launcher/summary', { conversationId: CONV_ID });
    assert.equal(missingTokenSummary.status, 401);

    const wrongTokenSummary = await postJson(baseUrl, '/api/launcher/summary', { conversationId: CONV_ID }, 'wrong');
    assert.equal(wrongTokenSummary.status, 401);

    const missingTokenSnap = await postJson(baseUrl, '/api/review/snapshot', { conversationId: CONV_ID });
    assert.equal(missingTokenSnap.status, 401);

    const wrongTokenSnap = await postJson(baseUrl, '/api/review/snapshot', { conversationId: CONV_ID }, 'wrong');
    assert.equal(wrongTokenSnap.status, 401);

    const getRes = await fetch(`${baseUrl}/api/review/snapshot`);
    assert.equal(getRes.status, 405);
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
    assert.ok(branchState.provenance[shas.planSha], 'provenance should be keyed by 40-char canonical SHA');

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
      { conversationId: CONV_ID, repoRoot: realRepoDir, filePath: 'plan-file.txt', baseSha: shas.baseSha },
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
      { repoRoot: realRepoDir, branch: 'feat/review', filePath: 'plan-file.txt', shaOrHash: 'abc', viewed: true },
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
      { repoRoot: realRepoDir, branch: 'feat/review', id: commentId, body: 'Updated feedback', resolved: true },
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
      { conversationId: CONV_ID, repoRoot: realRepoDir, compareRoundId: 'round-2', compareRoundPoint: 'post' },
      UI_TOKEN,
    );
    assert.equal(snapPost.status, 200);
    assert.equal(snapPost.json.baseRefInfo.source, 'round');
    assert.equal(snapPost.json.baseRefInfo.baseSha, fix2Sha);

    const snapPre = await postJson(
      baseUrl,
      '/api/review/snapshot',
      { conversationId: CONV_ID, repoRoot: realRepoDir, compareRoundId: 'round-2', compareRoundPoint: 'pre' },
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
});
