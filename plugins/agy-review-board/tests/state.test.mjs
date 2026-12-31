import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeRepoKey } from '../sidecars/review/lib/env.mjs';
import { createStateStore, renderRoundMarkdown } from '../sidecars/review/lib/state.mjs';
import { buildRoundMarkdownPreview } from '../sidecars/review/shared/round-markdown.mjs';

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

describe('state.mjs', () => {
  let tmpRoot;
  let dataDir;
  let targetRepo;
  let store;
  const branch = 'feat/review-board';
  const convId = '11111111-2222-3333-4444-555555555555';

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-state-test-'));
    dataDir = path.join(tmpRoot, 'data');
    targetRepo = path.join(tmpRoot, 'target-repo');
    fs.mkdirSync(targetRepo, { recursive: true });
    store = createStateStore(dataDir);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns default branch state and leaves zero .tmp files on atomic writes', async () => {
    const initial = store.loadBranchState(targetRepo, branch);
    assert.equal(initial.version, 1);
    assert.equal(initial.repoRoot, targetRepo);
    assert.equal(initial.branch, branch);
    assert.equal(initial.baseRefOverride, null);
    assert.equal(initial.recordedBaseSha, null);
    assert.deepEqual(initial.provenance, {});
    assert.deepEqual(initial.rounds, []);
    assert.deepEqual(initial.comments, []);
    assert.deepEqual(initial.viewed, {});

    const updated = await store.saveBaseRefOverride(targetRepo, branch, 'origin/main');
    assert.equal(updated.baseRefOverride, 'origin/main');

    const reloaded = store.loadBranchState(targetRepo, branch);
    assert.equal(reloaded.baseRefOverride, 'origin/main');

    const cleared = await store.saveBaseRefOverride(targetRepo, branch, null);
    assert.equal(cleared.baseRefOverride, null);

    const allDataFiles = listFilesRecursive(dataDir);
    assert.equal(allDataFiles.filter((f) => f.endsWith('.tmp')).length, 0);
    assert.deepEqual(listFilesRecursive(targetRepo), []);
  });

  it('merges Swarm provenance idempotently without overwriting review-followup entries', async () => {
    const first = await store.mergeSwarmProvenance(targetRepo, branch, convId, {
      baseSha: 'abc1234',
      landed: [
        { sha: '1111111', task: 'api-worker', wave: 'wave-1', seq: 5, time: '2026-12-23 10:00:00' },
        { sha: '2222222', task: 'ui-worker', wave: 'wave-1', seq: 6, time: '2026-12-23 10:01:00' },
      ],
    });
    assert.equal(first.recordedBaseSha, 'abc1234');
    assert.equal(first.provenance['1111111'].kind, 'plan');
    assert.equal(first.provenance['1111111'].task, 'api-worker');
    assert.equal(first.provenance['1111111'].wave, 'wave-1');
    assert.equal(first.provenance['1111111'].baseSha, 'abc1234');

    // Re-merging identical data is idempotent.
    const second = await store.mergeSwarmProvenance(targetRepo, branch, convId, {
      baseSha: 'abc1234',
      landed: [
        { sha: '1111111', task: 'api-worker', wave: 'wave-1', seq: 5, time: '2026-12-23 10:00:00' },
      ],
    });
    assert.equal(second.provenance['1111111'].recordedAt, '2026-12-23 10:00:00');

    // Create a round and ingest a review-followup SHA matching 2222222.
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '1111111',
    });
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    const resultPath = path.join(
      dataDir,
      'reviews',
      repoHash,
      branchSlug,
      `${round.roundId}-result.json`,
    );
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: '1111111',
        postReviewSha: '2222222',
        reportedShas: ['2222222'],
        recordedAt: '2026-12-23T10:05:00.000Z',
      }),
    );
    await store.ingestPendingRoundResults(targetRepo, branch);
    const afterIngest = store.loadBranchState(targetRepo, branch);
    assert.equal(afterIngest.provenance['2222222'].kind, 'review-followup');
    assert.equal(afterIngest.provenance['2222222'].roundId, 'round-1');

    // Merging Swarm provenance again must NOT overwrite review-followup.
    const afterRemerge = await store.mergeSwarmProvenance(targetRepo, branch, convId, {
      baseSha: 'abc1234',
      landed: [
        { sha: '2222222', task: 'ui-worker', wave: 'wave-1', seq: 6, time: '2026-12-23 10:01:00' },
      ],
    });
    assert.equal(afterRemerge.provenance['2222222'].kind, 'review-followup');
    assert.equal(afterRemerge.provenance['2222222'].roundId, 'round-1');
  });

  it('supports comment CRUD and viewed file tracking', async () => {
    const added = await store.addComment(targetRepo, branch, {
      filePath: 'src/app.js',
      side: 'additions',
      lineNumber: 12,
      endLineNumber: 15,
      quote: 'const x = 1;\nreturn x;',
      anchor: { before: ['function f() {'], after: ['}'] },
      body: 'Rename x to count.',
    });
    assert.ok(added.id);
    assert.equal(added.resolved, false);
    assert.equal(added.roundId, null);

    const updated = await store.updateComment(targetRepo, branch, added.id, {
      body: 'Rename x to total.',
      resolved: true,
    });
    assert.equal(updated.body, 'Rename x to total.');
    assert.equal(updated.resolved, true);
    assert.equal(updated.resolvedBy, 'human');

    const reopened = await store.updateComment(targetRepo, branch, added.id, {
      resolved: false,
    });
    assert.equal(reopened.resolved, false);
    assert.equal(reopened.resolvedBy, null);

    await store.setFileViewed(targetRepo, branch, 'src/app.js', {
      shaOrHash: 'hash-v1',
      viewed: true,
    });
    let state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.viewed['src/app.js'].shaOrHash, 'hash-v1');
    assert.ok(state.viewed['src/app.js'].viewedAt);

    await store.setFileViewed(targetRepo, branch, 'src/app.js', {
      shaOrHash: 'hash-v1',
      viewed: false,
    });
    state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.viewed['src/app.js'], undefined);

    assert.equal(await store.deleteComment(targetRepo, branch, added.id), true);
    assert.equal(await store.deleteComment(targetRepo, branch, 'missing-id'), false);
    assert.equal(store.loadBranchState(targetRepo, branch).comments.length, 0);
  });

  it('createReviewRound filters unsent unresolved comments by default, writes external artifacts only, and registers open-rounds.json', async () => {
    const cUnsent = await store.addComment(targetRepo, branch, {
      filePath: 'src/a.js',
      side: 'additions',
      lineNumber: 10,
      quote: 'foo()',
      anchor: { before: [], after: [] },
      body: 'Should be in round 1.',
    });
    const cResolved = await store.addComment(targetRepo, branch, {
      filePath: 'src/b.js',
      side: 'additions',
      lineNumber: 2,
      quote: 'bar()',
      anchor: { before: [], after: [] },
      body: 'Already resolved.',
    });
    await store.updateComment(targetRepo, branch, cResolved.id, { resolved: true });

    const { round: rCopy } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'copy',
      preReviewSha: 'aaa1111',
      commentIds: [],
    });
    assert.equal(rCopy.roundId, 'round-1');
    assert.equal(rCopy.status, 'exported');
    assert.equal(store.getOpenRoundForConversation(convId), null);

    // Add a comment stamped with round-1 to verify it is excluded from round-2 default selection.
    const cAlreadySent = await store.addComment(targetRepo, branch, {
      filePath: 'src/c.js',
      side: 'additions',
      lineNumber: 5,
      quote: 'baz()',
      anchor: { before: [], after: [] },
      body: 'Already sent.',
      roundId: 'round-1',
    });

    const { round, markdown } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'bbb2222',
      generalNote: 'Please keep changes minimal.',
    });

    assert.equal(round.roundId, 'round-2');
    assert.equal(round.index, 2);
    assert.equal(round.status, 'open');
    assert.ok(fs.existsSync(round.exportJsonPath));
    assert.ok(fs.existsSync(round.exportMdPath));
    assert.equal(fs.readFileSync(round.exportMdPath, 'utf8'), markdown);
    assert.match(markdown, /Should be in round 1\./);
    assert.doesNotMatch(markdown, /Already resolved\./);
    assert.doesNotMatch(markdown, /Already sent\./);
    assert.match(markdown, /Please keep changes minimal\./);

    // Zero files written into target repository.
    assert.deepEqual(listFilesRecursive(targetRepo), []);

    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);
    assert.equal(openEntry.roundId, 'round-2');
    assert.equal(openEntry.index, 2);
    assert.equal(openEntry.repoRoot, targetRepo);
    assert.equal(openEntry.branch, branch);
    assert.equal(openEntry.preReviewSha, 'bbb2222');
    assert.ok(openEntry.resultPath.endsWith('round-2-result.json'));

    const state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.comments.find((c) => c.id === cUnsent.id).roundId, 'round-2');
    assert.equal(state.comments.find((c) => c.id === cResolved.id).roundId, null);
    assert.equal(state.comments.find((c) => c.id === cAlreadySent.id).roundId, 'round-1');
  });

  it('markRoundFailed removes open-rounds entry, marks round failed, and resets comment.roundId to null', async () => {
    const comment = await store.addComment(targetRepo, branch, {
      filePath: 'src/retry.js',
      side: 'additions',
      lineNumber: 7,
      quote: 'throw new Error("x")',
      anchor: { before: [], after: [] },
      body: 'Handle gracefully.',
    });

    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'plan',
      preReviewSha: 'ccc3333',
    });
    assert.ok(store.getOpenRoundForConversation(convId));

    const afterFail = await store.markRoundFailed(targetRepo, branch, convId, round.roundId);
    assert.equal(store.getOpenRoundForConversation(convId), null);
    assert.equal(afterFail.rounds.find((r) => r.roundId === round.roundId).status, 'failed');
    assert.equal(afterFail.comments.find((c) => c.id === comment.id).roundId, null);

    // Retrying should pick up the reset comment again.
    const retry = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'ccc3333',
    });
    assert.match(retry.markdown, /Handle gracefully\./);
    assert.equal(
      store.loadBranchState(targetRepo, branch).comments.find((c) => c.id === comment.id).roundId,
      retry.round.roundId,
    );
  });

  it('ingestPendingRoundResults transitions round open -> completed, writes provenance, clears open-rounds, and removes result file', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'ddd4444',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);

    const beforeSig = store.getStateSignature(targetRepo, branch);
    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'ddd4444',
        postReviewSha: 'fff6666',
        reportedShas: ['eee5555', 'fff6666'],
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );
    const pendingSig = store.getStateSignature(targetRepo, branch);
    assert.notEqual(pendingSig, beforeSig);

    const ingestResult = await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(ingestResult.ingestedCount, 1);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    assert.equal(store.getOpenRoundForConversation(convId), null);

    const state = store.loadBranchState(targetRepo, branch);
    const completed = state.rounds.find((r) => r.roundId === round.roundId);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.postReviewSha, 'fff6666');
    assert.deepEqual(completed.reportedShas, ['eee5555', 'fff6666']);
    assert.equal(state.provenance['eee5555'].kind, 'review-followup');
    assert.equal(state.provenance['eee5555'].roundId, round.roundId);
    assert.equal(state.provenance['fff6666'].kind, 'review-followup');

    assert.equal(listFilesRecursive(dataDir).filter((f) => f.endsWith('.tmp')).length, 0);
  });

  it('closeOrReclassifyRound closes an open round and reclassifies removed SHAs to one-off or plan', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '1000000',
    });
    assert.ok(store.getOpenRoundForConversation(convId));

    const closed = await store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'close',
      keepShas: ['2000000', '3000000', '4000000'],
    });
    assert.equal(store.getOpenRoundForConversation(convId), null);
    assert.equal(closed.round.status, 'completed');
    assert.equal(closed.round.postReviewSha, '4000000');
    assert.deepEqual(closed.round.reportedShas, ['2000000', '3000000', '4000000']);

    let state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.provenance['2000000'].kind, 'review-followup');
    assert.equal(state.provenance['3000000'].kind, 'review-followup');
    assert.equal(state.provenance['4000000'].kind, 'review-followup');

    // Reclassify 3000000 -> one-off (deleted from provenance) while keeping 2000000 and 4000000.
    const recOneOff = await store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'reclassify',
      keepShas: ['2000000', '4000000'],
      reclassifyKind: 'one-off',
    });
    assert.deepEqual(recOneOff.round.reportedShas, ['2000000', '4000000']);
    state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.provenance['3000000'], undefined);
    assert.equal(state.provenance['2000000'].kind, 'review-followup');

    // Reclassify 4000000 -> plan (kind becomes 'plan').
    const recPlan = await store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'reclassify',
      keepShas: ['2000000'],
      reclassifyKind: 'plan',
    });
    assert.deepEqual(recPlan.round.reportedShas, ['2000000']);
    assert.equal(recPlan.round.postReviewSha, '2000000');
    state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.provenance['4000000'].kind, 'plan');
    assert.equal(state.provenance['2000000'].kind, 'review-followup');
  });

  it('renders deterministic Markdown grouping general, file-level, and line/range comments', () => {
    const md = renderRoundMarkdown({
      round: {
        roundId: 'round-3',
        index: 3,
        createdAt: '2026-12-23T12:00:00.000Z',
        mode: 'quick-fix',
        preReviewSha: 'deadbeef',
      },
      repoRoot: targetRepo,
      branch,
      generalNote: 'Focus on error handling.',
      comments: [
        {
          id: 'c1',
          filePath: 'src/z.js',
          side: 'additions',
          lineNumber: 20,
          endLineNumber: 22,
          quote: '```js\nconst a = 1;\n```',
          body: 'Fix fence escaping.',
        },
        {
          id: 'c2',
          filePath: 'src/a.js',
          side: 'additions',
          lineNumber: 0,
          quote: '',
          body: 'Split this module.',
        },
        {
          id: 'c3',
          filePath: '',
          side: 'additions',
          lineNumber: 0,
          quote: '',
          body: 'Add integration test.',
        },
      ],
    });

    assert.match(md, /# Review Round 3/);
    assert.match(md, /## General Note[\s\S]*Focus on error handling\./);
    assert.match(md, /## General Comments[\s\S]*Add integration test\./);
    assert.match(md, /## File-Level Comments[\s\S]*src\/a\.js[\s\S]*Split this module\./);
    assert.match(md, /## Line Comments[\s\S]*src\/z\.js:20-22 \(additions\)/);
    assert.match(md, /````\n```js\nconst a = 1;\n```\n````/);
  });

  it('sorts multi-comment ties by canonical backend keys ignoring createdAt and matches preview body', () => {
    const comments = [
      {
        id: 'gen-b',
        filePath: '',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        body: 'General B (earlier timestamp)',
        createdAt: '2026-01-01T00:00:01Z',
      },
      {
        id: 'gen-a',
        filePath: '',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        body: 'General A (later timestamp)',
        createdAt: '2026-01-01T00:00:09Z',
      },
      {
        id: 'file-b',
        filePath: 'src/a.js',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        body: 'File B (earlier timestamp)',
        createdAt: '2026-01-01T00:00:02Z',
      },
      {
        id: 'file-a',
        filePath: 'src/a.js',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        body: 'File A (later timestamp)',
        createdAt: '2026-01-01T00:00:08Z',
      },
      {
        id: 'line-range',
        filePath: 'src/b.js',
        side: 'additions',
        lineNumber: 10,
        endLineNumber: 12,
        quote: 'range()',
        body: 'Line 10-12 additions (earliest timestamp)',
        createdAt: '2026-01-01T00:00:01Z',
      },
      {
        id: 'line-del',
        filePath: 'src/b.js',
        side: 'deletions',
        lineNumber: 10,
        quote: 'old()',
        body: 'Line 10 deletions (early timestamp)',
        createdAt: '2026-01-01T00:00:02Z',
      },
      {
        id: 'line-add-b',
        filePath: 'src/b.js',
        side: 'additions',
        lineNumber: 10,
        quote: 'newB()',
        body: 'Line 10 additions B (mid timestamp)',
        createdAt: '2026-01-01T00:00:03Z',
      },
      {
        id: 'line-add-a',
        filePath: 'src/b.js',
        side: 'additions',
        lineNumber: 10,
        quote: 'newA()',
        body: 'Line 10 additions A (latest timestamp)',
        createdAt: '2026-01-01T00:00:09Z',
      },
    ];

    const generalNote = 'Verify ordering parity.';
    const roundMd = renderRoundMarkdown({
      round: {
        roundId: 'round-4',
        index: 4,
        createdAt: '2026-12-23T12:00:00.000Z',
        mode: 'quick-fix',
        preReviewSha: 'deadbeef',
      },
      repoRoot: targetRepo,
      branch,
      comments,
      generalNote,
    });
    const previewMd = buildRoundMarkdownPreview({ comments, generalNote });

    assert.equal(store.renderRoundMarkdown, renderRoundMarkdown);
    assert.ok(roundMd.endsWith('\n'));
    assert.ok(!previewMd.endsWith('\n'));

    const bodyMarker = `- **Comments:** ${comments.length}`;
    const roundBody = roundMd.slice(roundMd.indexOf(bodyMarker));
    const previewBody = previewMd.slice(previewMd.indexOf(bodyMarker));
    assert.equal(roundBody, `${previewBody}\n`);

    const expectedOrder = [
      '- [id: gen-a] General A (later timestamp)',
      '- [id: gen-b] General B (earlier timestamp)',
      '- [id: file-a] File A (later timestamp)',
      '- [id: file-b] File B (earlier timestamp)',
      '[id: line-add-a] Line 10 additions A (latest timestamp)',
      '[id: line-add-b] Line 10 additions B (mid timestamp)',
      '[id: line-del] Line 10 deletions (early timestamp)',
      '[id: line-range] Line 10-12 additions (earliest timestamp)',
    ];
    let prevIdx = -1;
    for (const marker of expectedOrder) {
      const idx = previewMd.indexOf(marker);
      assert.ok(idx > prevIdx, `Expected "${marker}" to appear after previous item`);
      prevIdx = idx;
    }
  });

  it('does not delete another repo open-rounds entry on round-1 collision in ingestPendingRoundResults or markRoundFailed', async () => {
    const repoB = path.join(tmpRoot, 'repo-b');
    fs.mkdirSync(repoB, { recursive: true });

    const { round: roundA } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'aaaa111',
    });
    assert.equal(roundA.roundId, 'round-1');

    // Repo B overwrites open-rounds[convId] with its own round-1.
    const { round: roundB } = await store.createReviewRound(repoB, 'main', {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'bbbb111',
    });
    assert.equal(roundB.roundId, 'round-1');
    const openBefore = store.getOpenRoundForConversation(convId);
    assert.equal(openBefore.repoRoot, repoB);

    // Repo A ingests a result for its own round-1.
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    const resultPathA = path.join(dataDir, 'reviews', repoHash, branchSlug, 'round-1-result.json');
    fs.writeFileSync(
      resultPathA,
      JSON.stringify({
        roundId: 'round-1',
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'aaaa111',
        postReviewSha: 'aaaa222',
        reportedShas: ['aaaa222'],
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );

    await store.ingestPendingRoundResults(targetRepo, branch);
    const openAfterIngest = store.getOpenRoundForConversation(convId);
    assert.ok(openAfterIngest, 'Repo B open round should still exist after Repo A ingest');
    assert.equal(openAfterIngest.repoRoot, repoB);

    // Repo A markRoundFailed should also not delete Repo B open round.
    await store.markRoundFailed(targetRepo, branch, convId, 'round-1');
    const openAfterFail = store.getOpenRoundForConversation(convId);
    assert.ok(openAfterFail, 'Repo B open round should still exist after Repo A markRoundFailed');
    assert.equal(openAfterFail.repoRoot, repoB);
  });

  it('markRoundFailed does not ingest a racing result file and cleans up matching result and provenance entries', async () => {
    const comment = await store.addComment(targetRepo, branch, {
      filePath: 'src/race.js',
      side: 'additions',
      lineNumber: 3,
      quote: 'x()',
      anchor: { before: [], after: [] },
      body: 'Fix race.',
    });
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '1111000',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);

    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: '1111000',
        postReviewSha: '2222000',
        reportedShas: ['2222000'],
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );

    const state = await store.markRoundFailed(targetRepo, branch, convId, round.roundId);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    assert.equal(state.rounds.find((r) => r.roundId === round.roundId).status, 'failed');
    assert.equal(state.provenance['2222000'], undefined);
    assert.equal(state.comments.find((c) => c.id === comment.id).roundId, null);
    assert.equal(store.getOpenRoundForConversation(convId), null);
  });

  it('supports awaiting_reply transition and subsequent completion in ingestPendingRoundResults', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '1000abc',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);

    // First Stop hook writes awaiting_reply with empty reportedShas.
    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: '1000abc',
        postReviewSha: '1000abc',
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );

    const firstIngest = await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(firstIngest.ingestedCount, 1);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    assert.ok(
      store.getOpenRoundForConversation(convId),
      'open-rounds entry must remain on awaiting_reply',
    );

    let state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.rounds.find((r) => r.roundId === round.roundId).status, 'awaiting_reply');

    // Follow-up Stop hook writes landed commit SHAs.
    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: '1000abc',
        postReviewSha: '2000def',
        reportedShas: ['2000def'],
        recordedAt: '2026-12-23T12:05:00.000Z',
      }),
    );

    const secondIngest = await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(secondIngest.ingestedCount, 1);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    assert.equal(store.getOpenRoundForConversation(convId), null);

    state = store.loadBranchState(targetRepo, branch);
    const done = state.rounds.find((r) => r.roundId === round.roundId);
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.reportedShas, ['2000def']);
    assert.equal(done.postReviewSha, '2000def');
    assert.equal(state.provenance['2000def'].kind, 'review-followup');
  });

  it('ignores late result files for already-completed or failed rounds while unlinking them', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'aaa0000',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);

    // Complete via closeOrReclassifyRound.
    await store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'close',
      keepShas: ['bbb0000'],
    });

    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'aaa0000',
        postReviewSha: 'ccc0000',
        reportedShas: ['ccc0000'],
        recordedAt: '2026-12-23T12:10:00.000Z',
      }),
    );

    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(fs.existsSync(openEntry.resultPath), false);

    const state = store.loadBranchState(targetRepo, branch);
    const completed = state.rounds.find((r) => r.roundId === round.roundId);
    assert.equal(completed.status, 'completed');
    assert.deepEqual(completed.reportedShas, ['bbb0000']);
    assert.equal(state.provenance['ccc0000'], undefined);

    // Also test failed round ignores late result file and unlinks it.
    const { round: failedRound } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'ddd0000',
    });
    const failedOpen = store.getOpenRoundForConversation(convId);
    await store.markRoundFailed(targetRepo, branch, convId, failedRound.roundId);

    fs.writeFileSync(
      failedOpen.resultPath,
      JSON.stringify({
        roundId: failedRound.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'ddd0000',
        postReviewSha: 'eee0000',
        reportedShas: ['eee0000'],
        recordedAt: '2026-12-23T12:15:00.000Z',
      }),
    );

    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(fs.existsSync(failedOpen.resultPath), false);

    const stateAfter = store.loadBranchState(targetRepo, branch);
    assert.equal(stateAfter.rounds.find((r) => r.roundId === failedRound.roundId).status, 'failed');
    assert.equal(stateAfter.provenance['eee0000'], undefined);
  });

  it('deduplicates duplicate SHA entries in mergeSwarmProvenance before dirty-checking to avoid redundant writes', async () => {
    const payload = {
      baseSha: 'abc1234',
      landed: [
        { sha: '9999999', task: 'worker-a', wave: 'wave-1', seq: 1, time: '2026-12-23 10:00:00' },
        { sha: '9999999', task: 'worker-b', wave: 'wave-2', seq: 2, time: '2026-12-23 10:01:00' },
      ],
    };

    const first = await store.mergeSwarmProvenance(targetRepo, branch, convId, payload);
    assert.equal(first.provenance['9999999'].task, 'worker-b');
    assert.equal(first.provenance['9999999'].wave, 'wave-2');

    const sigAfterFirst = store.getStateSignature(targetRepo, branch);
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    const statePath = path.join(dataDir, 'state', repoHash, branchSlug, 'branch-state.json');
    const pastTime = new Date(Date.now() - 5000);
    fs.utimesSync(statePath, pastTime, pastTime);
    const mtimeBefore = fs.statSync(statePath).mtimeMs;
    const sigBefore = store.getStateSignature(targetRepo, branch);
    assert.notEqual(sigBefore, sigAfterFirst);

    await store.mergeSwarmProvenance(targetRepo, branch, convId, payload);
    const mtimeAfter = fs.statSync(statePath).mtimeMs;
    assert.equal(
      mtimeAfter,
      mtimeBefore,
      'branch-state.json should not be rewritten on identical duplicate SHA merge',
    );
  });

  it('closeOrReclassifyRound closes awaiting_reply rounds and rejects missing/invalid reclassifyKind with EINVAL', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '1000000',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: '1000000',
        postReviewSha: '1000000',
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );
    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(
      store.loadBranchState(targetRepo, branch).rounds.find((r) => r.roundId === round.roundId)
        .status,
      'awaiting_reply',
    );

    const closed = await store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'close',
      keepShas: ['2000000'],
    });
    assert.equal(closed.round.status, 'completed');
    assert.equal(store.getOpenRoundForConversation(convId), null);

    await assert.rejects(
      () =>
        store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
          action: 'reclassify',
          keepShas: [],
        }),
      (err) => err && err.code === 'EINVAL',
    );

    await assert.rejects(
      () =>
        store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
          action: 'reclassify',
          keepShas: [],
          reclassifyKind: 'invalid-kind',
        }),
      (err) => err && err.code === 'EINVAL',
    );
  });

  it('stamps status=awaiting_reply only on matching (repoHash, branchSlug, roundId) open-rounds entry and persists unbornHead', async () => {
    const repoB = path.join(tmpRoot, 'repo-b-await');
    fs.mkdirSync(repoB, { recursive: true });

    const { round: roundA } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: null,
      unbornHead: false,
    });
    assert.equal(roundA.roundId, 'round-1');
    const openA = store.getOpenRoundForConversation(convId);
    assert.equal(openA.unbornHead, false);

    // Repo B overwrites open-rounds[convId] with its own round-1.
    const convA = '22222222-3333-4444-5555-666666666666';
    const { round: roundA2 } = await store.createReviewRound(targetRepo, 'other-branch', {
      conversationId: convA,
      mode: 'quick-fix',
      preReviewSha: 'aaa1111',
    });
    assert.equal(roundA2.roundId, 'round-1');

    await store.createReviewRound(repoB, 'main', {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'bbb1111',
    });

    // Repo A (branch) ingests awaiting_reply for round-1; Repo B's round-1 entry for convId must NOT be mutated.
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    fs.writeFileSync(
      path.join(dataDir, 'reviews', repoHash, branchSlug, 'round-1-result.json'),
      JSON.stringify({
        roundId: 'round-1',
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: null,
        postReviewSha: null,
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );
    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(store.getOpenRoundForConversation(convId).repoRoot, repoB);
    assert.equal(store.getOpenRoundForConversation(convId).status, undefined);

    // Repo A (other-branch) ingests awaiting_reply for its own matching (repoHash, branchSlug, roundId).
    const keyA2 = normalizeRepoKey(targetRepo, 'other-branch');
    fs.writeFileSync(
      path.join(dataDir, 'reviews', keyA2.repoHash, keyA2.branchSlug, 'round-1-result.json'),
      JSON.stringify({
        roundId: 'round-1',
        conversationId: convA,
        repoRoot: targetRepo,
        branch: 'other-branch',
        preReviewSha: 'aaa1111',
        postReviewSha: 'aaa1111',
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: '2026-12-23T12:01:00.000Z',
      }),
    );
    await store.ingestPendingRoundResults(targetRepo, 'other-branch');
    assert.equal(store.getOpenRoundForConversation(convA).status, 'awaiting_reply');
  });

  it('prunes open-rounds.json entries older than 14 days when writing open rounds', async () => {
    const staleConvId = '99999999-8888-7777-6666-555555555555';
    const openRoundsPath = path.join(dataDir, 'open-rounds.json');
    fs.mkdirSync(dataDir, { recursive: true });
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const oneDayAgo = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    const recentConvId = '88888888-7777-6666-5555-444444444444';

    fs.writeFileSync(
      openRoundsPath,
      JSON.stringify(
        {
          [staleConvId]: {
            roundId: 'round-1',
            index: 1,
            repoRoot: targetRepo,
            branch: 'old-branch',
            repoHash: 'oldhash',
            branchSlug: 'old-branch',
            preReviewSha: '1111111',
            resultPath: path.join(
              dataDir,
              'reviews',
              'oldhash',
              'old-branch',
              'round-1-result.json',
            ),
            createdAt: fifteenDaysAgo,
          },
          [recentConvId]: {
            roundId: 'round-1',
            index: 1,
            repoRoot: targetRepo,
            branch: 'recent-branch',
            repoHash: 'rechash',
            branchSlug: 'recent-branch',
            preReviewSha: '2222222',
            resultPath: path.join(
              dataDir,
              'reviews',
              'rechash',
              'recent-branch',
              'round-1-result.json',
            ),
            createdAt: oneDayAgo,
          },
        },
        null,
        2,
      ),
    );

    await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '3333333',
    });

    assert.equal(store.getOpenRoundForConversation(staleConvId), null);
    assert.ok(store.getOpenRoundForConversation(recentConvId));
    assert.ok(store.getOpenRoundForConversation(convId));
  });

  it('invalidates stat-keyed cache on external edits and isolates caller mutations via structuredClone', async () => {
    await store.saveBaseRefOverride(targetRepo, branch, 'origin/main');
    const first = store.loadBranchState(targetRepo, branch);
    assert.equal(first.baseRefOverride, 'origin/main');

    // Mutating returned object must NOT affect cached state.
    first.baseRefOverride = 'mutated-by-caller';
    first.comments.push({ id: 'injected' });
    const second = store.loadBranchState(targetRepo, branch);
    assert.equal(second.baseRefOverride, 'origin/main');
    assert.equal(second.comments.length, 0);

    // Direct external write to branch-state.json must invalidate cache immediately.
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    const statePath = path.join(dataDir, 'state', repoHash, branchSlug, 'branch-state.json');
    const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    onDisk.baseRefOverride = 'origin/develop';
    fs.writeFileSync(statePath, JSON.stringify(onDisk, null, 2));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(statePath, future, future);

    const third = store.loadBranchState(targetRepo, branch);
    assert.equal(third.baseRefOverride, 'origin/develop');

    // Direct external round-N-result.json creation is NOT ingested by loadBranchState,
    // and is reported by hasPendingRoundResults until ingestPendingRoundResults runs.
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'aaa1111',
    });
    assert.equal(store.hasPendingRoundResults(targetRepo, branch), false);
    assert.equal(store.loadBranchState(targetRepo, branch).rounds[0].status, 'open');

    const resultPath = path.join(
      dataDir,
      'reviews',
      repoHash,
      branchSlug,
      `${round.roundId}-result.json`,
    );
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'aaa1111',
        postReviewSha: 'bbb2222',
        reportedShas: ['bbb2222'],
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );
    assert.equal(store.hasPendingRoundResults(targetRepo, branch), true);
    assert.equal(store.loadBranchState(targetRepo, branch).rounds[0].status, 'open');
    assert.equal(fs.existsSync(resultPath), true);

    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(store.hasPendingRoundResults(targetRepo, branch), false);
    const afterResult = store.loadBranchState(targetRepo, branch);
    assert.equal(afterResult.rounds[0].status, 'completed');
  });

  it('completes uncommitted rounds with outcome=completed, preserves round.turnId, keeps provenance clean, and clears open-rounds', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'abc0001',
    });
    assert.equal(round.turnId, null);
    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);

    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'abc0001',
        postReviewSha: 'abc0001',
        reportedShas: [],
        outcome: 'completed',
        changedFileCount: 2,
        turnId: 'turn-4',
        recordedAt: '2026-12-23T13:00:00.000Z',
      }),
    );

    const ingestResult = await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(ingestResult.ingestedCount, 1);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    assert.equal(store.getOpenRoundForConversation(convId), null);

    const state = store.loadBranchState(targetRepo, branch);
    const completed = state.rounds.find((r) => r.roundId === round.roundId);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.turnId, 'turn-4');
    assert.deepEqual(completed.reportedShas, []);
    assert.deepEqual(state.provenance, {});
  });

  it('keeps open-rounds and marks round awaiting_reply when outcome=awaiting_reply and changedFileCount=0', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'abc0002',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);

    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'abc0002',
        postReviewSha: 'abc0002',
        reportedShas: [],
        outcome: 'awaiting_reply',
        changedFileCount: 0,
        recordedAt: '2026-12-23T13:05:00.000Z',
      }),
    );

    const ingestResult = await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(ingestResult.ingestedCount, 1);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    const stillOpen = store.getOpenRoundForConversation(convId);
    assert.ok(stillOpen);
    assert.equal(stillOpen.status, 'awaiting_reply');

    const state = store.loadBranchState(targetRepo, branch);
    const awaiting = state.rounds.find((r) => r.roundId === round.roundId);
    assert.equal(awaiting.status, 'awaiting_reply');
  });

  it('changes getStateSignature when turns.json is created or updated', () => {
    const sigMissing = store.getStateSignature(targetRepo, branch);
    assert.match(sigMissing, /\|turns:none$/);

    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    const turnsPath = path.join(dataDir, 'state', repoHash, branchSlug, 'turns.json');
    fs.mkdirSync(path.dirname(turnsPath), { recursive: true });
    fs.writeFileSync(turnsPath, JSON.stringify({ version: 1, nextIndex: 1, turns: [] }));

    const sigCreated = store.getStateSignature(targetRepo, branch);
    assert.notEqual(sigCreated, sigMissing);
    assert.doesNotMatch(sigCreated, /\|turns:none$/);

    fs.writeFileSync(
      turnsPath,
      JSON.stringify({ version: 1, nextIndex: 2, turns: [{ turnId: 'turn-1' }] }),
    );
    const sigUpdated = store.getStateSignature(targetRepo, branch);
    assert.notEqual(sigUpdated, sigCreated);
  });

  it('closeOrReclassifyRound closes an open or awaiting_reply round cleanly with keepShas=[] and clears open-rounds', async () => {
    const { round: openRound } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'def0001',
    });
    assert.ok(store.getOpenRoundForConversation(convId));

    const closedOpen = await store.closeOrReclassifyRound(targetRepo, branch, openRound.roundId, {
      action: 'close',
      keepShas: [],
    });
    assert.equal(closedOpen.round.status, 'completed');
    assert.deepEqual(closedOpen.round.reportedShas, []);
    assert.equal(closedOpen.round.postReviewSha, 'def0001');
    assert.equal(store.getOpenRoundForConversation(convId), null);

    const { round: awaitingRound } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'def0002',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: awaitingRound.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'def0002',
        postReviewSha: 'def0002',
        reportedShas: [],
        outcome: 'awaiting_reply',
        changedFileCount: 0,
        recordedAt: '2026-12-23T13:10:00.000Z',
      }),
    );
    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(
      store
        .loadBranchState(targetRepo, branch)
        .rounds.find((r) => r.roundId === awaitingRound.roundId).status,
      'awaiting_reply',
    );

    const closedAwaiting = await store.closeOrReclassifyRound(
      targetRepo,
      branch,
      awaitingRound.roundId,
      {
        action: 'close',
        keepShas: [],
      },
    );
    assert.equal(closedAwaiting.round.status, 'completed');
    assert.deepEqual(closedAwaiting.round.reportedShas, []);
    assert.equal(closedAwaiting.round.postReviewSha, 'def0002');
    assert.equal(store.getOpenRoundForConversation(convId), null);
  });

  it('importFindings imports proposed findings, computes fingerprints, dedups unsent items, respects dismissed, and honors replaceProposedForSource', async () => {
    const first = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: [
        {
          filePath: 'src/a.js',
          lineNumber: 10,
          side: 'additions',
          severity: 'critical',
          category: 'Bug',
          quote: 'boom()',
          anchor: { before: [], after: [] },
          body: 'Handle null input',
        },
        {
          filePath: 'src/b.js',
          lineNumber: 5,
          severity: 'warning',
          body: 'Avoid duplicate work',
        },
      ],
    });
    assert.equal(first.imported, 2);
    assert.equal(first.skippedDuplicate, 0);
    assert.equal(first.skippedDismissed, 0);
    assert.equal(first.replaced, 0);
    assert.equal(first.commentIds.length, 2);
    assert.equal(first.comments[0].author, 'agent');
    assert.equal(first.comments[0].triageStatus, 'proposed');
    assert.equal(first.comments[0].source, 'software-review');
    assert.match(first.comments[0].fingerprint, /^[0-9a-f]{16}$/);
    assert.match(first.comments[1].fingerprint, /^[0-9a-f]{16}$/);

    // Re-import identical findings -> skippedDuplicate: 2.
    const dup = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: [
        {
          filePath: 'src/a.js',
          lineNumber: 10,
          side: 'additions',
          severity: 'critical',
          category: 'Bug',
          body: 'Handle null input',
        },
        {
          filePath: 'src/b.js',
          lineNumber: 5,
          severity: 'warning',
          body: 'Avoid duplicate work',
        },
      ],
    });
    assert.equal(dup.imported, 0);
    assert.equal(dup.skippedDuplicate, 2);
    assert.equal(dup.skippedDismissed, 0);

    // Dismiss the first finding, approve the second.
    const [id1, id2] = first.commentIds;
    await store.triageComment(targetRepo, branch, id1, { action: 'dismiss' });
    await store.triageComment(targetRepo, branch, id2, { action: 'approve' });

    // Re-import by default must skip dismissed without resurrecting it.
    const skipDismissed = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: [
        {
          filePath: 'src/a.js',
          lineNumber: 10,
          side: 'additions',
          severity: 'critical',
          body: 'Handle null input',
        },
      ],
    });
    assert.equal(skipDismissed.imported, 0);
    assert.equal(skipDismissed.skippedDismissed, 1);
    assert.equal(
      store.loadBranchState(targetRepo, branch).comments.find((c) => c.id === id1).triageStatus,
      'dismissed',
    );

    // Re-import with forceReopenDismissed mutates in place with zero duplicate rows.
    const reopened = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      forceReopenDismissed: true,
      findings: [
        {
          filePath: 'src/a.js',
          lineNumber: 10,
          side: 'additions',
          severity: 'warning',
          category: 'Updated',
          body: 'Handle null input',
        },
      ],
    });
    assert.equal(reopened.imported, 1);
    assert.deepEqual(reopened.commentIds, [id1]);
    const afterReopen = store.loadBranchState(targetRepo, branch).comments;
    assert.equal(afterReopen.length, 2);
    const reopenedComment = afterReopen.find((c) => c.id === id1);
    assert.equal(reopenedComment.triageStatus, 'proposed');
    assert.equal(reopenedComment.severity, 'warning');
    assert.equal(reopenedComment.category, 'Updated');

    // Add a proposed finding from another source and a human comment.
    await store.importFindings(targetRepo, branch, {
      source: 'blast-radius',
      findings: [{ filePath: 'src/c.js', lineNumber: 1, severity: 'note', body: 'Other source' }],
    });
    await store.addComment(targetRepo, branch, {
      filePath: 'src/h.js',
      lineNumber: 2,
      body: 'Human comment',
    });

    // replaceProposedForSource replaces only unsent proposed software-review items.
    const replaced = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      replaceProposedForSource: true,
      findings: [
        { filePath: 'src/new.js', lineNumber: 8, severity: 'suggestion', body: 'Fresh finding' },
      ],
    });
    assert.equal(replaced.replaced, 1);
    assert.equal(replaced.imported, 1);

    const finalComments = store.loadBranchState(targetRepo, branch).comments;
    assert.equal(
      finalComments.find((c) => c.id === id1),
      undefined,
    );
    assert.equal(finalComments.find((c) => c.id === id2).triageStatus, 'approved');
    assert.ok(finalComments.some((c) => c.source === 'blast-radius'));
    assert.ok(finalComments.some((c) => c.body === 'Human comment'));
    assert.ok(finalComments.some((c) => c.body === 'Fresh finding'));
  });

  it('supports triageComment and bulkTriageComments scoped by source and severity', async () => {
    const imported = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: [
        { filePath: 'src/1.js', lineNumber: 1, severity: 'critical', body: 'SR critical' },
        { filePath: 'src/2.js', lineNumber: 2, severity: 'warning', body: 'SR warning' },
      ],
    });
    const importedBR = await store.importFindings(targetRepo, branch, {
      source: 'blast-radius',
      findings: [
        { filePath: 'src/3.js', lineNumber: 3, severity: 'critical', body: 'BR critical' },
        { filePath: 'src/4.js', lineNumber: 4, severity: 'warning', body: 'BR warning' },
      ],
    });

    // Edit and approve single finding.
    const edited = await store.triageComment(targetRepo, branch, imported.commentIds[1], {
      action: 'approve',
      body: 'SR warning (edited)',
    });
    assert.equal(edited.triageStatus, 'approved');
    assert.equal(edited.body, 'SR warning (edited)');

    // Reopen proposed.
    const back = await store.triageComment(targetRepo, branch, imported.commentIds[1], {
      action: 'reopen_proposed',
    });
    assert.equal(back.triageStatus, 'proposed');

    // Invalid action throws INVALID_TRIAGE_ACTION.
    await assert.rejects(
      () => store.triageComment(targetRepo, branch, imported.commentIds[0], { action: 'bogus' }),
      (err) => err && err.code === 'INVALID_TRIAGE_ACTION',
    );

    // Human comment cannot be triaged.
    const human = await store.addComment(targetRepo, branch, {
      filePath: 'src/h.js',
      lineNumber: 1,
      body: 'Human note',
    });
    await assert.rejects(
      () => store.triageComment(targetRepo, branch, human.id, { action: 'dismiss' }),
      (err) => err && err.code === 'INVALID_TRIAGE_ACTION',
    );

    // Bulk approve scoped by source + severity.
    const bulkBoth = await store.bulkTriageComments(targetRepo, branch, {
      action: 'approve',
      source: 'blast-radius',
      severity: 'critical',
    });
    assert.equal(bulkBoth.updatedCount, 1);
    assert.equal(bulkBoth.comments[0].id, importedBR.commentIds[0]);

    // Bulk dismiss scoped by source.
    const bulkSource = await store.bulkTriageComments(targetRepo, branch, {
      action: 'dismiss',
      source: 'software-review',
    });
    assert.equal(bulkSource.updatedCount, 2);

    // Bulk approve scoped by severity only.
    const bulkSeverity = await store.bulkTriageComments(targetRepo, branch, {
      action: 'approve',
      severity: 'warning',
    });
    assert.equal(bulkSeverity.updatedCount, 1);
    assert.equal(bulkSeverity.comments[0].id, importedBR.commentIds[1]);
  });

  it('replyToComment and resolveCommentByAgent allow human/approved targets and reject proposed, dismissed, and child replies', async () => {
    const human = await store.addComment(targetRepo, branch, {
      filePath: 'src/h.js',
      lineNumber: 12,
      endLineNumber: 14,
      side: 'additions',
      quote: 'const x = 1;',
      anchor: { before: ['// a'], after: ['// b'] },
      body: 'Please fix x',
    });
    const imported = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: [
        { filePath: 'src/a.js', lineNumber: 5, severity: 'warning', body: 'Proposed item' },
        { filePath: 'src/b.js', lineNumber: 6, severity: 'note', body: 'Dismissed item' },
        { filePath: 'src/c.js', lineNumber: 7, severity: 'critical', body: 'Approved item' },
      ],
    });
    const [proposedId, dismissedId, approvedId] = imported.commentIds;
    await store.triageComment(targetRepo, branch, dismissedId, { action: 'dismiss' });
    await store.triageComment(targetRepo, branch, approvedId, { action: 'approve' });

    const reply = await store.replyToComment(targetRepo, branch, human.id, {
      body: 'Fixed in helper.',
    });
    assert.equal(reply.parentId, human.id);
    assert.equal(reply.author, 'agent');
    assert.equal(reply.filePath, 'src/h.js');
    assert.equal(reply.lineNumber, 12);
    assert.equal(reply.endLineNumber, 14);
    assert.equal(reply.quote, 'const x = 1;');
    assert.deepEqual(reply.anchor, { before: ['// a'], after: ['// b'] });

    const resolved = await store.resolveCommentByAgent(targetRepo, branch, approvedId, {
      resolutionNote: 'Added guard and tests.',
    });
    assert.equal(resolved.comment.resolved, true);
    assert.equal(resolved.comment.resolvedBy, 'agent');
    assert.ok(resolved.reply);
    assert.equal(resolved.reply.parentId, approvedId);
    assert.equal(resolved.reply.author, 'agent');
    assert.equal(resolved.reply.body, 'Added guard and tests.');

    for (const forbiddenId of [proposedId, dismissedId]) {
      await assert.rejects(
        () => store.replyToComment(targetRepo, branch, forbiddenId, { body: 'Nope' }),
        (err) => err && err.code === 'FORBIDDEN_TRIAGE_MUTATION',
      );
      await assert.rejects(
        () => store.resolveCommentByAgent(targetRepo, branch, forbiddenId, {}),
        (err) => err && err.code === 'FORBIDDEN_TRIAGE_MUTATION',
      );
    }

    await assert.rejects(
      () => store.replyToComment(targetRepo, branch, reply.id, { body: 'Nested reply' }),
      (err) => err && err.code === 'INVALID_COMMENT_TARGET',
    );
    await assert.rejects(
      () => store.resolveCommentByAgent(targetRepo, branch, reply.id, {}),
      (err) => err && err.code === 'INVALID_COMMENT_TARGET',
    );
  });

  it('deleteComment cascades deletion to linked parentId replies', async () => {
    const parent = await store.addComment(targetRepo, branch, {
      filePath: 'src/p.js',
      lineNumber: 3,
      body: 'Parent',
    });
    const other = await store.addComment(targetRepo, branch, {
      filePath: 'src/q.js',
      lineNumber: 4,
      body: 'Other',
    });
    await store.replyToComment(targetRepo, branch, parent.id, { body: 'Reply 1' });
    await store.replyToComment(targetRepo, branch, parent.id, { body: 'Reply 2' });
    const otherReply = await store.replyToComment(targetRepo, branch, other.id, {
      body: 'Other reply',
    });

    assert.equal(await store.deleteComment(targetRepo, branch, parent.id), true);
    const remaining = store.loadBranchState(targetRepo, branch).comments;
    assert.deepEqual(remaining.map((c) => c.id).sort(), [other.id, otherReply.id].sort());
  });

  it('createReviewRound enforces canonical eligibility and passes diffFilePaths to renderRoundMarkdown', async () => {
    const humanResolved = await store.addComment(targetRepo, branch, {
      filePath: 'src/in-diff.js',
      lineNumber: 1,
      body: 'Human resolved',
    });
    await store.updateComment(targetRepo, branch, humanResolved.id, { resolved: true });
    const humanReply = await store.replyToComment(targetRepo, branch, humanResolved.id, {
      body: 'Agent note',
    });

    const imported = await store.importFindings(targetRepo, branch, {
      source: 'blast-radius',
      findings: [
        { filePath: 'src/in-diff.js', lineNumber: 2, severity: 'warning', body: 'Proposed skip' },
        { filePath: 'src/outside.js', lineNumber: 3, severity: 'critical', body: 'Dismissed skip' },
        {
          filePath: 'src/outside.js',
          lineNumber: 9,
          severity: 'warning',
          category: 'Caller',
          body: 'Approved outside diff',
        },
      ],
    });
    const [proposedId, dismissedId, approvedOutsideId] = imported.commentIds;
    await store.triageComment(targetRepo, branch, dismissedId, { action: 'dismiss' });
    await store.triageComment(targetRepo, branch, approvedOutsideId, { action: 'approve' });

    // Omitted commentIds sends only sendable comment (approvedOutsideId).
    const round1 = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'aaa1111',
      diffFilePaths: new Set(['src/in-diff.js']),
    });
    assert.match(round1.markdown, /Approved outside diff/);
    assert.match(round1.markdown, /\(outside diff\)/);
    assert.doesNotMatch(round1.markdown, /Proposed skip/);
    assert.doesNotMatch(round1.markdown, /Dismissed skip/);
    assert.doesNotMatch(round1.markdown, /Agent note/);
    assert.doesNotMatch(round1.markdown, /Human resolved/);

    // Explicit commentIds may re-include resolved / previously sent human or approved comments.
    const round2 = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'copy',
      preReviewSha: 'aaa1111',
      commentIds: [humanResolved.id, approvedOutsideId],
      diffFilePaths: new Set(['src/in-diff.js']),
    });
    assert.match(round2.markdown, /Human resolved/);
    assert.match(round2.markdown, /Approved outside diff/);

    // Explicit commentIds must reject unknown, proposed, dismissed, and agent reply comments.
    for (const badId of ['missing-comment', proposedId, dismissedId, humanReply.id]) {
      await assert.rejects(
        () =>
          store.createReviewRound(targetRepo, branch, {
            conversationId: convId,
            mode: 'copy',
            preReviewSha: 'aaa1111',
            commentIds: [badId],
          }),
        (err) => err && err.code === 'INVALID_ROUND_COMMENTS',
      );
    }
  });

  it('serializes concurrent writes across two createStateStore instances without lost updates', async () => {
    const storeA = createStateStore(dataDir);
    const storeB = createStateStore(dataDir);
    const seed = await storeA.importFindings(targetRepo, branch, {
      source: 'seed',
      findings: [
        { filePath: 'src/seed.js', lineNumber: 1, severity: 'note', body: 'Seed finding' },
      ],
    });

    await Promise.all([
      storeA.importFindings(targetRepo, branch, {
        source: 'software-review',
        findings: Array.from({ length: 5 }, (_, i) => ({
          filePath: `src/a-${i}.js`,
          lineNumber: i + 1,
          severity: 'warning',
          body: `A finding ${i}`,
        })),
      }),
      storeB.addComment(targetRepo, branch, { filePath: 'src/h1.js', lineNumber: 1, body: 'H1' }),
      storeA.addComment(targetRepo, branch, { filePath: 'src/h2.js', lineNumber: 2, body: 'H2' }),
      storeB.triageComment(targetRepo, branch, seed.commentIds[0], { action: 'approve' }),
      storeB.importFindings(targetRepo, branch, {
        source: 'blast-radius',
        findings: Array.from({ length: 5 }, (_, i) => ({
          filePath: `src/b-${i}.js`,
          lineNumber: i + 1,
          severity: 'critical',
          body: `B finding ${i}`,
        })),
      }),
    ]);

    const finalState = storeA.loadBranchState(targetRepo, branch);
    assert.equal(finalState.comments.length, 13);
    assert.equal(
      finalState.comments.find((c) => c.id === seed.commentIds[0]).triageStatus,
      'approved',
    );
  });

  it('loadBranchState never mutates open-rounds.json or unlinks round-N-result.json', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '1234567',
    });
    const openRoundsPath = path.join(dataDir, 'open-rounds.json');
    const openBefore = fs.readFileSync(openRoundsPath, 'utf8');
    const openEntry = store.getOpenRoundForConversation(convId);

    fs.writeFileSync(
      openEntry.resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: convId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: '1234567',
        postReviewSha: '7654321',
        reportedShas: ['7654321'],
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );

    assert.equal(store.hasPendingRoundResults(targetRepo, branch), true);
    const loaded = store.loadBranchState(targetRepo, branch);
    assert.equal(loaded.rounds[0].status, 'open');
    assert.equal(fs.existsSync(openEntry.resultPath), true);
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), openBefore);

    const ingested = await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(ingested.ingestedCount, 1);
    assert.equal(store.hasPendingRoundResults(targetRepo, branch), false);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    assert.equal(store.getOpenRoundForConversation(convId), null);
  });

  it('serializes concurrent open-rounds.json mutations across different repos and branches without lost updates', async () => {
    const repoB = path.join(tmpRoot, 'repo-b-concurrent');
    fs.mkdirSync(repoB, { recursive: true });
    const storeA = createStateStore(dataDir);
    const storeB = createStateStore(dataDir);
    const convA = 'aaaaaaaa-1111-2222-3333-444444444444';
    const convB = 'bbbbbbbb-1111-2222-3333-444444444444';
    const convC = 'cccccccc-1111-2222-3333-444444444444';

    // Seed an existing open round on repoC so we can close it concurrently with creating rounds on A & B.
    const repoC = path.join(tmpRoot, 'repo-c-concurrent');
    fs.mkdirSync(repoC, { recursive: true });
    const { round: roundC } = await storeA.createReviewRound(repoC, 'main', {
      conversationId: convC,
      mode: 'quick-fix',
      preReviewSha: 'ccc1111',
    });

    await Promise.all([
      storeA.createReviewRound(targetRepo, 'feat/a', {
        conversationId: convA,
        mode: 'quick-fix',
        preReviewSha: 'aaa1111',
      }),
      storeB.createReviewRound(repoB, 'feat/b', {
        conversationId: convB,
        mode: 'plan',
        preReviewSha: 'bbb1111',
      }),
      storeA.closeOrReclassifyRound(repoC, 'main', roundC.roundId, {
        action: 'close',
        keepShas: [],
      }),
    ]);

    const openRoundsPath = path.join(dataDir, 'open-rounds.json');
    const onDisk = JSON.parse(fs.readFileSync(openRoundsPath, 'utf8'));
    assert.ok(onDisk[convA], 'convA entry must be preserved');
    assert.ok(onDisk[convB], 'convB entry must be preserved');
    assert.equal(onDisk[convC], undefined, 'convC entry must be removed after close');
  });

  it('rejects concurrent and sequential open rounds when rejectIfOpen is true', async () => {
    const repoB = path.join(tmpRoot, 'repo-b-open-gate');
    fs.mkdirSync(repoB, { recursive: true });
    const storeA = createStateStore(dataDir);
    const storeB = createStateStore(dataDir);

    // 1. Concurrent calls across two different repos sharing the same conversationId.
    const results = await Promise.allSettled([
      storeA.createReviewRound(targetRepo, 'feat/gate-a', {
        conversationId: convId,
        mode: 'quick-fix',
        preReviewSha: '1111111',
        rejectIfOpen: true,
      }),
      storeB.createReviewRound(repoB, 'feat/gate-b', {
        conversationId: convId,
        mode: 'quick-fix',
        preReviewSha: '2222222',
        rejectIfOpen: true,
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one concurrent round should succeed');
    assert.equal(rejected.length, 1, 'exactly one concurrent round should fail');
    assert.equal(rejected[0].reason?.code, 'OPEN_ROUND_EXISTS');

    // 2. Same branch with an open round rejects even for a different conversationId.
    const otherConv = 'dddddddd-1111-2222-3333-444444444444';
    const winnerRepo = fulfilled[0].value.round.exportJsonPath.includes(
      normalizeRepoKey(targetRepo, 'feat/gate-a').repoHash,
    )
      ? { repo: targetRepo, br: 'feat/gate-a' }
      : { repo: repoB, br: 'feat/gate-b' };

    await assert.rejects(
      () =>
        storeA.createReviewRound(winnerRepo.repo, winnerRepo.br, {
          conversationId: otherConv,
          mode: 'plan',
          preReviewSha: '3333333',
          rejectIfOpen: true,
        }),
      (err) => err && err.code === 'OPEN_ROUND_EXISTS',
    );

    // 3. Concurrent calls on the same branch with rejectIfOpen: true produce one success and one OPEN_ROUND_EXISTS.
    const convX = 'eeeeeeee-1111-2222-3333-444444444444';
    const convY = 'ffffffff-1111-2222-3333-444444444444';
    const sameBranchResults = await Promise.allSettled([
      storeA.createReviewRound(targetRepo, 'feat/same-branch-race', {
        conversationId: convX,
        mode: 'quick-fix',
        preReviewSha: '4444444',
        rejectIfOpen: true,
      }),
      storeB.createReviewRound(targetRepo, 'feat/same-branch-race', {
        conversationId: convY,
        mode: 'quick-fix',
        preReviewSha: '5555555',
        rejectIfOpen: true,
      }),
    ]);
    assert.equal(sameBranchResults.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(sameBranchResults.filter((r) => r.status === 'rejected').length, 1);
    assert.equal(
      sameBranchResults.find((r) => r.status === 'rejected').reason?.code,
      'OPEN_ROUND_EXISTS',
    );

    // 4. Branch with awaiting_reply round also throws OPEN_ROUND_EXISTS.
    const convWait = '12121212-1111-2222-3333-444444444444';
    const { round: waitingRound } = await storeA.createReviewRound(targetRepo, 'feat/await', {
      conversationId: convWait,
      mode: 'quick-fix',
      preReviewSha: '6666666',
      rejectIfOpen: true,
    });
    const openWait = storeA.getOpenRoundForConversation(convWait);
    fs.writeFileSync(
      openWait.resultPath,
      JSON.stringify({
        roundId: waitingRound.roundId,
        conversationId: convWait,
        repoRoot: targetRepo,
        branch: 'feat/await',
        preReviewSha: '6666666',
        postReviewSha: '6666666',
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );
    await storeA.ingestPendingRoundResults(targetRepo, 'feat/await');
    await assert.rejects(
      () =>
        storeA.createReviewRound(targetRepo, 'feat/await', {
          conversationId: '34343434-1111-2222-3333-444444444444',
          mode: 'quick-fix',
          preReviewSha: '6666666',
          rejectIfOpen: true,
        }),
      (err) => err && err.code === 'OPEN_ROUND_EXISTS',
    );
  });

  it('formats concise categorized INVALID_ROUND_COMMENTS messages instead of dumping all UUIDs', async () => {
    const imported21 = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: Array.from({ length: 21 }, (_, i) => ({
        filePath: `src/f-${i}.js`,
        lineNumber: i + 1,
        severity: 'warning',
        body: `Finding ${i}`,
      })),
    });

    await assert.rejects(
      () =>
        store.createReviewRound(targetRepo, branch, {
          conversationId: convId,
          mode: 'copy',
          preReviewSha: 'aaa1111',
          commentIds: imported21.commentIds,
        }),
      (err) => {
        assert.equal(err?.code, 'INVALID_ROUND_COMMENTS');
        assert.match(err.message, /21 selected comments are still proposed/i);
        assert.match(err.message, /approved before sending/i);
        assert.doesNotMatch(err.message, new RegExp(imported21.commentIds[5]));
        return true;
      },
    );

    // Mixed ineligible reasons including >3 missing IDs.
    const human = await store.addComment(targetRepo, branch, {
      filePath: 'src/h.js',
      lineNumber: 1,
      body: 'Human comment',
    });
    const reply = await store.replyToComment(targetRepo, branch, human.id, { body: 'Reply' });
    const dismissedId = imported21.commentIds[0];
    const proposedId = imported21.commentIds[1];
    await store.triageComment(targetRepo, branch, dismissedId, { action: 'dismiss' });

    const missingIds = ['miss-1', 'miss-2', 'miss-3', 'miss-4'];
    await assert.rejects(
      () =>
        store.createReviewRound(targetRepo, branch, {
          conversationId: convId,
          mode: 'copy',
          preReviewSha: 'aaa1111',
          commentIds: [proposedId, dismissedId, reply.id, ...missingIds],
        }),
      (err) => {
        assert.equal(err?.code, 'INVALID_ROUND_COMMENTS');
        assert.match(err.message, /1.*proposed.*approved before sending/i);
        assert.match(err.message, /1.*dismissed/i);
        assert.match(err.message, /1.*reply/i);
        assert.match(err.message, /4.*not found/i);
        assert.match(err.message, /miss-1/);
        assert.match(err.message, /miss-2/);
        assert.match(err.message, /miss-3/);
        assert.doesNotMatch(err.message, /miss-4/);
        return true;
      },
    );

    // Resolved / already-sent human comment remains explicitly selectable.
    await store.updateComment(targetRepo, branch, human.id, { resolved: true });
    const sentRound = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'copy',
      preReviewSha: 'aaa1111',
      commentIds: [human.id],
    });
    assert.match(sentRound.markdown, /Human comment/);
    const reSentRound = await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'copy',
      preReviewSha: 'aaa1111',
      commentIds: [human.id],
    });
    assert.match(reSentRound.markdown, /Human comment/);
  });

  it('triageComment rejects reopen_proposed when comment was already sent or resolved', async () => {
    const imported = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: [
        { filePath: 'src/sent.js', lineNumber: 1, severity: 'warning', body: 'Sent finding' },
        {
          filePath: 'src/resolved.js',
          lineNumber: 2,
          severity: 'warning',
          body: 'Resolved finding',
        },
      ],
    });
    const [sentId, resolvedId] = imported.commentIds;
    await store.triageComment(targetRepo, branch, sentId, { action: 'approve' });
    await store.triageComment(targetRepo, branch, resolvedId, { action: 'approve' });

    await store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'copy',
      preReviewSha: 'aaa1111',
      commentIds: [sentId],
    });
    await store.updateComment(targetRepo, branch, resolvedId, { resolved: true });

    await assert.rejects(
      () => store.triageComment(targetRepo, branch, sentId, { action: 'reopen_proposed' }),
      (err) => err && err.code === 'FORBIDDEN_TRIAGE_MUTATION',
    );
    await assert.rejects(
      () => store.triageComment(targetRepo, branch, resolvedId, { action: 'reopen_proposed' }),
      (err) => err && err.code === 'FORBIDDEN_TRIAGE_MUTATION',
    );
  });

  it('importFindings replaceProposedForSource cascades deletion to child replies while counting only top-level findings', async () => {
    const imported = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      findings: [
        { filePath: 'src/a.js', lineNumber: 1, severity: 'warning', body: 'Finding A' },
        { filePath: 'src/b.js', lineNumber: 2, severity: 'note', body: 'Finding B' },
      ],
    });
    const [idA, idB] = imported.commentIds;
    // Inject a child reply attached to a proposed finding (e.g., from legacy/direct state)
    const orphanReply = await store.addComment(targetRepo, branch, {
      filePath: 'src/a.js',
      lineNumber: 1,
      body: 'Reply attached to proposed A',
      author: 'agent',
      parentId: idA,
    });
    // Also approve B and attach a reply to confirm B and its reply survive.
    await store.triageComment(targetRepo, branch, idB, { action: 'approve' });
    const keptReply = await store.replyToComment(targetRepo, branch, idB, {
      body: 'Reply attached to approved B',
    });

    const result = await store.importFindings(targetRepo, branch, {
      source: 'software-review',
      replaceProposedForSource: true,
      findings: [
        { filePath: 'src/new.js', lineNumber: 10, severity: 'suggestion', body: 'New finding' },
      ],
    });
    assert.equal(result.replaced, 1);
    assert.equal(result.imported, 1);

    const remaining = store.loadBranchState(targetRepo, branch).comments;
    assert.equal(
      remaining.find((c) => c.id === idA),
      undefined,
    );
    assert.equal(
      remaining.find((c) => c.id === orphanReply.id),
      undefined,
      'child reply of replaced proposed finding must be removed',
    );
    assert.ok(remaining.find((c) => c.id === idB));
    assert.ok(remaining.find((c) => c.id === keptReply.id));
  });

  it('createReviewRound with conversationId: null, registerOpen: false, rejectIfOpen: true enforces branch-level OPEN_ROUND_EXISTS without writing open-rounds.json', async () => {
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: null,
      mode: 'quick-fix',
      preReviewSha: 'abc1111',
      unbornHead: false,
      registerOpen: false,
      rejectIfOpen: true,
      model: 'pro',
      target: 'new',
    });
    assert.equal(round.model, 'pro');
    assert.equal(round.target, 'new');
    assert.equal(round.status, 'open');

    const openRoundsPath = path.join(dataDir, 'open-rounds.json');
    assert.equal(
      fs.existsSync(openRoundsPath),
      false,
      'open-rounds.json must not be created when registerOpen is false',
    );

    await assert.rejects(
      () =>
        store.createReviewRound(targetRepo, branch, {
          conversationId: null,
          mode: 'plan',
          preReviewSha: 'abc2222',
          registerOpen: false,
          rejectIfOpen: true,
          model: 'flash',
          target: 'new',
        }),
      (err) => err && err.code === 'OPEN_ROUND_EXISTS',
    );

    // Also verify awaiting_reply blocks new branch rounds.
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    const reviewsDir = path.join(dataDir, 'reviews', repoHash, branchSlug);
    fs.writeFileSync(
      path.join(reviewsDir, `round-${round.index}-result.json`),
      JSON.stringify({
        roundId: round.roundId,
        conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        repoRoot: targetRepo,
        branch,
        preReviewSha: 'abc1111',
        postReviewSha: 'abc1111',
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );
    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(
      store.loadBranchState(targetRepo, branch).rounds.find((r) => r.roundId === round.roundId)
        .status,
      'awaiting_reply',
    );

    await assert.rejects(
      () =>
        store.createReviewRound(targetRepo, branch, {
          conversationId: null,
          mode: 'quick-fix',
          preReviewSha: 'abc3333',
          registerOpen: false,
          rejectIfOpen: true,
        }),
      (err) => err && err.code === 'OPEN_ROUND_EXISTS',
    );
  });

  it('registerOpenRound writes open-rounds.json[newConvId] matching record-round.mjs and sets dispatchConversationId', async () => {
    const newConvId = '77777777-8888-4999-aaaa-bbbbbbbbbbbb';
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: null,
      mode: 'quick-fix',
      preReviewSha: 'deadbeef',
      unbornHead: false,
      registerOpen: false,
      rejectIfOpen: true,
      model: 'gemini-4-neon-high',
      target: 'new',
    });

    const updated = await store.registerOpenRound(targetRepo, branch, newConvId, round.roundId, {
      preReviewSha: 'deadbeef',
      unbornHead: false,
    });
    assert.ok(updated);
    assert.equal(updated.dispatchConversationId, newConvId);
    assert.equal(updated.model, 'gemini-4-neon-high');
    assert.equal(updated.target, 'new');

    const persisted = store.loadBranchState(targetRepo, branch);
    const savedRound = persisted.rounds.find((r) => r.roundId === round.roundId);
    assert.equal(savedRound.dispatchConversationId, newConvId);

    const openEntry = store.getOpenRoundForConversation(newConvId);
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    assert.ok(openEntry);
    assert.equal(openEntry.roundId, round.roundId);
    assert.equal(openEntry.index, round.index);
    assert.equal(openEntry.repoRoot, targetRepo);
    assert.equal(openEntry.branch, branch);
    assert.equal(openEntry.repoHash, repoHash);
    assert.equal(openEntry.branchSlug, branchSlug);
    assert.equal(openEntry.preReviewSha, 'deadbeef');
    assert.equal(openEntry.unbornHead, false);
    assert.equal(
      openEntry.resultPath,
      path.join(dataDir, 'reviews', repoHash, branchSlug, `round-${round.index}-result.json`),
    );
    assert.equal(openEntry.createdAt, round.createdAt);

    const missing = await store.registerOpenRound(targetRepo, branch, newConvId, 'round-999', {
      preReviewSha: null,
      unbornHead: false,
    });
    assert.equal(missing, null);
  });

  it('registerOpenRound is a no-op when target round is already terminal', async () => {
    const newConvId = '88888888-9999-4aaa-bbbb-cccccccccccc';
    const openRoundsPath = path.join(dataDir, 'open-rounds.json');
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: null,
      mode: 'quick-fix',
      preReviewSha: 'abc1234',
      registerOpen: false,
      rejectIfOpen: true,
    });

    await store.markRoundFailed(targetRepo, branch, null, round.roundId);
    const failedResult = await store.registerOpenRound(
      targetRepo,
      branch,
      newConvId,
      round.roundId,
      { preReviewSha: 'abc1234', unbornHead: false },
    );
    assert.equal(failedResult, null);
    assert.equal(fs.existsSync(openRoundsPath), false);
    assert.equal(
      store.loadBranchState(targetRepo, branch).rounds.find((r) => r.roundId === round.roundId)
        .dispatchConversationId ?? null,
      null,
    );

    const { round: round2 } = await store.createReviewRound(targetRepo, branch, {
      conversationId: null,
      mode: 'quick-fix',
      preReviewSha: 'def5678',
      registerOpen: false,
      rejectIfOpen: true,
    });
    await store.closeOrReclassifyRound(targetRepo, branch, round2.roundId, {
      action: 'close',
      keepShas: [],
    });
    const completedResult = await store.registerOpenRound(
      targetRepo,
      branch,
      newConvId,
      round2.roundId,
      { preReviewSha: 'def5678', unbornHead: false },
    );
    assert.equal(completedResult, null);
    assert.equal(fs.existsSync(openRoundsPath), false);
    assert.equal(
      store.loadBranchState(targetRepo, branch).rounds.find((r) => r.roundId === round2.roundId)
        .dispatchConversationId ?? null,
      null,
    );
  });

  it('ingestPendingRoundResults removes stale open-rounds.json entries when discarding terminal round results', async () => {
    const staleConvId = '99999999-aaaa-4bbb-cccc-dddddddddddd';
    const { round } = await store.createReviewRound(targetRepo, branch, {
      conversationId: staleConvId,
      mode: 'quick-fix',
      preReviewSha: '1111111',
      registerOpen: true,
      rejectIfOpen: true,
    });
    assert.ok(store.getOpenRoundForConversation(staleConvId));

    // Transition round to terminal while re-creating a stale open-rounds.json entry and result file.
    const { repoHash, branchSlug } = normalizeRepoKey(targetRepo, branch);
    const reviewsDir = path.join(dataDir, 'reviews', repoHash, branchSlug);
    const openRoundsPath = path.join(dataDir, 'open-rounds.json');
    const savedOpenRounds = JSON.parse(fs.readFileSync(openRoundsPath, 'utf8'));
    await store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'close',
      keepShas: [],
    });
    fs.writeFileSync(openRoundsPath, JSON.stringify(savedOpenRounds, null, 2));
    assert.ok(store.getOpenRoundForConversation(staleConvId));

    const resultPath = path.join(reviewsDir, `round-${round.index}-result.json`);
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        roundId: round.roundId,
        conversationId: staleConvId,
        repoRoot: targetRepo,
        branch,
        preReviewSha: '1111111',
        postReviewSha: '2222222',
        reportedShas: ['2222222'],
        outcome: 'completed',
        recordedAt: '2026-12-23T12:00:00.000Z',
      }),
    );

    await store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(fs.existsSync(resultPath), false);
    assert.equal(store.getOpenRoundForConversation(staleConvId), null);
  });
});
