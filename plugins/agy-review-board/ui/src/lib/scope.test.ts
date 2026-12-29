import { describe, expect, it } from 'vitest';
import { renderRoundMarkdown } from '../../../sidecars/review/shared/round-markdown';
import type {
  CommitInfo,
  DiffFileSummary,
  LiveWorktreeInfo,
  ReviewComment,
  ReviewSnapshotDataResponse,
  ScopeSelection,
} from '../api/types';
import {
  buildProvenanceGroups,
  buildWaveGroups,
  buildWorkerGroups,
  filterFilesByCommits,
  isSameScope,
  resolveScopedView,
} from './scope';
import {
  buildCodeFence,
  buildRoundMarkdownPreview,
  formatCommentLocation,
  formatRoundStatus,
  getErrorMessage,
  statusBadgeKey,
} from './format';

function makeFile(overrides: Partial<DiffFileSummary> & { path: string }): DiffFileSummary {
  return {
    status: 'M',
    additions: 1,
    deletions: 0,
    isBinary: false,
    contentHash: 'hash',
    hasUncommitted: false,
    ...overrides,
  };
}

function makeCommit(overrides: Partial<CommitInfo> & { sha: string; files: string[] }): CommitInfo {
  return {
    shortSha: overrides.sha.slice(0, 7),
    subject: 'commit',
    author: 'dev',
    committedAt: '2026-01-01T00:00:00Z',
    provenance: {
      kind: 'plan',
      task: 'worker-a',
      wave: 'wave-1',
      roundId: null,
    },
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<ReviewSnapshotDataResponse> = {},
): ReviewSnapshotDataResponse {
  return {
    unchanged: false,
    etag: 'e1',
    conversationId: 'conv-1',
    repos: [],
    activeRepo: null,
    baseRefInfo: {
      baseRef: 'main',
      baseSha: 'base123',
      source: 'merge-base',
      availableRefs: ['main'],
    },
    commits: [],
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    worktrees: [],
    swarm: null,
    comments: [],
    rounds: [],
    openRound: null,
    viewed: {},
    artifacts: {
      implementationPlan: false,
      designSpec: false,
      walkthrough: false,
    },
    ...overrides,
  };
}

describe('scope helpers', () => {
  it('filterFilesByCommits returns only files referenced by the given commits', () => {
    const files = [makeFile({ path: 'a.ts' }), makeFile({ path: 'b.ts' })];
    const commits = [makeCommit({ sha: 'aaa1111', files: ['a.ts'] })];
    expect(filterFilesByCommits(files, commits).map((f) => f.path)).toEqual(['a.ts']);
  });

  it('buildWaveGroups includes live worktrees, stamps worktreePath/workerName, and dedups by getFileSelectionKey', () => {
    const landedA = makeFile({ path: 'src/a.ts', contentHash: 'landed-a' });
    const wtFileShared = makeFile({ path: 'src/a.ts', contentHash: 'wt-a' });
    const wtFileNew = makeFile({ path: 'src/live.ts', status: 'A', contentHash: 'wt-live' });
    const dupWtFile = makeFile({ path: 'src/live.ts', status: 'A', contentHash: 'wt-live-2' });

    const wt: LiveWorktreeInfo = {
      workerName: 'worker-w2',
      wave: 'wave-2',
      worktreePath: '/wt/worker-w2',
      headSha: 'headw2',
      commits: [],
      files: [wtFileShared, wtFileNew, dupWtFile],
    };

    const wtUnassigned: LiveWorktreeInfo = {
      workerName: 'worker-free',
      wave: null,
      worktreePath: '/wt/free',
      headSha: 'headf',
      commits: [],
      files: [makeFile({ path: 'src/free.ts' })],
    };

    const snapshot = makeSnapshot({
      files: [landedA],
      commits: [
        makeCommit({
          sha: 'c1',
          files: ['src/a.ts'],
          provenance: { kind: 'plan', task: 'worker-w2', wave: 'wave-2', roundId: null },
        }),
      ],
      worktrees: [wt, wtUnassigned],
      swarm: {
        active: true,
        title: 'Test Swarm',
        goal: null,
        tasks: {},
        threads: [{ id: 'wave-1', title: 'Wave 1', goal: 'g1', tasks: [] }],
        members: {},
        briefs: {},
      },
    });

    const groups = buildWaveGroups(snapshot);
    const wave2 = groups.find((g) => g.id === 'wave-2');
    expect(wave2).toBeDefined();
    expect(wave2!.worktrees).toHaveLength(1);
    // Worktree files come first, stamped with worktreePath/workerName, deduped by getFileSelectionKey.
    // main-repo src/a.ts keeps its own key distinct from /wt/worker-w2:src/a.ts.
    expect(wave2!.files).toHaveLength(3);
    expect(wave2!.files[0]).toMatchObject({
      path: 'src/a.ts',
      worktreePath: '/wt/worker-w2',
      workerName: 'worker-w2',
      contentHash: 'wt-a',
    });
    expect(wave2!.files[1]).toMatchObject({
      path: 'src/live.ts',
      worktreePath: '/wt/worker-w2',
      workerName: 'worker-w2',
      contentHash: 'wt-live',
    });
    expect(wave2!.files[2]).toMatchObject({
      path: 'src/a.ts',
      contentHash: 'landed-a',
    });
    expect(wave2!.files[2].worktreePath).toBeUndefined();

    const unassigned = groups.find((g) => g.id === '__unassigned__');
    expect(unassigned).toBeDefined();
    expect(unassigned!.title).toBe('Unassigned commits');
    expect(unassigned!.files[0]).toMatchObject({
      path: 'src/free.ts',
      worktreePath: '/wt/free',
      workerName: 'worker-free',
    });
  });

  it('buildWaveGroups creates a wave group for active worktrees with zero landed commits yet', () => {
    const snapshot = makeSnapshot({
      worktrees: [
        {
          workerName: 'worker-new',
          wave: 'wave-9',
          worktreePath: '/wt/w9',
          headSha: null,
          commits: [],
          files: [makeFile({ path: 'src/new.ts' })],
        },
      ],
    });

    const groups = buildWaveGroups(snapshot);
    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe('wave-9');
    expect(groups[0].commits).toEqual([]);
    expect(groups[0].files).toHaveLength(1);
    expect(groups[0].files[0].worktreePath).toBe('/wt/w9');
  });

  it('buildWorkerGroups merges live worktree files ahead of landed commit files', () => {
    const snapshot = makeSnapshot({
      files: [makeFile({ path: 'src/landed.ts' })],
      commits: [
        makeCommit({
          sha: 'c1',
          files: ['src/landed.ts'],
          provenance: { kind: 'plan', task: 'worker-a', wave: 'wave-1', roundId: null },
        }),
      ],
      worktrees: [
        {
          workerName: 'worker-a',
          wave: 'wave-1',
          worktreePath: '/wt/a',
          headSha: 'h1',
          commits: [],
          files: [makeFile({ path: 'src/landed.ts' }), makeFile({ path: 'src/wip.ts' })],
        },
      ],
    });

    const workers = buildWorkerGroups(snapshot);
    expect(workers).toHaveLength(1);
    expect(workers[0].isLive).toBe(true);
    expect(workers[0].worktreeFiles).toHaveLength(2);
    expect(workers[0].files.map((f) => `${f.worktreePath ?? 'repo'}:${f.path}`)).toEqual([
      '/wt/a:src/landed.ts',
      '/wt/a:src/wip.ts',
      'repo:src/landed.ts',
    ]);
  });

  it('resolveScopedView handles all 5 pivots, activeBrief, invalid selections, and mismatched pivot', () => {
    const planFile = makeFile({ path: 'src/plan.ts' });
    const followupFile = makeFile({ path: 'src/fix.ts' });
    const oneOffFile = makeFile({ path: 'src/oneoff.ts' });
    const uncommittedFile = makeFile({ path: 'src/dirty.ts', hasUncommitted: true });

    const snapshot = makeSnapshot({
      files: [planFile, followupFile, oneOffFile, uncommittedFile],
      commits: [
        makeCommit({
          sha: 'p1',
          files: ['src/plan.ts'],
          provenance: { kind: 'plan', task: 'worker-a', wave: 'wave-1', roundId: null },
        }),
        makeCommit({
          sha: 'f1',
          files: ['src/fix.ts'],
          provenance: { kind: 'review-followup', task: null, wave: null, roundId: 'round-1' },
        }),
        makeCommit({
          sha: 'o1',
          files: ['src/oneoff.ts'],
          provenance: { kind: 'one-off', task: null, wave: null, roundId: null },
        }),
      ],
      worktrees: [
        {
          workerName: 'worker-a',
          wave: 'wave-1',
          worktreePath: '/wt/a',
          headSha: 'h1',
          commits: [],
          files: [makeFile({ path: 'src/plan.ts' })],
        },
      ],
      swarm: {
        active: true,
        title: 'Swarm',
        goal: null,
        tasks: {},
        threads: [{ id: 'wave-1', title: 'Wave 1', goal: '', tasks: ['worker-a'] }],
        members: {},
        briefs: {
          'worker-a': { seq: 5, time: '2026-01-01T00:00:00Z', text: 'Own plan.ts' },
        },
      },
      rounds: [
        {
          roundId: 'round-1',
          index: 1,
          createdAt: '2026-01-01T00:00:00Z',
          mode: 'quick-fix',
          preReviewSha: 'aaa',
          postReviewSha: 'bbb',
          reportedShas: ['f1'],
          status: 'completed',
          exportMdPath: '/r/round-1.md',
          exportJsonPath: '/r/round-1.json',
        },
      ],
    });

    // all pivot
    const allRes = resolveScopedView(snapshot, 'all', { kind: 'all' });
    expect(allRes.isValid).toBe(true);
    expect(allRes.files).toHaveLength(4);
    expect(allRes.activeBrief).toBeNull();

    // wave pivot (valid)
    const waveRes = resolveScopedView(snapshot, 'wave', { kind: 'wave', waveId: 'wave-1' });
    expect(waveRes.isValid).toBe(true);
    expect(waveRes.files[0].worktreePath).toBe('/wt/a');
    expect(waveRes.contributingCommits.map((c) => c.sha)).toEqual(['p1']);

    // wave pivot (missing)
    const waveMissing = resolveScopedView(snapshot, 'wave', { kind: 'wave', waveId: 'gone' });
    expect(waveMissing).toEqual({
      files: [],
      contributingCommits: [],
      activeBrief: null,
      isValid: false,
    });

    // worker pivot (valid + brief)
    const workerRes = resolveScopedView(snapshot, 'worker', {
      kind: 'worker',
      workerName: 'worker-a',
    });
    expect(workerRes.isValid).toBe(true);
    expect(workerRes.activeBrief).toEqual({
      workerName: 'worker-a',
      seq: 5,
      time: '2026-01-01T00:00:00Z',
      text: 'Own plan.ts',
    });
    expect(workerRes.files[0].worktreePath).toBe('/wt/a');

    // worker pivot (missing)
    const workerMissing = resolveScopedView(snapshot, 'worker', {
      kind: 'worker',
      workerName: 'ghost',
    });
    expect(workerMissing.isValid).toBe(false);
    expect(workerMissing.files).toEqual([]);

    // provenance pivot
    const provGroups = buildProvenanceGroups(snapshot);
    expect(provGroups.map((g) => g.id)).toEqual([
      'plan',
      'review-followup',
      'one-off',
      'uncommitted',
    ]);
    const provUncommitted = resolveScopedView(snapshot, 'provenance', {
      kind: 'provenance',
      bucket: 'uncommitted',
    });
    expect(provUncommitted.isValid).toBe(true);
    expect(provUncommitted.contributingCommits).toEqual([]);
    expect(provUncommitted.files.map((f) => f.path)).toEqual(['src/dirty.ts']);

    const provPlan = resolveScopedView(snapshot, 'provenance', {
      kind: 'provenance',
      bucket: 'plan',
    });
    expect(provPlan.isValid).toBe(true);
    expect(provPlan.contributingCommits.map((c) => c.sha)).toEqual(['p1']);
    expect(provPlan.files.map((f) => f.path)).toEqual(['src/plan.ts']);

    // round pivot (valid + invalid)
    const roundOk = resolveScopedView(snapshot, 'round', {
      kind: 'round',
      roundId: 'round-1',
      point: 'post',
    });
    expect(roundOk.isValid).toBe(true);
    expect(roundOk.files).toHaveLength(4);

    const roundBad = resolveScopedView(snapshot, 'round', {
      kind: 'round',
      roundId: 'round-999',
      point: 'pre',
    });
    expect(roundBad.isValid).toBe(false);
    expect(roundBad.files).toEqual([]);

    // mismatched pivot vs selection.kind
    const mismatch = resolveScopedView(snapshot, 'wave', {
      kind: 'worker',
      workerName: 'worker-a',
    });
    expect(mismatch).toEqual({
      files: [],
      contributingCommits: [],
      activeBrief: null,
      isValid: false,
    });
  });

  it('isSameScope handles every discriminated union variant', () => {
    const cases: ScopeSelection[] = [
      { kind: 'all' },
      { kind: 'wave', waveId: 'wave-1' },
      { kind: 'worker', workerName: 'w1' },
      { kind: 'provenance', bucket: 'plan' },
      { kind: 'round', roundId: 'round-1', point: 'post' },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      expect(isSameScope(cases[i], cases[i])).toBe(true);
      for (let j = 0; j < cases.length; j += 1) {
        if (i !== j) {
          expect(isSameScope(cases[i], cases[j])).toBe(false);
        }
      }
    }
    expect(
      isSameScope(
        { kind: 'round', roundId: 'round-1', point: 'pre' },
        { kind: 'round', roundId: 'round-1', point: 'post' },
      ),
    ).toBe(false);
  });
});

describe('format helpers', () => {
  it('formats round statuses including awaiting_reply', () => {
    expect(formatRoundStatus('open')).toBe('Open');
    expect(formatRoundStatus('awaiting_reply')).toBe('Awaiting reply');
    expect(formatRoundStatus('completed')).toBe('Completed');
    expect(formatRoundStatus('exported')).toBe('Exported');
    expect(formatRoundStatus('failed')).toBe('Failed');
  });

  it('maps DiffFileSummary status to CSS badge key', () => {
    expect(statusBadgeKey('A')).toBe('statusA');
    expect(statusBadgeKey('M')).toBe('statusM');
    expect(statusBadgeKey('D')).toBe('statusD');
    expect(statusBadgeKey('R')).toBe('statusR');
    expect(statusBadgeKey('C')).toBe('statusC');
    expect(statusBadgeKey('U')).toBe('statusU');
  });

  it('extracts error messages with fallback', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
    expect(getErrorMessage(new Error('   '), 'custom fallback')).toBe('custom fallback');
    expect(getErrorMessage('raw string')).toBe('Action failed. Please try again.');
    expect(getErrorMessage(null, 'nope')).toBe('nope');
  });

  it('builds code fences longer than embedded backtick runs', () => {
    expect(buildCodeFence('plain code')).toBe('```');
    expect(buildCodeFence('has ``` triple')).toBe('````');
    expect(buildCodeFence('has ```` quad')).toBe('`````');
  });

  it('formats comment locations and sorts round markdown preview consistently', () => {
    const c1: ReviewComment = {
      id: 'c1',
      filePath: 'b.ts',
      side: 'additions',
      lineNumber: 10,
      endLineNumber: 12,
      quote: 'const x = ```1```;',
      anchor: { before: [], after: [] },
      body: 'Fix b',
      createdAt: '2026-01-01T00:00:02Z',
      resolved: false,
      roundId: null,
    };
    const c2: ReviewComment = {
      id: 'c2',
      filePath: 'a.ts',
      side: 'deletions',
      lineNumber: 3,
      quote: 'old()',
      anchor: { before: [], after: [] },
      body: 'Fix a',
      createdAt: '2026-01-01T00:00:01Z',
      resolved: false,
      roundId: null,
    };
    const c3: ReviewComment = {
      id: 'c3',
      filePath: '',
      side: 'additions',
      lineNumber: 0,
      quote: '',
      anchor: { before: [], after: [] },
      body: 'General note comment',
      createdAt: '2026-01-01T00:00:03Z',
      resolved: false,
      roundId: null,
    };
    const c4: ReviewComment = {
      id: 'c4',
      filePath: 'file.ts',
      side: 'additions',
      lineNumber: 0,
      quote: '',
      anchor: { before: [], after: [] },
      body: 'File note',
      createdAt: '2026-01-01T00:00:04Z',
      resolved: false,
      roundId: null,
    };

    expect(formatCommentLocation(c1)).toBe('b.ts:10-12 (additions)');
    expect(formatCommentLocation(c2)).toBe('a.ts:3 (deletions)');
    expect(formatCommentLocation(c3)).toBe('General comment');
    expect(formatCommentLocation(c4)).toBe('file.ts (file)');

    const md = buildRoundMarkdownPreview({
      comments: [c1, c2, c3, c4],
      generalNote: 'Please check',
    });
    expect(md.indexOf('### a.ts:3 (deletions)')).toBeGreaterThan(-1);
    expect(md.indexOf('### b.ts:10-12 (additions)')).toBeGreaterThan(
      md.indexOf('### a.ts:3 (deletions)'),
    );
    expect(md).toContain('````\nconst x = ```1```;\n````');
    expect(md).toContain('## General Note\n\nPlease check');
    expect(md).toContain('## General Comments\n\n- General note comment');
    expect(md).toContain('## File-Level Comments\n\n### `file.ts`\n\n- File note');
  });

  it('ignores createdAt for tie-breaking and matches renderRoundMarkdown body output', () => {
    const comments: ReviewComment[] = [
      {
        id: 'gen-2',
        filePath: '',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'General 2',
        createdAt: '2026-01-01T00:00:01Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'gen-1',
        filePath: '',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'General 1',
        createdAt: '2026-01-01T00:00:09Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'file-2',
        filePath: 'src/shared.ts',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'File 2',
        createdAt: '2026-01-01T00:00:01Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'file-1',
        filePath: 'src/shared.ts',
        side: 'additions',
        lineNumber: 0,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'File 1',
        createdAt: '2026-01-01T00:00:08Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'line-range',
        filePath: 'src/shared.ts',
        side: 'additions',
        lineNumber: 12,
        endLineNumber: 15,
        quote: 'range()',
        anchor: { before: [], after: [] },
        body: 'Line range 12-15',
        createdAt: '2026-01-01T00:00:01Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'line-del',
        filePath: 'src/shared.ts',
        side: 'deletions',
        lineNumber: 12,
        quote: 'removed()',
        anchor: { before: [], after: [] },
        body: 'Line 12 deletions',
        createdAt: '2026-01-01T00:00:02Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'line-add-2',
        filePath: 'src/shared.ts',
        side: 'additions',
        lineNumber: 12,
        quote: 'added2()',
        anchor: { before: [], after: [] },
        body: 'Line 12 additions 2',
        createdAt: '2026-01-01T00:00:03Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'line-add-1',
        filePath: 'src/shared.ts',
        side: 'additions',
        lineNumber: 12,
        quote: 'added1()',
        anchor: { before: [], after: [] },
        body: 'Line 12 additions 1',
        createdAt: '2026-01-01T00:00:09Z',
        resolved: false,
        roundId: null,
      },
    ];

    const generalNote = 'Check parity across UI and sidecar.';
    const preview = buildRoundMarkdownPreview({ comments, generalNote });
    const full = renderRoundMarkdown({
      round: {
        roundId: 'round-1',
        index: 1,
        createdAt: '2026-01-01T00:00:10Z',
        mode: 'quick-fix',
        preReviewSha: 'abc1234',
      },
      repoRoot: '/repo',
      branch: 'feat/test',
      comments,
      generalNote,
    });

    expect(preview.startsWith('# Review Feedback Preview\n\n- **Comments:** 8')).toBe(true);
    expect(preview.endsWith('\n')).toBe(false);
    expect(full.endsWith('\n')).toBe(true);

    const bodyMarker = `- **Comments:** ${comments.length}`;
    expect(full.slice(full.indexOf(bodyMarker))).toBe(
      `${preview.slice(preview.indexOf(bodyMarker))}\n`,
    );

    const orderedSnippets = [
      '- General 1',
      '- General 2',
      '- File 1',
      '- File 2',
      'Line 12 additions 1',
      'Line 12 additions 2',
      'Line 12 deletions',
      'Line range 12-15',
    ];
    let lastPos = -1;
    for (const snippet of orderedSnippets) {
      const pos = preview.indexOf(snippet);
      expect(pos).toBeGreaterThan(lastPos);
      lastPos = pos;
    }
  });
});
