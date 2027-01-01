import { describe, expect, it, vi } from 'vitest';
import type {
  ContextFileLoadState,
  ContextFileSummary,
  DiffFileSummary,
  FileDiffResponse,
  ReviewComment,
} from '../api/types';
import { getFilePatchKey } from '../api/types';
import {
  buildCommentNavList,
  filterNavListByScope,
  filterVisibleTopLevelComments,
  hasTriageableComments,
  resolveAutoAdvanceTarget,
  resolveNextNavComment,
  sortCommentsForSidebar,
  type NavigableComment,
} from './commentNav';

function makeComment(overrides: Partial<ReviewComment> & { id: string }): ReviewComment {
  return {
    filePath: 'src/a.ts',
    side: 'additions',
    lineNumber: 1,
    quote: 'const x = 1;',
    anchor: { before: [], after: [] },
    body: `Comment ${overrides.id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    resolved: false,
    roundId: null,
    ...overrides,
  };
}

function makeFile(overrides: Partial<DiffFileSummary> & { path: string }): DiffFileSummary {
  return {
    status: 'M',
    additions: 1,
    deletions: 1,
    isBinary: false,
    contentHash: 'hash-1',
    hasUncommitted: false,
    ...overrides,
  };
}

const SIMPLE_PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,3 @@',
  ' const keep = true;',
  '-const oldVal = 1;',
  '+const newVal = 2;',
  ' export { keep };',
].join('\n');

describe('commentNav', () => {
  describe('hasTriageableComments & filterVisibleTopLevelComments', () => {
    it('detects triageable comments accurately', () => {
      expect(hasTriageableComments([makeComment({ id: 'h1' })])).toBe(false);
      expect(hasTriageableComments([makeComment({ id: 'p1', triageStatus: 'proposed' })])).toBe(
        true,
      );
      expect(hasTriageableComments([makeComment({ id: 'd1', triageStatus: 'dismissed' })])).toBe(
        true,
      );
      expect(
        hasTriageableComments([makeComment({ id: 'r1', resolved: true, resolvedBy: 'agent' })]),
      ).toBe(true);
    });

    it('matches DiffWorkspace filtering rules for dismissed, agentResolvedOnly, and AI-only source/severity', () => {
      const human = makeComment({ id: 'human' });
      const proposedA = makeComment({
        id: 'proposed-a',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'security',
        severity: 'critical',
      });
      const proposedB = makeComment({
        id: 'proposed-b',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'lint',
        severity: 'warning',
      });
      const dismissed = makeComment({
        id: 'dismissed',
        author: 'agent',
        triageStatus: 'dismissed',
        source: 'security',
        severity: 'note',
      });
      const agentResolved = makeComment({
        id: 'agent-resolved',
        author: 'agent',
        triageStatus: 'approved',
        resolved: true,
        resolvedBy: 'agent',
        source: 'security',
        severity: 'suggestion',
      });

      const all = [human, proposedA, proposedB, dismissed, agentResolved];
      const hasTriageable = hasTriageableComments(all);
      expect(hasTriageable).toBe(true);

      // Default hides dismissed only
      expect(
        filterVisibleTopLevelComments(
          all,
          { activeSource: '', activeSeverity: '', agentResolvedOnly: false, showDismissed: false },
          hasTriageable,
        ).map((c) => c.id),
      ).toEqual(['human', 'proposed-a', 'proposed-b', 'agent-resolved']);

      // showDismissed reveals dismissed
      expect(
        filterVisibleTopLevelComments(
          all,
          { activeSource: '', activeSeverity: '', agentResolvedOnly: false, showDismissed: true },
          hasTriageable,
        ).map((c) => c.id),
      ).toEqual(['human', 'proposed-a', 'proposed-b', 'dismissed', 'agent-resolved']);

      // agentResolvedOnly filters to agent-resolved comments
      expect(
        filterVisibleTopLevelComments(
          all,
          { activeSource: '', activeSeverity: '', agentResolvedOnly: true, showDismissed: false },
          hasTriageable,
        ).map((c) => c.id),
      ).toEqual(['agent-resolved']);

      // activeSource/activeSeverity filter AI-imported comments while keeping human comments visible
      expect(
        filterVisibleTopLevelComments(
          all,
          {
            activeSource: 'security',
            activeSeverity: 'critical',
            agentResolvedOnly: false,
            showDismissed: false,
          },
          hasTriageable,
        ).map((c) => c.id),
      ).toEqual(['human', 'proposed-a']);
    });

    it('ignores triage filters when hasTriageable is false (except dismissed)', () => {
      const human = makeComment({ id: 'h1' });
      expect(
        filterVisibleTopLevelComments(
          [human],
          {
            activeSource: 'security',
            activeSeverity: 'critical',
            agentResolvedOnly: true,
            showDismissed: false,
          },
          false,
        ).map((c) => c.id),
      ).toEqual(['h1']);
    });
  });

  describe('buildCommentNavList', () => {
    it('returns empty array when canComment is false', () => {
      const nav = buildCommentNavList({
        canComment: false,
        visibleComments: [makeComment({ id: 'g1', filePath: '', lineNumber: 0 })],
        files: [makeFile({ path: 'src/a.ts' })],
        allBranchFilePaths: new Set(['src/a.ts']),
        contextFiles: [],
        showMissingFileOrphans: true,
        showContextFiles: true,
        patchesByKey: {},
        contextFilesByPath: {},
        baseSha: 'base',
      });
      expect(nav).toEqual([]);
    });

    it('orders General -> Missing Orphans -> Diff files (level, orphan, inline) -> Context files', () => {
      const fileA = makeFile({ path: 'src/a.ts', contentHash: 'h-a' });
      const fileB = makeFile({ path: 'src/b.ts', contentHash: 'h-b' });
      const ctxFile: ContextFileSummary = {
        path: 'src/ctx.ts',
        exists: true,
        isBinary: false,
        sizeBytes: 100,
      };

      const patchKeyA = getFilePatchKey('base', fileA);
      const patchesByKey: Record<string, FileDiffResponse | undefined> = {
        [patchKeyA]: {
          path: 'src/a.ts',
          worktreePath: null,
          patch: SIMPLE_PATCH,
          isBinary: false,
          truncated: false,
        },
        [getFilePatchKey('base', fileB)]: {
          path: 'src/b.ts',
          worktreePath: null,
          patch: '',
          isBinary: false,
          truncated: false,
        },
      };

      const contextFilesByPath: Record<string, ContextFileLoadState | undefined> = {
        'src/ctx.ts': {
          status: 'loaded',
          data: {
            path: 'src/ctx.ts',
            contents: 'line1\nline2\nline3\n',
            sizeBytes: 18,
            isBinary: false,
            truncated: false,
            missing: false,
          },
        },
      };

      const comments = [
        makeComment({
          id: 'ctx-inline',
          filePath: 'src/ctx.ts',
          lineNumber: 2,
          quote: 'line2',
        }),
        makeComment({
          id: 'ctx-level',
          filePath: 'src/ctx.ts',
          lineNumber: 0,
          quote: '',
        }),
        makeComment({
          id: 'ctx-orphan',
          filePath: 'src/ctx.ts',
          lineNumber: 9,
          quote: 'nope',
        }),
        makeComment({
          id: 'a-add-2',
          filePath: 'src/a.ts',
          side: 'additions',
          lineNumber: 2,
          quote: 'const newVal = 2;',
        }),
        makeComment({
          id: 'a-del-2',
          filePath: 'src/a.ts',
          side: 'deletions',
          lineNumber: 2,
          quote: 'const oldVal = 1;',
        }),
        makeComment({
          id: 'a-orphan',
          filePath: 'src/a.ts',
          side: 'additions',
          lineNumber: 99,
          quote: 'missing line',
        }),
        makeComment({
          id: 'a-level',
          filePath: 'src/a.ts',
          lineNumber: 0,
          quote: '',
        }),
        makeComment({
          id: 'b-empty-patch-orphan',
          filePath: 'src/b.ts',
          lineNumber: 3,
          quote: 'anything',
        }),
        makeComment({
          id: 'excluded-by-scope',
          filePath: 'src/other-worker.ts',
          lineNumber: 5,
          quote: 'x',
        }),
        makeComment({
          id: 'missing-orphan',
          filePath: 'src/deleted-completely.ts',
          lineNumber: 7,
          quote: 'gone',
        }),
        makeComment({
          id: 'general-1',
          filePath: '',
          lineNumber: 0,
          quote: '',
        }),
      ];

      const nav = buildCommentNavList({
        canComment: true,
        visibleComments: comments,
        files: [fileA, fileB],
        allBranchFilePaths: new Set(['src/a.ts', 'src/b.ts', 'src/other-worker.ts']),
        contextFiles: [ctxFile],
        showMissingFileOrphans: true,
        showContextFiles: true,
        patchesByKey,
        contextFilesByPath,
        baseSha: 'base',
      });

      expect(nav.map((item) => [item.comment.id, item.bucket, item.fileKey])).toEqual([
        ['general-1', 'general', null],
        ['missing-orphan', 'missing-orphan', null],
        ['a-level', 'file-level', 'repo:src/a.ts'],
        ['a-orphan', 'file-orphan', 'repo:src/a.ts'],
        ['a-del-2', 'file-inline', 'repo:src/a.ts'],
        ['a-add-2', 'file-inline', 'repo:src/a.ts'],
        ['b-empty-patch-orphan', 'file-orphan', 'repo:src/b.ts'],
        ['ctx-level', 'context-level', 'context:src/ctx.ts'],
        ['ctx-orphan', 'context-orphan', 'context:src/ctx.ts'],
        ['ctx-inline', 'context-inline', 'context:src/ctx.ts'],
      ]);
    });

    it('preserves unloaded patch and context file inline comments in line/side order', () => {
      const file = makeFile({ path: 'src/unloaded.ts', contentHash: 'h-u' });
      const rasterFile = makeFile({
        path: 'assets/logo.png',
        isBinary: true,
        contentHash: 'h-img',
      });
      const ctxFile: ContextFileSummary = {
        path: 'src/ctx-unloaded.ts',
        exists: true,
        isBinary: false,
        sizeBytes: 50,
      };

      const nav = buildCommentNavList({
        canComment: true,
        visibleComments: [
          makeComment({
            id: 'u-add-10',
            filePath: 'src/unloaded.ts',
            side: 'additions',
            lineNumber: 10,
          }),
          makeComment({
            id: 'u-add-5',
            filePath: 'src/unloaded.ts',
            side: 'additions',
            lineNumber: 5,
          }),
          makeComment({
            id: 'u-del-5',
            filePath: 'src/unloaded.ts',
            side: 'deletions',
            lineNumber: 5,
          }),
          makeComment({
            id: 'img-line',
            filePath: 'assets/logo.png',
            side: 'additions',
            lineNumber: 2,
          }),
          makeComment({ id: 'ctx-12', filePath: 'src/ctx-unloaded.ts', lineNumber: 12 }),
          makeComment({ id: 'ctx-3', filePath: 'src/ctx-unloaded.ts', lineNumber: 3 }),
        ],
        files: [file, rasterFile],
        allBranchFilePaths: new Set(['src/unloaded.ts', 'assets/logo.png']),
        contextFiles: [ctxFile],
        showMissingFileOrphans: true,
        showContextFiles: true,
        patchesByKey: {},
        contextFilesByPath: { 'src/ctx-unloaded.ts': { status: 'loading' } },
        baseSha: 'base',
      });

      expect(nav.map((item) => [item.comment.id, item.bucket, item.resolvedLine])).toEqual([
        ['u-del-5', 'file-inline', 5],
        ['u-add-5', 'file-inline', 5],
        ['u-add-10', 'file-inline', 10],
        ['img-line', 'file-orphan', 2],
        ['ctx-3', 'context-inline', 3],
        ['ctx-12', 'context-inline', 12],
      ]);
    });

    it('preserves insertion order for unloaded context comments on the same line with different side values', () => {
      const ctxFile: ContextFileSummary = {
        path: 'src/ctx-unloaded.ts',
        exists: true,
        isBinary: false,
        sizeBytes: 50,
      };

      const nav = buildCommentNavList({
        canComment: true,
        visibleComments: [
          makeComment({
            id: 'ctx-add-5',
            filePath: 'src/ctx-unloaded.ts',
            side: 'additions',
            lineNumber: 5,
          }),
          makeComment({
            id: 'ctx-del-5',
            filePath: 'src/ctx-unloaded.ts',
            side: 'deletions',
            lineNumber: 5,
          }),
          makeComment({
            id: 'ctx-level',
            filePath: 'src/ctx-unloaded.ts',
            side: 'additions',
            lineNumber: 0,
          }),
        ],
        files: [],
        allBranchFilePaths: new Set(),
        contextFiles: [ctxFile],
        showMissingFileOrphans: true,
        showContextFiles: true,
        patchesByKey: {},
        contextFilesByPath: { 'src/ctx-unloaded.ts': { status: 'loading' } },
        baseSha: 'base',
      });

      expect(
        nav.map((item) => [item.comment.id, item.bucket, item.resolvedLine, item.side]),
      ).toEqual([
        ['ctx-level', 'context-level', null, 'additions'],
        ['ctx-add-5', 'context-inline', 5, 'additions'],
        ['ctx-del-5', 'context-inline', 5, 'deletions'],
      ]);
    });

    it('omits missing orphans when showMissingFileOrphans=false and context files when showContextFiles=false', () => {
      const ctxFile: ContextFileSummary = {
        path: 'src/ctx.ts',
        exists: true,
        isBinary: false,
        sizeBytes: 10,
      };
      const nav = buildCommentNavList({
        canComment: true,
        visibleComments: [
          makeComment({ id: 'orphan', filePath: 'src/gone.ts', lineNumber: 1 }),
          makeComment({ id: 'ctx', filePath: 'src/ctx.ts', lineNumber: 1 }),
        ],
        files: [],
        allBranchFilePaths: new Set(),
        contextFiles: [ctxFile],
        showMissingFileOrphans: false,
        showContextFiles: false,
        patchesByKey: {},
        contextFilesByPath: {},
        baseSha: 'base',
      });
      expect(nav).toEqual([]);
    });

    it('buckets loaded binary/truncated/missing context file line comments as context-orphan', () => {
      const ctxFile: ContextFileSummary = {
        path: 'src/big.ts',
        exists: true,
        isBinary: false,
        sizeBytes: 999999,
      };
      const nav = buildCommentNavList({
        canComment: true,
        visibleComments: [makeComment({ id: 'c1', filePath: 'src/big.ts', lineNumber: 4 })],
        files: [],
        allBranchFilePaths: new Set(),
        contextFiles: [ctxFile],
        showMissingFileOrphans: true,
        showContextFiles: true,
        patchesByKey: {},
        contextFilesByPath: {
          'src/big.ts': {
            status: 'loaded',
            data: {
              path: 'src/big.ts',
              contents: 'line1\nline2\nline3\nline4\n',
              sizeBytes: 999999,
              isBinary: false,
              truncated: true,
              missing: false,
            },
          },
        },
        baseSha: 'base',
      });
      expect(nav.map((item) => [item.comment.id, item.bucket])).toEqual([['c1', 'context-orphan']]);
    });

    it('emits each comment ID at most once when files contain duplicate file.path entries across worktree and landed branch', () => {
      const worktreeFile = makeFile({
        path: 'src/a.ts',
        worktreePath: '/tmp/wt1',
        contentHash: 'h-wt',
      });
      const landedFile = makeFile({
        path: 'src/a.ts',
        worktreePath: undefined,
        contentHash: 'h-landed',
      });
      const nav = buildCommentNavList({
        canComment: true,
        visibleComments: [
          makeComment({
            id: 'c1',
            filePath: 'src/a.ts',
            lineNumber: 2,
            quote: 'const newVal = 2;',
          }),
          makeComment({ id: 'c2', filePath: 'src/a.ts', lineNumber: 5, quote: 'const other = 3;' }),
        ],
        files: [worktreeFile, landedFile],
        allBranchFilePaths: new Set(['src/a.ts']),
        contextFiles: [],
        showMissingFileOrphans: true,
        showContextFiles: true,
        patchesByKey: {},
        contextFilesByPath: {},
        baseSha: 'base',
      });

      expect(nav.map((item) => item.comment.id)).toEqual(['c1', 'c2']);
      expect(resolveNextNavComment(nav, 'c1', 'next')?.comment.id).toBe('c2');
      expect(resolveNextNavComment(nav, 'c2', 'next')?.comment.id).toBe('c1');
    });
  });

  describe('filterNavListByScope & sortCommentsForSidebar', () => {
    const mkNav = (comment: ReviewComment): NavigableComment => ({
      comment,
      bucket: 'file-inline',
      fileKey: 'repo:src/a.ts',
      filePath: comment.filePath,
      resolvedLine: comment.lineNumber,
      side: comment.side,
    });

    it('filterNavListByScope("attention") keeps proposed and active unresolved only', () => {
      const items = [
        mkNav(makeComment({ id: 'proposed', triageStatus: 'proposed' })),
        mkNav(makeComment({ id: 'active' })),
        mkNav(makeComment({ id: 'resolved', resolved: true })),
        mkNav(makeComment({ id: 'dismissed', triageStatus: 'dismissed' })),
      ];
      expect(filterNavListByScope(items, 'attention').map((i) => i.comment.id)).toEqual([
        'proposed',
        'active',
      ]);
      expect(filterNavListByScope(items, 'all').map((i) => i.comment.id)).toEqual([
        'proposed',
        'active',
        'resolved',
        'dismissed',
      ]);
    });

    it('sortCommentsForSidebar orders severity critical -> warning -> suggestion -> note -> none', () => {
      const items = [
        mkNav(makeComment({ id: 'none-1' })),
        mkNav(makeComment({ id: 'note', severity: 'note' })),
        mkNav(makeComment({ id: 'warning', severity: 'warning' })),
        mkNav(makeComment({ id: 'critical', severity: 'critical' })),
        mkNav(makeComment({ id: 'suggestion', severity: 'suggestion' })),
        mkNav(makeComment({ id: 'none-2' })),
      ];
      expect(sortCommentsForSidebar(items, 'file').map((i) => i.comment.id)).toEqual([
        'none-1',
        'note',
        'warning',
        'critical',
        'suggestion',
        'none-2',
      ]);
      expect(sortCommentsForSidebar(items, 'severity').map((i) => i.comment.id)).toEqual([
        'critical',
        'warning',
        'suggestion',
        'note',
        'none-1',
        'none-2',
      ]);
    });
  });

  describe('resolveNextNavComment & resolveAutoAdvanceTarget', () => {
    const mkNav = (id: string, overrides: Partial<ReviewComment> = {}): NavigableComment => ({
      comment: makeComment({ id, ...overrides }),
      bucket: 'file-inline',
      fileKey: 'repo:src/a.ts',
      filePath: 'src/a.ts',
      resolvedLine: 1,
      side: 'additions',
    });

    it('wraps around cleanly for next and prev and handles null/missing currentId', () => {
      const items = [mkNav('c1'), mkNav('c2'), mkNav('c3')];
      expect(resolveNextNavComment([], null, 'next')).toBeNull();
      expect(resolveNextNavComment(items, null, 'next')?.comment.id).toBe('c1');
      expect(resolveNextNavComment(items, null, 'prev')?.comment.id).toBe('c3');
      expect(resolveNextNavComment(items, 'missing', 'next')?.comment.id).toBe('c1');
      expect(resolveNextNavComment(items, 'missing', 'prev')?.comment.id).toBe('c3');
      expect(resolveNextNavComment(items, 'c1', 'next')?.comment.id).toBe('c2');
      expect(resolveNextNavComment(items, 'c3', 'next')?.comment.id).toBe('c1');
      expect(resolveNextNavComment(items, 'c1', 'prev')?.comment.id).toBe('c3');
    });

    it('auto-advances to the next proposed comment wrapping around, or null when none remain', () => {
      const items = [
        mkNav('p1', { triageStatus: 'proposed' }),
        mkNav('h1'),
        mkNav('p2', { triageStatus: 'proposed' }),
        mkNav('p3', { triageStatus: 'proposed' }),
      ];
      expect(resolveAutoAdvanceTarget(items, 'p1')?.comment.id).toBe('p2');
      expect(resolveAutoAdvanceTarget(items, 'p3')?.comment.id).toBe('p1');
      expect(
        resolveAutoAdvanceTarget([mkNav('only', { triageStatus: 'proposed' })], 'only'),
      ).toBeNull();
      expect(resolveAutoAdvanceTarget([mkNav('h1'), mkNav('h2')], 'h1')).toBeNull();
    });
  });

  describe('incremental buildCommentNavList caching', () => {
    it('does not re-split already-cached patches or raw context files on repeated calls', () => {
      const fileA = makeFile({ path: 'src/nav-cached-a.ts', contentHash: 'h-nav-a' });
      const fileB = makeFile({ path: 'src/nav-cached-b.ts', contentHash: 'h-nav-b' });
      const ctxFile: ContextFileSummary = {
        path: 'src/nav-cached-ctx.ts',
        exists: true,
        isBinary: false,
        sizeBytes: 64,
      };

      const patchA = [
        'diff --git a/src/nav-cached-a.ts b/src/nav-cached-a.ts',
        '--- a/src/nav-cached-a.ts',
        '+++ b/src/nav-cached-a.ts',
        '@@ -1,2 +1,2 @@',
        ' const navA1 = 1;',
        '+const navA2 = 2;',
      ].join('\n');
      const patchB = [
        'diff --git a/src/nav-cached-b.ts b/src/nav-cached-b.ts',
        '--- a/src/nav-cached-b.ts',
        '+++ b/src/nav-cached-b.ts',
        '@@ -1,2 +1,2 @@',
        ' const navB1 = 1;',
        '+const navB2 = 2;',
      ].join('\n');
      const ctxContents = 'const navCtx1 = 1;\nconst navCtx2 = 2;\n';

      const comments = [
        makeComment({
          id: 'nav-a',
          filePath: 'src/nav-cached-a.ts',
          lineNumber: 2,
          quote: 'const navA2 = 2;',
        }),
        makeComment({
          id: 'nav-b',
          filePath: 'src/nav-cached-b.ts',
          lineNumber: 2,
          quote: 'const navB2 = 2;',
        }),
        makeComment({
          id: 'nav-ctx',
          filePath: 'src/nav-cached-ctx.ts',
          lineNumber: 2,
          quote: 'const navCtx2 = 2;',
        }),
      ];

      const patchesByKey: Record<string, FileDiffResponse | undefined> = {
        [getFilePatchKey('base', fileA)]: {
          path: fileA.path,
          worktreePath: null,
          patch: patchA,
          isBinary: false,
          truncated: false,
        },
        [getFilePatchKey('base', fileB)]: {
          path: fileB.path,
          worktreePath: null,
          patch: patchB,
          isBinary: false,
          truncated: false,
        },
      };
      const contextFilesByPath: Record<string, ContextFileLoadState | undefined> = {
        'src/nav-cached-ctx.ts': {
          status: 'loaded',
          data: {
            path: 'src/nav-cached-ctx.ts',
            contents: ctxContents,
            sizeBytes: ctxContents.length,
            isBinary: false,
            truncated: false,
            missing: false,
          },
        },
      };

      const params = {
        canComment: true,
        visibleComments: comments,
        files: [fileA, fileB],
        allBranchFilePaths: new Set([fileA.path, fileB.path]),
        contextFiles: [ctxFile],
        showMissingFileOrphans: true,
        showContextFiles: true,
        patchesByKey,
        contextFilesByPath,
        baseSha: 'base',
      };

      const first = buildCommentNavList(params);
      expect(first.map((item) => [item.comment.id, item.bucket, item.resolvedLine])).toEqual([
        ['nav-a', 'file-inline', 2],
        ['nav-b', 'file-inline', 2],
        ['nav-ctx', 'context-inline', 2],
      ]);

      const splitSpy = vi.spyOn(String.prototype, 'split');
      try {
        const second = buildCommentNavList({
          ...params,
          patchesByKey: { ...patchesByKey },
          contextFilesByPath: { ...contextFilesByPath },
        });
        expect(second).toEqual(first);
        expect(splitSpy).not.toHaveBeenCalled();
      } finally {
        splitSpy.mockRestore();
      }
    });
  });
});
