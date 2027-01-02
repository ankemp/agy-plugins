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

    const summaryCtrl = new AbortController();
    const summaryRes = await fetch(`${baseUrl}/api/launcher/stream`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
      signal: summaryCtrl.signal,
    });
    assert.equal(summaryRes.status, 200);
    assert.match(summaryRes.headers.get('content-type') || '', /text\/event-stream/i);
    const reader = summaryRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let summaryEvent = null;
    try {
      while (!summaryEvent) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let sepIdx = sseBuffer.indexOf('\n\n');
        while (sepIdx !== -1) {
          const block = sseBuffer.slice(0, sepIdx);
          sseBuffer = sseBuffer.slice(sepIdx + 2);
          sepIdx = sseBuffer.indexOf('\n\n');
          if (!block.trim() || block.trim().startsWith(':')) continue;
          let event = 'message';
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          summaryEvent = { event, data: JSON.parse(dataLines.join('\n')) };
          break;
        }
      }
    } finally {
      summaryCtrl.abort();
      await reader.cancel().catch(() => {});
    }
    assert.equal(summaryEvent?.event, 'summary', 'expected initial SSE summary event');
    const summary = summaryEvent.data;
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
    const proposedDiffFinding = snapshot.comments.find(
      (c) => !c.parentId && c.triageStatus === 'proposed' && c.filePath === 'src/theme.ts',
    );
    assert.ok(proposedDiffFinding, 'expected a proposed diff finding on src/theme.ts');
    assert.ok(
      typeof proposedDiffFinding.quote === 'string' && proposedDiffFinding.quote.length > 0,
      'expected proposed diff finding to have populated quote',
    );
    assert.ok(
      Array.isArray(proposedDiffFinding.anchor?.before) ||
        Array.isArray(proposedDiffFinding.anchor?.after),
      'expected proposed diff finding to have anchor context',
    );

    const proposedOutsideDiffFinding = snapshot.comments.find(
      (c) => !c.parentId && c.triageStatus === 'proposed' && c.filePath === 'src/billing-worker.ts',
    );
    assert.ok(
      proposedOutsideDiffFinding,
      'expected a proposed outside-diff finding on src/billing-worker.ts',
    );
    assert.ok(
      typeof proposedOutsideDiffFinding.quote === 'string' &&
        proposedOutsideDiffFinding.quote.length > 0,
      'expected proposed outside-diff finding to have populated quote',
    );
    assert.ok(
      Array.isArray(snapshot.contextFiles) &&
        snapshot.contextFiles.some(
          (cf) => cf.path === 'src/billing-worker.ts' && cf.exists === true && !cf.isBinary,
        ),
      'expected snapshot.contextFiles to include src/billing-worker.ts',
    );

    const agentResolvedComment = snapshot.comments.find(
      (c) => !c.parentId && c.resolved === true && c.resolvedBy === 'agent',
    );
    assert.ok(agentResolvedComment, 'expected an Agent resolved top-level comment');
    const agentReply = snapshot.comments.find(
      (c) => c.parentId === agentResolvedComment.id && c.author === 'agent',
    );
    assert.ok(agentReply, 'expected an agent reply attached to the Agent resolved comment');

    assert.ok(
      summary.proposedCommentCount >= 2,
      'expected launcher summary proposedCommentCount >= 2',
    );
    assert.ok(
      Array.isArray(snapshot.rounds) && snapshot.rounds.length >= 1,
      'expected at least 1 review round',
    );
    assert.ok(
      Array.isArray(snapshot.turns) && snapshot.turns.length >= 4,
      'expected at least 4 seeded turns',
    );
    assert.ok(
      snapshot.turns.some((turn) => turn.hasImages === true),
      'expected at least 1 turn with hasImages: true',
    );
    assert.ok(
      snapshot.turns.some((turn) => turn.changedFileCount === 0),
      'expected at least 1 no-edit turn with changedFileCount === 0',
    );
    assert.ok(
      snapshot.turns.some((turn) => turn.roundId !== null),
      'expected at least 1 turn linked to a review round (roundId !== null)',
    );

    const turnFilesRes = await fetch(`${baseUrl}/api/review/turn-files`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoRoot: preview.repoDir,
        turnId: 'turn-2',
        mode: 'turn',
      }),
    });
    assert.equal(turnFilesRes.status, 200);
    const turnFilesPayload = await turnFilesRes.json();
    const emblemFile = turnFilesPayload.files?.find((f) => f.path === 'assets/boss-emblem.png');
    assert.ok(emblemFile, 'expected turn-2 to include assets/boss-emblem.png');
    assert.equal(emblemFile.status, 'M', 'expected assets/boss-emblem.png status to be M');

    const oldBlobRes = await fetch(`${baseUrl}/api/review/file-blob`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoRoot: preview.repoDir,
        filePath: 'assets/boss-emblem.png',
        side: 'old',
        turnId: 'turn-2',
        turnMode: 'turn',
      }),
    });
    assert.equal(oldBlobRes.status, 200);
    assert.match(oldBlobRes.headers.get('content-type') || '', /image\/png/i);
    const oldBytes = Buffer.from(await oldBlobRes.arrayBuffer());

    const newBlobRes = await fetch(`${baseUrl}/api/review/file-blob`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoRoot: preview.repoDir,
        filePath: 'assets/boss-emblem.png',
        side: 'new',
        turnId: 'turn-2',
        turnMode: 'turn',
      }),
    });
    assert.equal(newBlobRes.status, 200);
    assert.match(newBlobRes.headers.get('content-type') || '', /image\/png/i);
    const newBytes = Buffer.from(await newBlobRes.arrayBuffer());

    assert.ok(oldBytes.length > 0 && newBytes.length > 0, 'expected non-empty PNG blobs');
    assert.equal(
      oldBytes.equals(newBytes),
      false,
      'expected distinct PNG bytes for side=old (v1) vs side=new (v2)',
    );

    const modelsRes = await fetch(`${baseUrl}/api/review/models`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(modelsRes.status, 200);
    const modelsPayload = await modelsRes.json();
    assert.equal(modelsPayload.source, 'cli');
    assert.ok(Array.isArray(modelsPayload.models) && modelsPayload.models.length >= 1);
    assert.ok(Array.isArray(modelsPayload.tiers) && modelsPayload.tiers.length === 3);

    const newChatSendRes = await fetch(`${baseUrl}/api/review/rounds/send`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoRoot: preview.repoDir,
        branch: summary.activeRepo.branch,
        mode: 'quick-fix',
        target: 'new',
        model: 'pro',
      }),
    });
    assert.equal(newChatSendRes.status, 200);
    const newChatSendPayload = await newChatSendRes.json();
    assert.equal(newChatSendPayload.dispatched, true);
    assert.equal(newChatSendPayload.targetConversationId, '11111111-2222-4333-8444-555555555555');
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
