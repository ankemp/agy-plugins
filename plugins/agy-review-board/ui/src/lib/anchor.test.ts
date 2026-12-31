import { describe, expect, it, vi } from 'vitest';
import type { AnchoredComment, ReviewComment } from '../api/types';
import {
  extractQuoteAndAnchor,
  extractRawQuoteAndAnchor,
  groupAnnotationsByLine,
  parsePatchLines,
  reanchorComments,
  reanchorRawFileComments,
  splitTopLevelAndReplies,
} from './anchor';

function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id: 'c1',
    filePath: 'src/app.ts',
    side: 'additions',
    lineNumber: 1,
    quote: '',
    anchor: { before: [], after: [] },
    body: 'review note',
    createdAt: '2026-12-23T19:00:00Z',
    resolved: false,
    roundId: null,
    ...overrides,
  };
}

const SAMPLE_PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,6 +1,8 @@',
  ' const a = 1;',
  '+const inserted1 = 10;',
  '+const inserted2 = 20;',
  ' const b = 2;',
  '-const removed = 3;',
  '+const updated = 30;',
  ' const c = 4;',
  ' const d = 5;',
  ' const e = 6;',
].join('\n');

describe('parsePatchLines', () => {
  it('maps context, addition, and deletion lines to 1-based numbers per side', () => {
    const { additions, deletions } = parsePatchLines(SAMPLE_PATCH);

    expect(additions.get(1)).toBe('const a = 1;');
    expect(additions.get(2)).toBe('const inserted1 = 10;');
    expect(additions.get(3)).toBe('const inserted2 = 20;');
    expect(additions.get(4)).toBe('const b = 2;');
    expect(additions.get(5)).toBe('const updated = 30;');
    expect(additions.get(6)).toBe('const c = 4;');
    expect(additions.get(7)).toBe('const d = 5;');
    expect(additions.get(8)).toBe('const e = 6;');
    expect(additions.size).toBe(8);

    expect(deletions.get(1)).toBe('const a = 1;');
    expect(deletions.get(2)).toBe('const b = 2;');
    expect(deletions.get(3)).toBe('const removed = 3;');
    expect(deletions.get(4)).toBe('const c = 4;');
    expect(deletions.get(5)).toBe('const d = 5;');
    expect(deletions.get(6)).toBe('const e = 6;');
    expect(deletions.size).toBe(6);
  });

  it('handles multiple hunks, CRLF endings, no-newline markers, and single-line hunk counts', () => {
    const patch = [
      '@@ -10 +20 @@ fn one()',
      '-old single',
      '+new single',
      '\\ No newline at end of file',
      '@@ -40,2 +50,2 @@ fn two()',
      ' ctx 1',
      '+added +++ plus',
      '-removed --- minus',
    ].join('\r\n');

    const { additions, deletions } = parsePatchLines(patch);

    expect(deletions.get(10)).toBe('old single');
    expect(additions.get(20)).toBe('new single');
    expect(additions.get(50)).toBe('ctx 1');
    expect(additions.get(51)).toBe('added +++ plus');
    expect(deletions.get(40)).toBe('ctx 1');
    expect(deletions.get(41)).toBe('removed --- minus');
  });

  it('handles new-file and empty patches safely', () => {
    expect(parsePatchLines('').additions.size).toBe(0);
    expect(parsePatchLines('').deletions.size).toBe(0);

    const newFile = ['@@ -0,0 +1,2 @@', '+line one', '+line two'].join('\n');
    const parsed = parsePatchLines(newFile);
    expect(parsed.additions.get(1)).toBe('line one');
    expect(parsed.additions.get(2)).toBe('line two');
    expect(parsed.deletions.size).toBe(0);
  });
});

describe('extractQuoteAndAnchor', () => {
  it('extracts exact quote and up to 2 surrounding lines before and after', () => {
    const res = extractQuoteAndAnchor(SAMPLE_PATCH, 'additions', 4, 5);
    expect(res).toEqual({
      quote: 'const b = 2;\nconst updated = 30;',
      anchor: {
        before: ['const inserted1 = 10;', 'const inserted2 = 20;'],
        after: ['const c = 4;', 'const d = 5;'],
      },
    });
  });

  it('clamps before/after anchors at hunk boundaries and supports deletions side', () => {
    const start = extractQuoteAndAnchor(SAMPLE_PATCH, 'additions', 1, 1);
    expect(start).toEqual({
      quote: 'const a = 1;',
      anchor: {
        before: [],
        after: ['const inserted1 = 10;', 'const inserted2 = 20;'],
      },
    });

    const del = extractQuoteAndAnchor(SAMPLE_PATCH, 'deletions', 3, 3);
    expect(del).toEqual({
      quote: 'const removed = 3;',
      anchor: {
        before: ['const a = 1;', 'const b = 2;'],
        after: ['const c = 4;', 'const d = 5;'],
      },
    });
  });
});

describe('reanchorComments', () => {
  it('keeps coordinates unshifted on exact match at original line', () => {
    const comment = makeComment({
      id: 'exact',
      side: 'additions',
      lineNumber: 5,
      quote: 'const updated = 30;',
      anchor: { before: ['const inserted2 = 20;', 'const b = 2;'], after: ['const c = 4;'] },
    });

    const result = reanchorComments([comment], SAMPLE_PATCH);
    expect(result.fileLevel).toEqual([]);
    expect(result.orphaned).toEqual([]);
    expect(result.anchored).toEqual([
      {
        ...comment,
        resolvedLineNumber: 5,
        resolvedEndLineNumber: 5,
        shifted: false,
      },
    ]);
  });

  it('re-anchors shifted single-line and multi-line comments via quote', () => {
    const shiftedSingle = makeComment({
      id: 'shifted-1',
      side: 'additions',
      lineNumber: 3, // shifted down to 5
      quote: 'const updated = 30;',
      anchor: { before: ['const b = 2;'], after: ['const c = 4;'] },
    });
    const shiftedRange = makeComment({
      id: 'shifted-2',
      side: 'additions',
      lineNumber: 2,
      endLineNumber: 3, // shifted down to 4..5
      quote: 'const b = 2;\nconst updated = 30;',
      anchor: { before: ['const inserted2 = 20;'], after: ['const c = 4;'] },
    });

    const result = reanchorComments([shiftedSingle, shiftedRange], SAMPLE_PATCH);
    expect(result.orphaned).toEqual([]);
    expect(result.anchored).toEqual([
      {
        ...shiftedSingle,
        resolvedLineNumber: 5,
        resolvedEndLineNumber: 5,
        shifted: true,
      },
      {
        ...shiftedRange,
        resolvedLineNumber: 4,
        resolvedEndLineNumber: 5,
        shifted: true,
      },
    ]);
  });

  it('disambiguates duplicate quotes using anchor.before and anchor.after context', () => {
    const dupPatch = [
      '@@ -1,11 +1,11 @@',
      ' function alpha() {',
      '   setupA();',
      '+  return result;',
      '   cleanupA();',
      ' }',
      ' ',
      ' function beta() {',
      '   setupB();',
      '+  return result;',
      '   cleanupB();',
      ' }',
    ].join('\n');

    // Original line was 2 (closer to alpha at line 3), but context clearly matches beta at line 9
    const comment = makeComment({
      id: 'dup-ctx',
      side: 'additions',
      lineNumber: 2,
      quote: '  return result;',
      anchor: {
        before: ['function beta() {', '  setupB();'],
        after: ['  cleanupB();', '}'],
      },
    });

    const result = reanchorComments([comment], dupPatch);
    expect(result.orphaned).toEqual([]);
    expect(result.anchored).toHaveLength(1);
    expect(result.anchored[0].resolvedLineNumber).toBe(9);
    expect(result.anchored[0].resolvedEndLineNumber).toBe(9);
    expect(result.anchored[0].shifted).toBe(true);
  });

  it('tiebreaks equal-scoring duplicate quotes by strictly unique closest distance', () => {
    const dupPatch = ['@@ -1,7 +1,7 @@', ' x1', '+dup', ' x2', ' x3', ' x4', '+dup', ' x5'].join(
      '\n',
    );

    // Original line 5 is distance 3 from line 2 and distance 1 from line 6
    const comment = makeComment({
      id: 'tie-closest',
      lineNumber: 5,
      quote: 'dup',
      anchor: { before: ['other'], after: ['other'] },
    });

    const result = reanchorComments([comment], dupPatch);
    expect(result.orphaned).toEqual([]);
    expect(result.anchored[0].resolvedLineNumber).toBe(6);
    expect(result.anchored[0].shifted).toBe(true);
  });

  it('marks ambiguous equidistant ties and deleted/modified quotes as orphaned', () => {
    const dupPatch = ['@@ -1,7 +1,7 @@', ' x1', '+dup', ' x2', ' x3', ' x4', '+dup', ' x5'].join(
      '\n',
    );

    // Original line 4 is distance 2 from BOTH line 2 and line 6 with equal score 0
    const tied = makeComment({
      id: 'tie-orphaned',
      lineNumber: 4,
      quote: 'dup',
      anchor: { before: ['nope'], after: ['nope'] },
    });
    const deleted = makeComment({
      id: 'deleted-line',
      lineNumber: 3,
      quote: 'this line was removed completely',
      anchor: { before: [], after: [] },
    });

    const result = reanchorComments([tied, deleted], dupPatch);
    expect(result.anchored).toEqual([]);
    expect(result.orphaned).toEqual([tied, deleted]);
  });

  it('separates file-level comments, ignores general comments, and orphans line comments when patch is null or empty', () => {
    const general = makeComment({ id: 'gen', filePath: '', lineNumber: 0 });
    const fileLevel = makeComment({ id: 'fl', filePath: 'src/app.ts', lineNumber: 0 });
    const line = makeComment({
      id: 'ln',
      filePath: 'src/app.ts',
      lineNumber: 5,
      quote: 'const updated = 30;',
    });

    const nullRes = reanchorComments([general, fileLevel, line], null);
    expect(nullRes.anchored).toEqual([]);
    expect(nullRes.fileLevel).toEqual([fileLevel]);
    expect(nullRes.orphaned).toEqual([line]);

    const emptyRes = reanchorComments([general, fileLevel, line], '');
    expect(emptyRes.anchored).toEqual([]);
    expect(emptyRes.fileLevel).toEqual([fileLevel]);
    expect(emptyRes.orphaned).toEqual([line]);
  });

  it('short-circuits without parsing patch lines when there are no line-anchored comments', () => {
    const hugePatch = [
      'diff --git a/src/huge.ts b/src/huge.ts',
      '--- a/src/huge.ts',
      '+++ b/src/huge.ts',
      '@@ -1,200 +1,200 @@',
      ...Array.from({ length: 200 }, (_, i) => `+const line${i} = ${i};`),
    ].join('\n');

    const splitSpy = vi.spyOn(String.prototype, 'split');
    const emptyCommentsRes = reanchorComments([], hugePatch);
    expect(emptyCommentsRes).toEqual({
      anchored: [],
      fileLevel: [],
      orphaned: [],
    });
    expect(splitSpy).not.toHaveBeenCalled();

    const general = makeComment({ id: 'gen-only', filePath: '', lineNumber: 0 });
    const fileLevel = makeComment({
      id: 'fl-only',
      filePath: 'src/huge.ts',
      lineNumber: 0,
    });
    const fileOnlyRes = reanchorComments([general, fileLevel], hugePatch);
    expect(fileOnlyRes).toEqual({
      anchored: [],
      fileLevel: [fileLevel],
      orphaned: [],
    });
    expect(splitSpy).not.toHaveBeenCalled();

    splitSpy.mockRestore();
  });
});

describe('groupAnnotationsByLine', () => {
  it('groups multiple comments and ranges targeting the same { side, resolvedEndLineNumber }', () => {
    const c1: AnchoredComment = {
      ...makeComment({ id: 'c1', side: 'additions', lineNumber: 10 }),
      resolvedLineNumber: 10,
      resolvedEndLineNumber: 10,
      shifted: false,
    };
    const c2: AnchoredComment = {
      ...makeComment({ id: 'c2', side: 'additions', lineNumber: 7, endLineNumber: 10 }),
      resolvedLineNumber: 7,
      resolvedEndLineNumber: 10,
      shifted: false,
    };
    const c3: AnchoredComment = {
      ...makeComment({ id: 'c3', side: 'deletions', lineNumber: 10 }),
      resolvedLineNumber: 10,
      resolvedEndLineNumber: 10,
      shifted: false,
    };
    const c4: AnchoredComment = {
      ...makeComment({ id: 'c4', side: 'additions', lineNumber: 2 }),
      resolvedLineNumber: 2,
      resolvedEndLineNumber: 2,
      shifted: true,
    };

    const grouped = groupAnnotationsByLine([c1, c2, c3, c4]);
    expect(grouped).toEqual([
      { side: 'additions', lineNumber: 2, comments: [c4] },
      { side: 'deletions', lineNumber: 10, comments: [c3] },
      { side: 'additions', lineNumber: 10, comments: [c1, c2] },
    ]);
  });
});

describe('raw file anchoring and reply threading', () => {
  const SAMPLE_FILE = [
    'const first = 1;',
    'const second = 2;',
    'const target = 3;',
    'const fourth = 4;',
    'const fifth = 5;',
    'const sixth = 6;',
    '',
  ].join('\n');

  it('extractRawQuoteAndAnchor extracts 1-based lines with 2-line context and ignores trailing newline', () => {
    expect(extractRawQuoteAndAnchor(SAMPLE_FILE, 3, 4)).toEqual({
      quote: 'const target = 3;\nconst fourth = 4;',
      anchor: {
        before: ['const first = 1;', 'const second = 2;'],
        after: ['const fifth = 5;', 'const sixth = 6;'],
      },
    });

    expect(extractRawQuoteAndAnchor(SAMPLE_FILE, 6, 6)).toEqual({
      quote: 'const sixth = 6;',
      anchor: {
        before: ['const fourth = 4;', 'const fifth = 5;'],
        after: [],
      },
    });

    expect(extractRawQuoteAndAnchor(SAMPLE_FILE, 1, 1)).toEqual({
      quote: 'const first = 1;',
      anchor: {
        before: [],
        after: ['const second = 2;', 'const target = 3;'],
      },
    });
  });

  it('reanchorRawFileComments anchors exact and shifted matches, normalizes side to additions, separates file-level/orphaned, and skips child replies', () => {
    const exact = makeComment({
      id: 'raw-exact',
      filePath: 'src/billing-worker.ts',
      side: 'deletions',
      lineNumber: 3,
      quote: 'const target = 3;',
      anchor: { before: ['const second = 2;'], after: ['const fourth = 4;'] },
    });

    const dupContents = [
      'function a() {',
      '  return run();',
      '  endA();',
      '}',
      'function b() {',
      '  return run();',
      '  endB();',
      '}',
    ].join('\n');
    const shifted = makeComment({
      id: 'raw-shifted',
      filePath: 'src/billing-worker.ts',
      side: 'additions',
      lineNumber: 3, // closer to alpha (line 2), but context matches beta (line 6)
      quote: '  return run();',
      anchor: { before: ['function b() {'], after: ['  endB();', '}'] },
    });

    const fileLevel = makeComment({
      id: 'raw-file',
      filePath: 'src/billing-worker.ts',
      lineNumber: 0,
    });
    const general = makeComment({
      id: 'raw-gen',
      filePath: '',
      lineNumber: 0,
    });
    const missingQuote = makeComment({
      id: 'raw-orphan',
      filePath: 'src/billing-worker.ts',
      lineNumber: 2,
      quote: 'removed line',
    });
    const reply = makeComment({
      id: 'raw-reply',
      parentId: 'raw-exact',
      author: 'agent',
      filePath: 'src/billing-worker.ts',
      lineNumber: 99,
      quote: 'should not anchor or orphan',
    });

    const exactRes = reanchorRawFileComments(
      [exact, fileLevel, general, missingQuote, reply],
      SAMPLE_FILE,
    );
    expect(exactRes.anchored).toEqual([
      {
        ...exact,
        side: 'additions',
        resolvedLineNumber: 3,
        resolvedEndLineNumber: 3,
        shifted: false,
      },
    ]);
    expect(exactRes.fileLevel).toEqual([fileLevel]);
    expect(exactRes.orphaned).toEqual([missingQuote]);

    const shiftedRes = reanchorRawFileComments([shifted], dupContents);
    expect(shiftedRes.orphaned).toEqual([]);
    expect(shiftedRes.anchored).toEqual([
      {
        ...shifted,
        side: 'additions',
        resolvedLineNumber: 6,
        resolvedEndLineNumber: 6,
        shifted: true,
      },
    ]);

    const nullRes = reanchorRawFileComments([exact, fileLevel, reply], null);
    expect(nullRes.anchored).toEqual([]);
    expect(nullRes.fileLevel).toEqual([fileLevel]);
    expect(nullRes.orphaned).toEqual([exact]);
  });

  it('reanchorComments skips child parentId replies so they never produce duplicate anchors or orphans', () => {
    const parent = makeComment({
      id: 'p1',
      side: 'additions',
      lineNumber: 5,
      quote: 'const updated = 30;',
    });
    const replyAnchored = makeComment({
      id: 'r1',
      parentId: 'p1',
      author: 'agent',
      side: 'additions',
      lineNumber: 5,
      quote: 'const updated = 30;',
    });
    const replyOrphan = makeComment({
      id: 'r2',
      parentId: 'p1',
      author: 'agent',
      side: 'additions',
      lineNumber: 99,
      quote: 'nonexistent text',
    });
    const replyFileLevel = makeComment({
      id: 'r3',
      parentId: 'p1',
      author: 'agent',
      lineNumber: 0,
    });

    const result = reanchorComments(
      [parent, replyAnchored, replyOrphan, replyFileLevel],
      SAMPLE_PATCH,
    );
    expect(result.anchored.map((c) => c.id)).toEqual(['p1']);
    expect(result.fileLevel).toEqual([]);
    expect(result.orphaned).toEqual([]);
  });

  it('splitTopLevelAndReplies partitions top-level comments and sorts replies per parent by createdAt asc', () => {
    const p1 = makeComment({ id: 'p1', createdAt: '2026-12-23T19:00:00Z' });
    const p2 = makeComment({ id: 'p2', createdAt: '2026-12-23T19:01:00Z' });
    const rLate = makeComment({
      id: 'r-late',
      parentId: 'p1',
      author: 'agent',
      createdAt: '2026-12-23T19:05:00Z',
    });
    const rEarly = makeComment({
      id: 'r-early',
      parentId: 'p1',
      author: 'agent',
      createdAt: '2026-12-23T19:02:00Z',
    });
    const rTieA = makeComment({
      id: 'r-a',
      parentId: 'p2',
      author: 'agent',
      createdAt: '2026-12-23T19:03:00Z',
    });
    const rTieB = makeComment({
      id: 'r-b',
      parentId: 'p2',
      author: 'agent',
      createdAt: '2026-12-23T19:03:00Z',
    });

    const { topLevel, repliesByParentId } = splitTopLevelAndReplies([
      p1,
      rLate,
      rTieB,
      p2,
      rEarly,
      rTieA,
    ]);

    expect(topLevel.map((c) => c.id)).toEqual(['p1', 'p2']);
    expect(repliesByParentId.get('p1')?.map((c) => c.id)).toEqual(['r-early', 'r-late']);
    expect(repliesByParentId.get('p2')?.map((c) => c.id)).toEqual(['r-a', 'r-b']);
  });
});
