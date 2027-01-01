import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isActiveUnresolvedComment,
  isAgentReply,
  isDismissedComment,
  isProposedComment,
  isRoundEligibleComment,
  isSendableComment,
  isTopLevelComment,
  normalizeCommentMetadata,
  VALID_AUTHORS,
  VALID_SEVERITIES,
  VALID_TRIAGE_STATUSES,
} from '../sidecars/review/shared/comment-rules.mjs';
import {
  buildRoundMarkdownPreview,
  renderRoundMarkdown,
} from '../sidecars/review/shared/round-markdown.mjs';

describe('comment-rules.mjs', () => {
  it('exports canonical enum lists', () => {
    assert.deepEqual([...VALID_AUTHORS], ['human', 'agent']);
    assert.deepEqual([...VALID_TRIAGE_STATUSES], ['proposed', 'approved', 'dismissed']);
    assert.deepEqual([...VALID_SEVERITIES], ['critical', 'warning', 'suggestion', 'note']);
  });

  it('classifies legacy human, proposed, approved, dismissed, resolved, sent, and agent reply comments', () => {
    const legacyHuman = {
      id: 'h-1',
      filePath: 'src/a.ts',
      lineNumber: 10,
      body: 'Rename this variable.',
      resolved: false,
      roundId: null,
    };
    const resolvedHuman = { ...legacyHuman, id: 'h-2', resolved: true };
    const sentHuman = { ...legacyHuman, id: 'h-3', roundId: 'round-1' };
    const proposed = {
      ...legacyHuman,
      id: 'p-1',
      author: 'agent',
      triageStatus: 'proposed',
    };
    const approved = {
      ...legacyHuman,
      id: 'a-1',
      author: 'agent',
      triageStatus: 'approved',
    };
    const approvedResolved = { ...approved, id: 'a-2', resolved: true };
    const approvedSent = { ...approved, id: 'a-3', roundId: 'round-2' };
    const dismissed = {
      ...legacyHuman,
      id: 'd-1',
      author: 'agent',
      triageStatus: 'dismissed',
    };
    const agentReply = {
      ...legacyHuman,
      id: 'r-1',
      parentId: 'h-1',
      author: 'agent',
    };
    const humanReply = {
      ...legacyHuman,
      id: 'r-2',
      parentId: 'h-1',
      author: 'human',
    };

    // isTopLevelComment
    assert.equal(isTopLevelComment(legacyHuman), true);
    assert.equal(isTopLevelComment(proposed), true);
    assert.equal(isTopLevelComment(approved), true);
    assert.equal(isTopLevelComment(dismissed), true);
    assert.equal(isTopLevelComment(agentReply), false);
    assert.equal(isTopLevelComment(humanReply), false);

    // isAgentReply
    assert.equal(isAgentReply(agentReply), true);
    assert.equal(isAgentReply(humanReply), false);
    assert.equal(isAgentReply(proposed), false);
    assert.equal(isAgentReply(legacyHuman), false);

    // isProposedComment
    assert.equal(isProposedComment(proposed), true);
    assert.equal(isProposedComment(approved), false);
    assert.equal(isProposedComment(dismissed), false);
    assert.equal(isProposedComment(legacyHuman), false);
    assert.equal(isProposedComment({ ...agentReply, triageStatus: 'proposed' }), false);

    // isDismissedComment
    assert.equal(isDismissedComment(dismissed), true);
    assert.equal(isDismissedComment(proposed), false);
    assert.equal(isDismissedComment(approved), false);
    assert.equal(isDismissedComment(legacyHuman), false);
    assert.equal(isDismissedComment({ ...agentReply, triageStatus: 'dismissed' }), false);

    // isRoundEligibleComment
    assert.equal(isRoundEligibleComment(legacyHuman), true);
    assert.equal(isRoundEligibleComment(resolvedHuman), true);
    assert.equal(isRoundEligibleComment(sentHuman), true);
    assert.equal(isRoundEligibleComment(approved), true);
    assert.equal(isRoundEligibleComment(approvedResolved), true);
    assert.equal(isRoundEligibleComment(approvedSent), true);
    assert.equal(isRoundEligibleComment(proposed), false);
    assert.equal(isRoundEligibleComment(dismissed), false);
    assert.equal(isRoundEligibleComment(agentReply), false);
    assert.equal(isRoundEligibleComment(humanReply), false);

    // isSendableComment
    assert.equal(isSendableComment(legacyHuman), true);
    assert.equal(isSendableComment(approved), true);
    assert.equal(isSendableComment(resolvedHuman), false);
    assert.equal(isSendableComment(sentHuman), false);
    assert.equal(isSendableComment(approvedResolved), false);
    assert.equal(isSendableComment(approvedSent), false);
    assert.equal(isSendableComment(proposed), false);
    assert.equal(isSendableComment(dismissed), false);
    assert.equal(isSendableComment(agentReply), false);
    assert.equal(isSendableComment(humanReply), false);

    // isActiveUnresolvedComment
    assert.equal(isActiveUnresolvedComment(legacyHuman), true);
    assert.equal(isActiveUnresolvedComment(sentHuman), true);
    assert.equal(isActiveUnresolvedComment(approved), true);
    assert.equal(isActiveUnresolvedComment(approvedSent), true);
    assert.equal(isActiveUnresolvedComment(resolvedHuman), false);
    assert.equal(isActiveUnresolvedComment(approvedResolved), false);
    assert.equal(isActiveUnresolvedComment(proposed), false);
    assert.equal(isActiveUnresolvedComment(dismissed), false);
    assert.equal(isActiveUnresolvedComment(agentReply), false);
    assert.equal(isActiveUnresolvedComment(humanReply), false);
  });

  it('handles null and undefined inputs safely across predicates', () => {
    for (const fn of [
      isAgentReply,
      isProposedComment,
      isDismissedComment,
      isRoundEligibleComment,
      isSendableComment,
      isActiveUnresolvedComment,
    ]) {
      assert.equal(fn(null), false);
      assert.equal(fn(undefined), false);
    }
    assert.equal(isTopLevelComment(null), true);
    assert.equal(isTopLevelComment(undefined), true);
  });

  it('normalizes valid comment metadata fields and drops invalid ones', () => {
    assert.deepEqual(normalizeCommentMetadata(null), {});
    assert.deepEqual(normalizeCommentMetadata(undefined), {});
    assert.deepEqual(
      normalizeCommentMetadata({
        author: 'agent',
        triageStatus: 'proposed',
        source: ' blast-radius ',
        severity: 'critical',
        category: ' Nearby Bug ',
        fingerprint: ' abc123def4567890 ',
        parentId: ' c-parent ',
        resolvedBy: 'agent',
      }),
      {
        author: 'agent',
        triageStatus: 'proposed',
        source: 'blast-radius',
        severity: 'critical',
        category: 'Nearby Bug',
        fingerprint: 'abc123def4567890',
        parentId: 'c-parent',
        resolvedBy: 'agent',
      },
    );

    assert.deepEqual(
      normalizeCommentMetadata({
        author: 'robot',
        triageStatus: 'unknown',
        source: '   ',
        severity: 'blocker',
        category: '',
        fingerprint: 123,
        parentId: null,
        resolvedBy: null,
      }),
      {
        parentId: null,
        resolvedBy: null,
      },
    );
  });
});

describe('round-markdown.mjs metadata and outside-diff markers', () => {
  const comments = [
    {
      id: 'c-1',
      filePath: 'src/outside.ts',
      side: 'additions',
      lineNumber: 42,
      quote: 'export function run() {}',
      body: 'Guard against empty input.',
      source: 'blast-radius',
      severity: 'critical',
      category: 'Nearby Bug',
    },
    {
      id: 'c-2',
      filePath: 'src/in-diff.ts',
      side: 'additions',
      lineNumber: 0,
      quote: '',
      body: 'Add module doc comment.',
      source: 'software-review',
      severity: 'note',
    },
    {
      id: 'c-3',
      filePath: '',
      side: 'additions',
      lineNumber: 0,
      quote: '',
      body: 'General review note.',
    },
  ];

  const round = {
    roundId: 'round-7',
    index: 7,
    mode: 'quick-fix',
    preReviewSha: 'abc1234',
  };

  it('renders [id], metadata tag, and (outside diff) identically in renderRoundMarkdown and buildRoundMarkdownPreview', () => {
    const diffFilePaths = new Set(['src/in-diff.ts']);
    const roundMd = renderRoundMarkdown({
      round,
      repoRoot: '/repo',
      branch: 'main',
      comments,
      generalNote: 'Check edge cases.',
      diffFilePaths,
    });
    const previewMd = buildRoundMarkdownPreview({
      comments,
      generalNote: 'Check edge cases.',
      diffFilePaths,
    });

    const bodyMarker = `- **Comments:** ${comments.length}`;
    assert.equal(
      roundMd.slice(roundMd.indexOf(bodyMarker)),
      `${previewMd.slice(previewMd.indexOf(bodyMarker))}\n`,
    );

    assert.ok(roundMd.includes('- [id: c-3] General review note.'));
    assert.ok(roundMd.includes('### `src/in-diff.ts`\n'));
    assert.ok(!roundMd.includes('### `src/in-diff.ts` (outside diff)'));
    assert.ok(roundMd.includes('- [id: c-2] [software-review · note] Add module doc comment.'));
    assert.ok(roundMd.includes('### src/outside.ts:42 (additions) (outside diff)'));
    assert.ok(
      roundMd.includes(
        '[id: c-1] [blast-radius · critical · Nearby Bug] Guard against empty input.',
      ),
    );
  });

  it('omits (outside diff) when diffFilePaths is omitted or contains the file, and accepts any Iterable', () => {
    const withoutDiff = buildRoundMarkdownPreview({ comments, generalNote: '' });
    assert.ok(!withoutDiff.includes('(outside diff)'));

    const withIterable = buildRoundMarkdownPreview({
      comments,
      generalNote: '',
      diffFilePaths: ['src/outside.ts', 'src/in-diff.ts'],
    });
    assert.ok(!withIterable.includes('(outside diff)'));

    const fileLevelOutside = buildRoundMarkdownPreview({
      comments: [
        {
          id: 'c-4',
          filePath: 'src/caller.ts',
          side: 'additions',
          lineNumber: 0,
          body: 'Caller breaks on null.',
        },
      ],
      generalNote: '',
      diffFilePaths: new Set(['src/changed.ts']),
    });
    assert.ok(fileLevelOutside.includes('### `src/caller.ts` (outside diff)'));
    assert.ok(fileLevelOutside.includes('- [id: c-4] Caller breaks on null.'));
  });
});
