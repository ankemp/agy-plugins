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

  it('returns default branch state and leaves zero .tmp files on atomic writes', () => {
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

    const updated = store.saveBaseRefOverride(targetRepo, branch, 'origin/main');
    assert.equal(updated.baseRefOverride, 'origin/main');

    const reloaded = store.loadBranchState(targetRepo, branch);
    assert.equal(reloaded.baseRefOverride, 'origin/main');

    const cleared = store.saveBaseRefOverride(targetRepo, branch, null);
    assert.equal(cleared.baseRefOverride, null);

    const allDataFiles = listFilesRecursive(dataDir);
    assert.equal(allDataFiles.filter((f) => f.endsWith('.tmp')).length, 0);
    assert.deepEqual(listFilesRecursive(targetRepo), []);
  });

  it('merges Swarm provenance idempotently without overwriting review-followup entries', () => {
    const first = store.mergeSwarmProvenance(targetRepo, branch, convId, {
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
    const second = store.mergeSwarmProvenance(targetRepo, branch, convId, {
      baseSha: 'abc1234',
      landed: [
        { sha: '1111111', task: 'api-worker', wave: 'wave-1', seq: 5, time: '2026-12-23 10:00:00' },
      ],
    });
    assert.equal(second.provenance['1111111'].recordedAt, '2026-12-23 10:00:00');

    // Create a round and ingest a review-followup SHA matching 2222222.
    const { round } = store.createReviewRound(targetRepo, branch, {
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
    const afterIngest = store.loadBranchState(targetRepo, branch);
    assert.equal(afterIngest.provenance['2222222'].kind, 'review-followup');
    assert.equal(afterIngest.provenance['2222222'].roundId, 'round-1');

    // Merging Swarm provenance again must NOT overwrite review-followup.
    const afterRemerge = store.mergeSwarmProvenance(targetRepo, branch, convId, {
      baseSha: 'abc1234',
      landed: [
        { sha: '2222222', task: 'ui-worker', wave: 'wave-1', seq: 6, time: '2026-12-23 10:01:00' },
      ],
    });
    assert.equal(afterRemerge.provenance['2222222'].kind, 'review-followup');
    assert.equal(afterRemerge.provenance['2222222'].roundId, 'round-1');
  });

  it('supports comment CRUD and viewed file tracking', () => {
    const added = store.addComment(targetRepo, branch, {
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

    const updated = store.updateComment(targetRepo, branch, added.id, {
      body: 'Rename x to total.',
      resolved: true,
    });
    assert.equal(updated.body, 'Rename x to total.');
    assert.equal(updated.resolved, true);

    store.setFileViewed(targetRepo, branch, 'src/app.js', {
      shaOrHash: 'hash-v1',
      viewed: true,
    });
    let state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.viewed['src/app.js'].shaOrHash, 'hash-v1');
    assert.ok(state.viewed['src/app.js'].viewedAt);

    store.setFileViewed(targetRepo, branch, 'src/app.js', {
      shaOrHash: 'hash-v1',
      viewed: false,
    });
    state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.viewed['src/app.js'], undefined);

    assert.equal(store.deleteComment(targetRepo, branch, added.id), true);
    assert.equal(store.deleteComment(targetRepo, branch, 'missing-id'), false);
    assert.equal(store.loadBranchState(targetRepo, branch).comments.length, 0);
  });

  it('createReviewRound filters unsent unresolved comments by default, writes external artifacts only, and registers open-rounds.json', () => {
    const cUnsent = store.addComment(targetRepo, branch, {
      filePath: 'src/a.js',
      side: 'additions',
      lineNumber: 10,
      quote: 'foo()',
      anchor: { before: [], after: [] },
      body: 'Should be in round 1.',
    });
    const cResolved = store.addComment(targetRepo, branch, {
      filePath: 'src/b.js',
      side: 'additions',
      lineNumber: 2,
      quote: 'bar()',
      anchor: { before: [], after: [] },
      body: 'Already resolved.',
    });
    store.updateComment(targetRepo, branch, cResolved.id, { resolved: true });

    const { round: rCopy } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'copy',
      preReviewSha: 'aaa1111',
      commentIds: [],
    });
    assert.equal(rCopy.roundId, 'round-1');
    assert.equal(rCopy.status, 'exported');
    assert.equal(store.getOpenRoundForConversation(convId), null);

    // Add a comment stamped with round-1 to verify it is excluded from round-2 default selection.
    const cAlreadySent = store.addComment(targetRepo, branch, {
      filePath: 'src/c.js',
      side: 'additions',
      lineNumber: 5,
      quote: 'baz()',
      anchor: { before: [], after: [] },
      body: 'Already sent.',
      roundId: 'round-1',
    });

    const { round, markdown } = store.createReviewRound(targetRepo, branch, {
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

  it('markRoundFailed removes open-rounds entry, marks round failed, and resets comment.roundId to null', () => {
    const comment = store.addComment(targetRepo, branch, {
      filePath: 'src/retry.js',
      side: 'additions',
      lineNumber: 7,
      quote: 'throw new Error("x")',
      anchor: { before: [], after: [] },
      body: 'Handle gracefully.',
    });

    const { round } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'plan',
      preReviewSha: 'ccc3333',
    });
    assert.ok(store.getOpenRoundForConversation(convId));

    const afterFail = store.markRoundFailed(targetRepo, branch, convId, round.roundId);
    assert.equal(store.getOpenRoundForConversation(convId), null);
    assert.equal(afterFail.rounds.find((r) => r.roundId === round.roundId).status, 'failed');
    assert.equal(afterFail.comments.find((c) => c.id === comment.id).roundId, null);

    // Retrying should pick up the reset comment again.
    const retry = store.createReviewRound(targetRepo, branch, {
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

  it('ingestPendingRoundResults transitions round open -> completed, writes provenance, clears open-rounds, and removes result file', () => {
    const { round } = store.createReviewRound(targetRepo, branch, {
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

    const ingestResult = store.ingestPendingRoundResults(targetRepo, branch);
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

  it('closeOrReclassifyRound closes an open round and reclassifies removed SHAs to one-off or plan', () => {
    const { round } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '1000000',
    });
    assert.ok(store.getOpenRoundForConversation(convId));

    const closed = store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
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
    const recOneOff = store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'reclassify',
      keepShas: ['2000000', '4000000'],
      reclassifyKind: 'one-off',
    });
    assert.deepEqual(recOneOff.round.reportedShas, ['2000000', '4000000']);
    state = store.loadBranchState(targetRepo, branch);
    assert.equal(state.provenance['3000000'], undefined);
    assert.equal(state.provenance['2000000'].kind, 'review-followup');

    // Reclassify 4000000 -> plan (kind becomes 'plan').
    const recPlan = store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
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
      '- General A (later timestamp)',
      '- General B (earlier timestamp)',
      '- File A (later timestamp)',
      '- File B (earlier timestamp)',
      'Line 10 additions A (latest timestamp)',
      'Line 10 additions B (mid timestamp)',
      'Line 10 deletions (early timestamp)',
      'Line 10-12 additions (earliest timestamp)',
    ];
    let prevIdx = -1;
    for (const marker of expectedOrder) {
      const idx = previewMd.indexOf(marker);
      assert.ok(idx > prevIdx, `Expected "${marker}" to appear after previous item`);
      prevIdx = idx;
    }
  });

  it('does not delete another repo open-rounds entry on round-1 collision in ingestPendingRoundResults or markRoundFailed', () => {
    const repoB = path.join(tmpRoot, 'repo-b');
    fs.mkdirSync(repoB, { recursive: true });

    const { round: roundA } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'aaaa111',
    });
    assert.equal(roundA.roundId, 'round-1');

    // Repo B overwrites open-rounds[convId] with its own round-1.
    const { round: roundB } = store.createReviewRound(repoB, 'main', {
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

    store.ingestPendingRoundResults(targetRepo, branch);
    const openAfterIngest = store.getOpenRoundForConversation(convId);
    assert.ok(openAfterIngest, 'Repo B open round should still exist after Repo A ingest');
    assert.equal(openAfterIngest.repoRoot, repoB);

    // Repo A markRoundFailed should also not delete Repo B open round.
    store.markRoundFailed(targetRepo, branch, convId, 'round-1');
    const openAfterFail = store.getOpenRoundForConversation(convId);
    assert.ok(openAfterFail, 'Repo B open round should still exist after Repo A markRoundFailed');
    assert.equal(openAfterFail.repoRoot, repoB);
  });

  it('markRoundFailed does not ingest a racing result file and cleans up matching result and provenance entries', () => {
    const comment = store.addComment(targetRepo, branch, {
      filePath: 'src/race.js',
      side: 'additions',
      lineNumber: 3,
      quote: 'x()',
      anchor: { before: [], after: [] },
      body: 'Fix race.',
    });
    const { round } = store.createReviewRound(targetRepo, branch, {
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

    const state = store.markRoundFailed(targetRepo, branch, convId, round.roundId);
    assert.equal(fs.existsSync(openEntry.resultPath), false);
    assert.equal(state.rounds.find((r) => r.roundId === round.roundId).status, 'failed');
    assert.equal(state.provenance['2222000'], undefined);
    assert.equal(state.comments.find((c) => c.id === comment.id).roundId, null);
    assert.equal(store.getOpenRoundForConversation(convId), null);
  });

  it('supports awaiting_reply transition and subsequent completion in ingestPendingRoundResults', () => {
    const { round } = store.createReviewRound(targetRepo, branch, {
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

    const firstIngest = store.ingestPendingRoundResults(targetRepo, branch);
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

    const secondIngest = store.ingestPendingRoundResults(targetRepo, branch);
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

  it('ignores late result files for already-completed or failed rounds while unlinking them', () => {
    const { round } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'aaa0000',
    });
    const openEntry = store.getOpenRoundForConversation(convId);
    assert.ok(openEntry);

    // Complete via closeOrReclassifyRound.
    store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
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

    store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(fs.existsSync(openEntry.resultPath), false);

    const state = store.loadBranchState(targetRepo, branch);
    const completed = state.rounds.find((r) => r.roundId === round.roundId);
    assert.equal(completed.status, 'completed');
    assert.deepEqual(completed.reportedShas, ['bbb0000']);
    assert.equal(state.provenance['ccc0000'], undefined);

    // Also test failed round ignores late result file and unlinks it.
    const { round: failedRound } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'ddd0000',
    });
    const failedOpen = store.getOpenRoundForConversation(convId);
    store.markRoundFailed(targetRepo, branch, convId, failedRound.roundId);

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

    store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(fs.existsSync(failedOpen.resultPath), false);

    const stateAfter = store.loadBranchState(targetRepo, branch);
    assert.equal(stateAfter.rounds.find((r) => r.roundId === failedRound.roundId).status, 'failed');
    assert.equal(stateAfter.provenance['eee0000'], undefined);
  });

  it('deduplicates duplicate SHA entries in mergeSwarmProvenance before dirty-checking to avoid redundant writes', () => {
    const payload = {
      baseSha: 'abc1234',
      landed: [
        { sha: '9999999', task: 'worker-a', wave: 'wave-1', seq: 1, time: '2026-12-23 10:00:00' },
        { sha: '9999999', task: 'worker-b', wave: 'wave-2', seq: 2, time: '2026-12-23 10:01:00' },
      ],
    };

    const first = store.mergeSwarmProvenance(targetRepo, branch, convId, payload);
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

    store.mergeSwarmProvenance(targetRepo, branch, convId, payload);
    const mtimeAfter = fs.statSync(statePath).mtimeMs;
    assert.equal(
      mtimeAfter,
      mtimeBefore,
      'branch-state.json should not be rewritten on identical duplicate SHA merge',
    );
  });

  it('closeOrReclassifyRound closes awaiting_reply rounds and rejects missing/invalid reclassifyKind with EINVAL', () => {
    const { round } = store.createReviewRound(targetRepo, branch, {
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
    store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(
      store.loadBranchState(targetRepo, branch).rounds.find((r) => r.roundId === round.roundId)
        .status,
      'awaiting_reply',
    );

    const closed = store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
      action: 'close',
      keepShas: ['2000000'],
    });
    assert.equal(closed.round.status, 'completed');
    assert.equal(store.getOpenRoundForConversation(convId), null);

    assert.throws(
      () =>
        store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
          action: 'reclassify',
          keepShas: [],
        }),
      (err) => err && err.code === 'EINVAL',
    );

    assert.throws(
      () =>
        store.closeOrReclassifyRound(targetRepo, branch, round.roundId, {
          action: 'reclassify',
          keepShas: [],
          reclassifyKind: 'invalid-kind',
        }),
      (err) => err && err.code === 'EINVAL',
    );
  });

  it('stamps status=awaiting_reply only on matching (repoHash, branchSlug, roundId) open-rounds entry and persists unbornHead', () => {
    const repoB = path.join(tmpRoot, 'repo-b-await');
    fs.mkdirSync(repoB, { recursive: true });

    const { round: roundA } = store.createReviewRound(targetRepo, branch, {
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
    const { round: roundA2 } = store.createReviewRound(targetRepo, 'other-branch', {
      conversationId: convA,
      mode: 'quick-fix',
      preReviewSha: 'aaa1111',
    });
    assert.equal(roundA2.roundId, 'round-1');

    store.createReviewRound(repoB, 'main', {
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
    store.ingestPendingRoundResults(targetRepo, branch);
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
    store.ingestPendingRoundResults(targetRepo, 'other-branch');
    assert.equal(store.getOpenRoundForConversation(convA).status, 'awaiting_reply');
  });

  it('prunes open-rounds.json entries older than 14 days when writing open rounds', () => {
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

    store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: '3333333',
    });

    assert.equal(store.getOpenRoundForConversation(staleConvId), null);
    assert.ok(store.getOpenRoundForConversation(recentConvId));
    assert.ok(store.getOpenRoundForConversation(convId));
  });

  it('invalidates stat-keyed cache on external edits and isolates caller mutations via structuredClone', () => {
    store.saveBaseRefOverride(targetRepo, branch, 'origin/main');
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

    // Direct external round-N-result.json creation must invalidate reviewsDir cache immediately.
    const { round } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'aaa1111',
    });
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
    const afterResult = store.loadBranchState(targetRepo, branch);
    assert.equal(afterResult.rounds[0].status, 'completed');
  });

  it('completes uncommitted rounds with outcome=completed, preserves round.turnId, keeps provenance clean, and clears open-rounds', () => {
    const { round } = store.createReviewRound(targetRepo, branch, {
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

    const ingestResult = store.ingestPendingRoundResults(targetRepo, branch);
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

  it('keeps open-rounds and marks round awaiting_reply when outcome=awaiting_reply and changedFileCount=0', () => {
    const { round } = store.createReviewRound(targetRepo, branch, {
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

    const ingestResult = store.ingestPendingRoundResults(targetRepo, branch);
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

  it('closeOrReclassifyRound closes an open or awaiting_reply round cleanly with keepShas=[] and clears open-rounds', () => {
    const { round: openRound } = store.createReviewRound(targetRepo, branch, {
      conversationId: convId,
      mode: 'quick-fix',
      preReviewSha: 'def0001',
    });
    assert.ok(store.getOpenRoundForConversation(convId));

    const closedOpen = store.closeOrReclassifyRound(targetRepo, branch, openRound.roundId, {
      action: 'close',
      keepShas: [],
    });
    assert.equal(closedOpen.round.status, 'completed');
    assert.deepEqual(closedOpen.round.reportedShas, []);
    assert.equal(closedOpen.round.postReviewSha, 'def0001');
    assert.equal(store.getOpenRoundForConversation(convId), null);

    const { round: awaitingRound } = store.createReviewRound(targetRepo, branch, {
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
    store.ingestPendingRoundResults(targetRepo, branch);
    assert.equal(
      store
        .loadBranchState(targetRepo, branch)
        .rounds.find((r) => r.roundId === awaitingRound.roundId).status,
      'awaiting_reply',
    );

    const closedAwaiting = store.closeOrReclassifyRound(targetRepo, branch, awaitingRound.roundId, {
      action: 'close',
      keepShas: [],
    });
    assert.equal(closedAwaiting.round.status, 'completed');
    assert.deepEqual(closedAwaiting.round.reportedShas, []);
    assert.equal(closedAwaiting.round.postReviewSha, 'def0002');
    assert.equal(store.getOpenRoundForConversation(convId), null);
  });
});
