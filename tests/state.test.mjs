import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeRepoKey } from '../sidecars/review/lib/env.mjs';
import { createStateStore, renderRoundMarkdown } from '../sidecars/review/lib/state.mjs';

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
    const resultPath = path.join(dataDir, 'reviews', repoHash, branchSlug, `${round.roundId}-result.json`);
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
});
