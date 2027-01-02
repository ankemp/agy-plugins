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

  it('normalizes reversed startLine/endLine bounds and stops context at missing lo-1 or hi+1 lines', () => {
    const reversed = extractQuoteAndAnchor(SAMPLE_PATCH, 'additions', 5, 4);
    expect(reversed).toEqual({
      quote: 'const b = 2;\nconst updated = 30;',
      anchor: {
        before: ['const inserted1 = 10;', 'const inserted2 = 20;'],
        after: ['const c = 4;', 'const d = 5;'],
      },
    });

    const gappedHunks = [
      '@@ -1,2 +1,2 @@',
      ' line 1',
      '+line 2',
      '@@ -4,2 +4,2 @@',
      ' line 4',
      '+line 5',
      '@@ -7,2 +7,2 @@',
      ' line 7',
      '+line 8',
    ].join('\n');

    // Line 3 (lo - 1) and line 6 (hi + 1) are missing even though line 2 (lo - 2) and line 7 (hi + 2) exist.
    const gapped = extractQuoteAndAnchor(gappedHunks, 'additions', 5, 4);
    expect(gapped).toEqual({
      quote: 'line 4\nline 5',
      anchor: {
        before: [],
        after: [],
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

describe('parse and reanchor LRU caching', () => {
  it('avoids extra String.prototype.split calls on repeated reanchorComments and extractQuoteAndAnchor calls while returning fresh arrays', () => {
    const patch = [
      'diff --git a/src/cached-diff.ts b/src/cached-diff.ts',
      '--- a/src/cached-diff.ts',
      '+++ b/src/cached-diff.ts',
      '@@ -1,5 +1,6 @@',
      ' const header = 0;',
      '+const inserted = 1;',
      ' const exactLine = 2;',
      '+const shiftedLine = 3;',
      ' const tail = 4;',
      ' const footer = 5;',
    ].join('\n');

    const exact = makeComment({
      id: 'cache-exact',
      filePath: 'src/cached-diff.ts',
      side: 'additions',
      lineNumber: 3,
      quote: 'const exactLine = 2;',
    });
    const shifted = makeComment({
      id: 'cache-shifted',
      filePath: 'src/cached-diff.ts',
      side: 'additions',
      lineNumber: 2,
      quote: 'const shiftedLine = 3;',
      anchor: { before: ['const exactLine = 2;'], after: ['const tail = 4;'] },
    });
    const orphaned = makeComment({
      id: 'cache-orphaned',
      filePath: 'src/cached-diff.ts',
      side: 'additions',
      lineNumber: 5,
      quote: 'nonexistent line',
    });
    const fileLevel = makeComment({
      id: 'cache-file-level',
      filePath: 'src/cached-diff.ts',
      lineNumber: 0,
    });

    const first = reanchorComments([exact, shifted, orphaned, fileLevel], patch);
    expect(first.anchored.map((c) => [c.id, c.resolvedLineNumber, c.shifted])).toEqual([
      ['cache-exact', 3, false],
      ['cache-shifted', 4, true],
    ]);
    expect(first.fileLevel).toEqual([fileLevel]);
    expect(first.orphaned).toEqual([orphaned]);

    const splitSpy = vi.spyOn(String.prototype, 'split');
    try {
      // Fresh array wrapper with the same immutable comment objects (as buildCommentNavList + FileDiffCard do)
      const second = reanchorComments([exact, shifted, orphaned, fileLevel], patch);
      expect(second).toEqual(first);
      expect(second.anchored).not.toBe(first.anchored);
      expect(second.fileLevel).not.toBe(first.fileLevel);
      expect(second.orphaned).not.toBe(first.orphaned);

      // Mutating caller-owned arrays must not corrupt cached entries
      second.anchored.pop();
      second.fileLevel.pop();
      second.orphaned.pop();

      const third = reanchorComments([exact, shifted, orphaned, fileLevel], patch);
      expect(third).toEqual(first);

      // Quote extraction against the same cached patch also avoids reparsing
      const extracted = extractQuoteAndAnchor(patch, 'additions', 3, 4);
      expect(extracted.quote).toBe('const exactLine = 2;\nconst shiftedLine = 3;');
      expect(extractQuoteAndAnchor('', 'additions', 1, 1)).toEqual({
        quote: '',
        anchor: { before: [], after: [] },
      });

      expect(splitSpy).not.toHaveBeenCalled();
    } finally {
      splitSpy.mockRestore();
    }
  });

  it('avoids extra String.prototype.split calls on repeated reanchorRawFileComments and extractRawQuoteAndAnchor calls', () => {
    const contents = [
      'const rawA = 1;',
      'const rawB = 2;',
      'const rawC = 3;',
      'const rawD = 4;',
      '',
    ].join('\n');

    const exact = makeComment({
      id: 'raw-cache-exact',
      filePath: 'src/cached-raw.ts',
      side: 'deletions',
      lineNumber: 2,
      quote: 'const rawB = 2;',
    });
    const shifted = makeComment({
      id: 'raw-cache-shifted',
      filePath: 'src/cached-raw.ts',
      side: 'additions',
      lineNumber: 1,
      quote: 'const rawC = 3;',
    });
    const orphaned = makeComment({
      id: 'raw-cache-orphaned',
      filePath: 'src/cached-raw.ts',
      side: 'additions',
      lineNumber: 4,
      quote: 'missing raw line',
    });

    const first = reanchorRawFileComments([exact, shifted, orphaned], contents);
    expect(first.anchored.map((c) => [c.id, c.side, c.resolvedLineNumber, c.shifted])).toEqual([
      ['raw-cache-exact', 'additions', 2, false],
      ['raw-cache-shifted', 'additions', 3, true],
    ]);
    expect(first.orphaned).toEqual([orphaned]);

    const splitSpy = vi.spyOn(String.prototype, 'split');
    try {
      const second = reanchorRawFileComments([exact, shifted, orphaned], contents);
      expect(second).toEqual(first);
      expect(second.anchored).not.toBe(first.anchored);
      expect(second.orphaned).not.toBe(first.orphaned);

      const extracted = extractRawQuoteAndAnchor(contents, 2, 3);
      expect(extracted.quote).toBe('const rawB = 2;\nconst rawC = 3;');
      expect(extractRawQuoteAndAnchor('', 1, 1)).toEqual({
        quote: '',
        anchor: { before: [], after: [] },
      });

      expect(splitSpy).not.toHaveBeenCalled();
    } finally {
      splitSpy.mockRestore();
    }
  });

  it('evicts the least-recently-used patch and raw file cache entries when exceeding bounded capacity', () => {
    const makeUniquePatch = (idx: number) => `@@ -1,1 +1,1 @@\n+const lruPatch${idx} = ${idx};`;
    const patchEntries = Array.from({ length: 65 }, (_, idx) => ({
      patch: makeUniquePatch(idx),
      comment: makeComment({
        id: `lru-p-${idx}`,
        filePath: `src/lru-${idx}.ts`,
        lineNumber: 1,
        quote: `const lruPatch${idx} = ${idx};`,
      }),
    }));

    // Fill 64 entries (0..63), then touch entry 0 so entry 1 becomes LRU, then insert entry 64
    for (let i = 0; i < 64; i += 1) {
      reanchorComments([patchEntries[i].comment], patchEntries[i].patch);
    }
    reanchorComments([patchEntries[0].comment], patchEntries[0].patch);
    reanchorComments([patchEntries[64].comment], patchEntries[64].patch);

    const patchSplitSpy = vi.spyOn(String.prototype, 'split');
    try {
      // Entry 0 was promoted and entry 64 was just inserted -> cache hits (0 splits)
      reanchorComments([patchEntries[0].comment], patchEntries[0].patch);
      reanchorComments([patchEntries[64].comment], patchEntries[64].patch);
      expect(patchSplitSpy).not.toHaveBeenCalled();

      // Entry 1 was evicted -> triggers reparse
      reanchorComments([patchEntries[1].comment], patchEntries[1].patch);
      expect(patchSplitSpy).toHaveBeenCalled();
    } finally {
      patchSplitSpy.mockRestore();
    }

    const rawEntries = Array.from({ length: 33 }, (_, idx) => ({
      contents: `const lruRaw${idx} = ${idx};\n`,
      comment: makeComment({
        id: `lru-r-${idx}`,
        filePath: `src/lru-raw-${idx}.ts`,
        lineNumber: 1,
        quote: `const lruRaw${idx} = ${idx};`,
      }),
    }));

    // Fill 32 entries (0..31), touch entry 0 so entry 1 becomes LRU, then insert entry 32
    for (let i = 0; i < 32; i += 1) {
      reanchorRawFileComments([rawEntries[i].comment], rawEntries[i].contents);
    }
    reanchorRawFileComments([rawEntries[0].comment], rawEntries[0].contents);
    reanchorRawFileComments([rawEntries[32].comment], rawEntries[32].contents);

    const rawSplitSpy = vi.spyOn(String.prototype, 'split');
    try {
      // Entry 0 and 32 remain cached -> 0 splits
      reanchorRawFileComments([rawEntries[0].comment], rawEntries[0].contents);
      reanchorRawFileComments([rawEntries[32].comment], rawEntries[32].contents);
      expect(rawSplitSpy).not.toHaveBeenCalled();

      // Entry 1 was evicted -> triggers reparse
      reanchorRawFileComments([rawEntries[1].comment], rawEntries[1].contents);
      expect(rawSplitSpy).toHaveBeenCalled();
    } finally {
      rawSplitSpy.mockRestore();
    }
  });
});
