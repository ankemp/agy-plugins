import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startPreview } from '../scripts/preview.mjs';

test('startPreview seeds git repo and review state, serves launcher and SPA, and cleans up on close', async () => {
  const preview = await startPreview({ port: 0 });
  try {
    assert.ok(preview.port > 0, 'expected ephemeral port > 0');
    assert.ok(
      preview.launcherLightUrl.includes('theme=light'),
      'launcherLightUrl should include theme=light',
    );
    assert.ok(
      preview.launcherDarkUrl.includes('theme=dark'),
      'launcherDarkUrl should include theme=dark',
    );
    assert.ok(preview.reviewUrl.includes('/review?'), 'reviewUrl should include /review?');
    assert.equal(
      new URL(preview.launcherLightUrl).searchParams.get('workspace'),
      preview.repoDir,
      'launcherLightUrl should include workspace= matching repoDir',
    );
    assert.equal(
      new URL(preview.launcherDarkUrl).searchParams.get('workspace'),
      preview.repoDir,
      'launcherDarkUrl should include workspace= matching repoDir',
    );

    const baseUrl = `http://127.0.0.1:${preview.port}`;

    const launcherRes = await fetch(`${baseUrl}/`);
    assert.equal(launcherRes.status, 200);
    assert.match(launcherRes.headers.get('content-type') || '', /text\/html/i);
    const launcherHtml = await launcherRes.text();
    assert.ok(launcherHtml.includes('launcher.css'), 'launcher HTML should reference launcher.css');
    assert.ok(launcherHtml.includes('/preload.js'), 'launcher HTML should load /preload.js');

    const preloadRes = await fetch(`${baseUrl}/preload.js`);
    assert.equal(preloadRes.status, 200);
    const preloadJs = await preloadRes.text();
    assert.ok(preloadJs.includes('window.sidecar'), 'preload.js should expose window.sidecar');

    const reviewRes = await fetch(`${baseUrl}/review/`);
    assert.equal(reviewRes.status, 200);
    assert.match(reviewRes.headers.get('content-type') || '', /text\/html/i);
    const reviewHtml = await reviewRes.text();
    assert.ok(
      reviewHtml.includes('<div id="root">'),
      'review SPA HTML should include <div id="root">',
    );

    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': preview.uiToken,
    };

    const contextRes = await fetch(`${baseUrl}/api/context`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        conversationId: null,
        workspaceUris: new URL(preview.launcherLightUrl).searchParams.getAll('workspace'),
      }),
    });
    assert.equal(contextRes.status, 200);
    const context = await contextRes.json();
    assert.ok(
      Array.isArray(context.repos) && context.repos.length >= 1,
      'expected at least 1 repo from /api/context',
    );

    const summaryRes = await fetch(`${baseUrl}/api/launcher/summary`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(summaryRes.status, 200);
    const summary = await summaryRes.json();
    assert.ok(
      Array.isArray(summary.repos) && summary.repos.length >= 1,
      'expected at least 1 repo',
    );
    assert.ok(summary.activeRepo, 'expected activeRepo to be truthy');

    const snapshotRes = await fetch(`${baseUrl}/api/review/snapshot`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoRoot: preview.repoDir }),
    });
    assert.equal(snapshotRes.status, 200);
    const snapshot = await snapshotRes.json();
    assert.ok(
      Array.isArray(snapshot.files) && snapshot.files.length >= 3,
      'expected at least 3 changed files',
    );
    assert.ok(
      Array.isArray(snapshot.comments) && snapshot.comments.length >= 3,
      'expected at least 3 comments',
    );
    assert.ok(
      Array.isArray(snapshot.rounds) && snapshot.rounds.length >= 1,
      'expected at least 1 review round',
    );
  } finally {
    await preview.close();
  }

  assert.equal(fs.existsSync(preview.dataDir), false, 'temp dataDir should be removed on close');
  assert.equal(fs.existsSync(preview.repoDir), false, 'temp repoDir should be removed on close');
});

test('startPreview preserves caller-supplied tempRoot on close', async () => {
  const callerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-board-caller-'));
  try {
    const preview = await startPreview({ port: 0, tempRoot: callerRoot });
    await preview.close();
    assert.equal(
      fs.existsSync(callerRoot),
      true,
      'caller-supplied tempRoot should be preserved on close',
    );
  } finally {
    fs.rmSync(callerRoot, { recursive: true, force: true });
  }
});
