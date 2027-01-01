import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CommitInfo,
  DiffFileSummary,
  ReviewRound,
  ReviewSnapshotDataResponse,
  TurnSummary,
} from '../api/types';
import { ScopeSidebar, type ScopeSidebarProps } from './ScopeSidebar';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeFile(path: string, overrides: Partial<DiffFileSummary> = {}): DiffFileSummary {
  return {
    path,
    status: overrides.status ?? 'M',
    additions: overrides.additions ?? 2,
    deletions: overrides.deletions ?? 1,
    isBinary: overrides.isBinary ?? false,
    hasUncommitted: overrides.hasUncommitted ?? false,
    contentHash: overrides.contentHash ?? `hash-${path}`,
    ...overrides,
  };
}

function makeCommit(sha: string, overrides: Partial<CommitInfo> = {}): CommitInfo {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject: overrides.subject ?? 'commit',
    author: overrides.author ?? 'Dev',
    committedAt: overrides.committedAt ?? '2026-12-23T20:00:00Z',
    files: overrides.files ?? ['src/a.ts'],
    provenance: overrides.provenance ?? {
      kind: 'plan',
      task: 'worker-1',
      wave: 'wave-1',
      roundId: null,
    },
  };
}

function makeRound(roundId: string, index = 1): ReviewRound {
  return {
    roundId,
    index,
    createdAt: '2026-12-23T20:00:00Z',
    mode: 'quick-fix',
    preReviewSha: '1111111111111111111111111111111111111111',
    postReviewSha: '2222222222222222222222222222222222222222',
    reportedShas: ['2222222222222222222222222222222222222222'],
    status: 'completed',
    exportMdPath: '/tmp/r1.md',
    exportJsonPath: '/tmp/r1.json',
  };
}

function makeTurn(overrides: Partial<TurnSummary> = {}): TurnSummary {
  const index = overrides.index ?? 1;
  return {
    turnId: overrides.turnId ?? `turn-${index}`,
    index,
    conversationId: overrides.conversationId ?? 'conv-1',
    prompt: overrides.prompt ?? `Update file for turn ${index}`,
    startedAt: overrides.startedAt ?? '2026-12-29T19:00:00Z',
    endedAt: overrides.endedAt ?? '2026-12-29T19:01:00Z',
    terminationReason: overrides.terminationReason ?? 'NO_TOOL_CALL',
    roundId: overrides.roundId ?? null,
    changedFileCount: overrides.changedFileCount ?? 2,
    hasImages: overrides.hasImages ?? false,
  };
}

function makeSnapshot(
  files: DiffFileSummary[],
  overrides: Partial<ReviewSnapshotDataResponse> = {},
): ReviewSnapshotDataResponse {
  return {
    unchanged: false,
    conversationId: 'conv-1',
    etag: 'etag-1',
    repos: [
      {
        name: 'repo',
        repoRoot: '/repo',
        branch: 'feat/test',
        headSha: '2222222222222222222222222222222222222222',
      },
    ],
    activeRepo: {
      name: 'repo',
      repoRoot: '/repo',
      branch: 'feat/test',
      headSha: '2222222222222222222222222222222222222222',
    },
    baseRefInfo: {
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      source: 'merge-base',
      availableRefs: ['main'],
    },
    files,
    totalAdditions: 6,
    totalDeletions: 3,
    commits: [makeCommit('2222222222222222222222222222222222222222')],
    worktrees: [],
    swarm: null,
    turns: [],
    comments: [],
    viewed: {},
    rounds: [makeRound('round-1', 1)],
    openRound: null,
    artifacts: { implementationPlan: true, designSpec: false, walkthrough: false },
    ...overrides,
  };
}

function makeProps(
  files: DiffFileSummary[],
  overrides: Partial<ScopeSidebarProps> = {},
  snapshotOverrides: Partial<ReviewSnapshotDataResponse> = {},
): ScopeSidebarProps {
  const snapshot = makeSnapshot(files, snapshotOverrides);
  return {
    pivot: 'all',
    snapshot,
    scopedView: {
      files,
      isValid: true,
      activeBrief: null,
      contributingCommits: snapshot.commits,
    },
    selectedScope: { kind: 'all' },
    onSelectScope: vi.fn(),
    selectedFileKey: null,
    onSelectFile: vi.fn(),
    onToggleViewed: vi.fn(),
    onJumpToPlanSection: vi.fn(),
    ...overrides,
  };
}

describe('ScopeSidebar accessibility & turns', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders sibling checkbox and native button without nested interactive role=button, and supports ArrowUp/ArrowDown/Home/End', async () => {
    const files = [makeFile('src/a.ts'), makeFile('src/b.ts'), makeFile('README.md')];
    const onSelectFile = vi.fn();
    const onToggleViewed = vi.fn();

    await act(async () => {
      root.render(<ScopeSidebar {...makeProps(files, { onSelectFile, onToggleViewed })} />);
    });

    // No role="button" elements with nested interactive controls exist.
    expect(container.querySelectorAll('[role="button"]')).toHaveLength(0);

    const checkboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(3);

    const fileButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[title]'));
    expect(fileButtons.map((b) => b.getAttribute('title'))).toEqual([
      'src/a.ts',
      'src/b.ts',
      'README.md',
    ]);

    // Checkbox and file button are siblings in the same non-interactive row container.
    expect(checkboxes[0].parentElement).toBe(fileButtons[0].parentElement);
    expect(checkboxes[0].contains(fileButtons[0])).toBe(false);
    expect(fileButtons[0].contains(checkboxes[0])).toBe(false);

    // Toggling checkbox does not select the file; clicking file button selects the file.
    await act(async () => {
      checkboxes[0].click();
    });
    expect(onToggleViewed).toHaveBeenCalledWith(files[0], true);
    expect(onSelectFile).not.toHaveBeenCalled();

    await act(async () => {
      fileButtons[1].click();
    });
    expect(onSelectFile).toHaveBeenCalledWith('repo:src/b.ts');

    // Keyboard navigation across visible file rows: ArrowDown, End, ArrowUp, Home.
    fileButtons[0].focus();
    await act(async () => {
      fileButtons[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(fileButtons[1]);

    await act(async () => {
      fileButtons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(fileButtons[2]);

    await act(async () => {
      fileButtons[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(fileButtons[1]);

    await act(async () => {
      fileButtons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(fileButtons[0]);
  });

  it('exposes aria-pressed on wave and worker filter buttons', async () => {
    const files = [makeFile('src/a.ts')];

    // Wave pivot
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(files, {
            pivot: 'wave',
            selectedScope: { kind: 'wave', waveId: 'wave-1' },
          })}
        />,
      );
    });
    const waveBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('wave-1'),
    )!;
    expect(waveBtn.getAttribute('aria-pressed')).toBe('true');

    // Worker pivot
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(files, {
            pivot: 'worker',
            selectedScope: { kind: 'all' },
          })}
        />,
      );
    });
    const workerBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('worker-1'),
    )!;
    expect(workerBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('renders turns newest-first with Review #N badge, img indicator, and aria-pressed selection', async () => {
    const files = [makeFile('src/a.ts')];
    const onSelectScope = vi.fn();
    const turns: TurnSummary[] = [
      makeTurn({ index: 1, prompt: 'Initial sprite pass', hasImages: true, changedFileCount: 1 }),
      makeTurn({
        index: 2,
        prompt: 'Apply review feedback',
        roundId: 'round-1',
        changedFileCount: 3,
      }),
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            {
              pivot: 'turns',
              selectedScope: { kind: 'turn', turnId: 'turn-2', mode: 'turn' },
              onSelectScope,
            },
            { turns },
          )}
        />,
      );
    });

    const turnButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
    );
    expect(turnButtons).toHaveLength(2);
    expect(turnButtons[0].textContent).toContain('#2');
    expect(turnButtons[0].textContent).toContain('Review #1');
    expect(turnButtons[0].getAttribute('aria-pressed')).toBe('true');

    expect(turnButtons[1].textContent).toContain('#1');
    expect(turnButtons[1].textContent).toContain('img');
    expect(turnButtons[1].getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      turnButtons[1].click();
    });
    expect(onSelectScope).toHaveBeenCalledWith({
      kind: 'turn',
      turnId: 'turn-1',
      mode: 'turn',
    });
  });

  it('supports This chat / All chats and Show no-edit turns toggles and renders empty state', async () => {
    const files = [makeFile('src/a.ts')];
    const onToggleScopeAllChats = vi.fn();
    const onToggleShowNoEditTurns = vi.fn();

    // Empty state
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(files, {
            pivot: 'turns',
            selectedScope: { kind: 'all' },
          })}
        />,
      );
    });
    expect(container.textContent).toContain('No turns recorded yet');

    const turns: TurnSummary[] = [
      makeTurn({ index: 1, conversationId: 'conv-1', prompt: 'Chat 1 edit', changedFileCount: 1 }),
      makeTurn({ index: 2, conversationId: 'conv-1', prompt: 'Chat 1 recon', changedFileCount: 0 }),
      makeTurn({
        index: 3,
        conversationId: 'conv-2',
        prompt: 'Other chat edit',
        changedFileCount: 2,
      }),
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            {
              pivot: 'turns',
              selectedScope: { kind: 'turn', turnId: 'turn-1', mode: 'turn' },
              turnsFilter: {
                activeConversationId: 'conv-1',
                scopeAllChats: false,
                onToggleScopeAllChats,
                showNoEditTurns: false,
                onToggleShowNoEditTurns,
              },
            },
            { turns },
          )}
        />,
      );
    });

    // Only conv-1 edit turn shown by default.
    expect(container.textContent).toContain('Chat 1 edit');
    expect(container.textContent).not.toContain('Chat 1 recon');
    expect(container.textContent).not.toContain('Other chat edit');

    const chatToggleBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Show all chats'),
    )!;
    const noEditBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Show 1 no-edit turn'),
    )!;

    await act(async () => {
      chatToggleBtn.click();
      noEditBtn.click();
    });
    expect(onToggleScopeAllChats).toHaveBeenCalledTimes(1);
    expect(onToggleShowNoEditTurns).toHaveBeenCalledTimes(1);
  });

  it('hides viewed checkboxes when canToggleViewed is false', async () => {
    const files = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    await act(async () => {
      root.render(<ScopeSidebar {...makeProps(files, { canToggleViewed: false })} />);
    });

    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  });

  it('displays scoped visibleFiles line totals in .summary instead of whole-branch totals', async () => {
    const scopedFiles = [makeFile('src/only.ts', { additions: 2, deletions: 1 })];
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            scopedFiles,
            { canToggleViewed: false },
            { totalAdditions: 999, totalDeletions: 555 },
          )}
        />,
      );
    });

    expect(container.textContent).toContain('1 file');
    expect(container.textContent).toContain('+2');
    expect(container.textContent).toContain('-1');
    expect(container.textContent).not.toContain('+999');
    expect(container.textContent).not.toContain('-555');
  });

  it('hides "This chat" toggle when active conversation has 0 turns and another chat has turns', async () => {
    const files = [makeFile('src/a.ts')];
    const turns: TurnSummary[] = [
      makeTurn({ index: 1, conversationId: 'conv-other', prompt: 'Other chat edit' }),
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            {
              pivot: 'turns',
              selectedScope: { kind: 'turn', turnId: 'turn-1', mode: 'turn' },
              turnsFilter: {
                activeConversationId: 'conv-empty',
                scopeAllChats: false,
                onToggleScopeAllChats: vi.fn(),
                showNoEditTurns: false,
                onToggleShowNoEditTurns: vi.fn(),
              },
            },
            { turns },
          )}
        />,
      );
    });

    const toggleBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Show this chat') || b.textContent?.includes('Show all chats'),
    );
    expect(toggleBtn).toBeUndefined();
  });

  it('renders cached +X -Y stats on turn cards when turnStatsById is provided', async () => {
    const files = [makeFile('src/a.ts')];
    const turns: TurnSummary[] = [
      makeTurn({ index: 1, turnId: 'turn-1', prompt: 'Cached turn', changedFileCount: 2 }),
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            {
              pivot: 'turns',
              selectedScope: { kind: 'turn', turnId: 'turn-1', mode: 'turn' },
              turnStatsById: {
                'turn-1': { fileCount: 2, totalAdditions: 14, totalDeletions: 5 },
              },
            } as Partial<ScopeSidebarProps>,
            { turns },
          )}
        />,
      );
    });

    expect(container.textContent).toContain('+14');
    expect(container.textContent).toContain('-5');
  });

  it('renders fallback label for empty, whitespace-only, null, or undefined turn prompts', async () => {
    const files = [makeFile('src/a.ts')];
    const turns: TurnSummary[] = [
      makeTurn({ index: 1, turnId: 'turn-1', prompt: '', changedFileCount: 1 }),
      makeTurn({ index: 2, turnId: 'turn-2', prompt: '   \n\t  ', changedFileCount: 2 }),
      {
        ...makeTurn({ index: 3, turnId: 'turn-3', changedFileCount: 1 }),
        prompt: null as unknown as string,
      },
      {
        ...makeTurn({ index: 4, turnId: 'turn-4', changedFileCount: 1 }),
        prompt: undefined as unknown as string,
      },
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            {
              pivot: 'turns',
              selectedScope: { kind: 'turn', turnId: 'turn-1', mode: 'turn' },
            },
            { turns },
          )}
        />,
      );
    });

    const matches = container.textContent?.match(/\(Automated \/ subagent turn\)/g) ?? [];
    expect(matches).toHaveLength(4);
  });

  it('computes per-file unresolved and proposed badges using canonical predicates (excluding dismissed and agent replies)', async () => {
    const files = [makeFile('src/a.ts'), makeFile('src/b.ts'), makeFile('src/c.ts')];
    const comments = [
      // src/a.ts: 1 active unresolved human, 1 proposed AI, 1 dismissed AI, 1 agent reply
      {
        id: 'c-1',
        filePath: 'src/a.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'a',
        anchor: { before: [], after: [] },
        body: 'Human open',
        createdAt: '2026-12-30T10:00:00Z',
        resolved: false,
        roundId: null,
        author: 'human' as const,
      },
      {
        id: 'c-2',
        filePath: 'src/a.ts',
        side: 'additions' as const,
        lineNumber: 2,
        quote: 'b',
        anchor: { before: [], after: [] },
        body: 'Proposed AI',
        createdAt: '2026-12-30T10:01:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'proposed' as const,
        source: 'software-review',
      },
      {
        id: 'c-3',
        filePath: 'src/a.ts',
        side: 'additions' as const,
        lineNumber: 3,
        quote: 'c',
        anchor: { before: [], after: [] },
        body: 'Dismissed AI',
        createdAt: '2026-12-30T10:02:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'dismissed' as const,
      },
      {
        id: 'c-4',
        filePath: 'src/a.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'a',
        anchor: { before: [], after: [] },
        body: 'Agent reply',
        createdAt: '2026-12-30T10:03:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        parentId: 'c-1',
      },
      // src/b.ts: proposed-only
      {
        id: 'c-5',
        filePath: 'src/b.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'x',
        anchor: { before: [], after: [] },
        body: 'Only proposed',
        createdAt: '2026-12-30T10:04:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'proposed' as const,
      },
      // src/c.ts: dismissed-only
      {
        id: 'c-6',
        filePath: 'src/c.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'y',
        anchor: { before: [], after: [] },
        body: 'Only dismissed',
        createdAt: '2026-12-30T10:05:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'dismissed' as const,
      },
    ];

    await act(async () => {
      root.render(<ScopeSidebar {...makeProps(files, { showDismissed: false }, { comments })} />);
    });

    const rowA = container.querySelector('button[title="src/a.ts"]')!;
    expect(rowA.textContent).toContain('1 proposed');
    // Unresolved badge should be "1" (NOT 3 or 4)
    expect(rowA.querySelector('[title="1 unresolved / 2 total comments"]')?.textContent).toBe('1');

    const rowB = container.querySelector('button[title="src/b.ts"]')!;
    expect(rowB.textContent).toContain('1 proposed');
    expect(rowB.querySelector('[title*="unresolved"]')).toBeNull();

    const rowC = container.querySelector('button[title="src/c.ts"]')!;
    expect(rowC.textContent).not.toContain('proposed');
    expect(rowC.querySelector('[title*="unresolved"]')).toBeNull();
  });

  it('renders Outside Diff (Context) section in all pivot, respects showDismissed and Agent resolved, and fires onSelectFile("context:<path>")', async () => {
    const files = [makeFile('src/a.ts')];
    const onSelectFile = vi.fn();
    const contextFiles = [
      { path: 'src/caller.ts', exists: true, isBinary: false, sizeBytes: 100 },
      { path: 'src/resolved.ts', exists: true, isBinary: false, sizeBytes: 100 },
      { path: 'src/dismissed.ts', exists: true, isBinary: false, sizeBytes: 100 },
      { path: 'src/missing.ts', exists: false, isBinary: false, sizeBytes: 0 },
    ];
    const comments = [
      {
        id: 'ctx-1',
        filePath: 'src/caller.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'call()',
        anchor: { before: [], after: [] },
        body: 'Caller proposed',
        createdAt: '2026-12-30T10:00:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'proposed' as const,
      },
      {
        id: 'ctx-2',
        filePath: 'src/resolved.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'res()',
        anchor: { before: [], after: [] },
        body: 'Resolved by agent',
        createdAt: '2026-12-30T10:01:00Z',
        resolved: true,
        resolvedBy: 'agent' as const,
        roundId: null,
      },
      {
        id: 'ctx-3',
        filePath: 'src/dismissed.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'dis()',
        anchor: { before: [], after: [] },
        body: 'Dismissed finding',
        createdAt: '2026-12-30T10:02:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'dismissed' as const,
      },
      {
        id: 'ctx-4',
        filePath: 'src/missing.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'gone()',
        anchor: { before: [], after: [] },
        body: 'Missing file comment',
        createdAt: '2026-12-30T10:03:00Z',
        resolved: false,
        roundId: null,
      },
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            { onSelectFile, contextFiles, showDismissed: false },
            { comments, contextFiles },
          )}
        />,
      );
    });

    expect(container.textContent).toContain('Outside Diff (Context)');
    expect(container.querySelector('button[title="src/caller.ts"]')).not.toBeNull();
    expect(container.querySelector('button[title="src/resolved.ts"]')).not.toBeNull();
    expect(container.querySelector('button[title="src/dismissed.ts"]')).toBeNull();
    expect(container.querySelector('button[title="src/missing.ts"]')).toBeNull();

    const callerBtn = container.querySelector<HTMLButtonElement>('button[title="src/caller.ts"]')!;
    await act(async () => {
      callerBtn.click();
    });
    expect(onSelectFile).toHaveBeenCalledWith('context:src/caller.ts');

    // When showDismissed is true, dismissed-only context file appears
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            { onSelectFile, contextFiles, showDismissed: true },
            { comments, contextFiles },
          )}
        />,
      );
    });
    expect(container.querySelector('button[title="src/dismissed.ts"]')).not.toBeNull();

    // Hidden outside pivot === 'all'
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            files,
            { pivot: 'wave', onSelectFile, contextFiles, showDismissed: true },
            { comments, contextFiles },
          )}
        />,
      );
    });
    expect(container.textContent).not.toContain('Outside Diff (Context)');
    expect(container.querySelector('button[title="src/caller.ts"]')).toBeNull();
  });

  it('navigates seamlessly via ArrowDown/ArrowUp/Home/End across diff files and Outside-Diff context files', async () => {
    const files = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    const contextFiles = [
      { path: 'src/caller-1.ts', exists: true, isBinary: false, sizeBytes: 10 },
      { path: 'src/caller-2.ts', exists: true, isBinary: false, sizeBytes: 10 },
    ];
    const comments = [
      {
        id: 'c-1',
        filePath: 'src/caller-1.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'a();',
        anchor: { before: [], after: [] },
        body: 'Caller 1 comment',
        createdAt: '2026-12-30T10:00:00Z',
        resolved: false,
        roundId: null,
      },
      {
        id: 'c-2',
        filePath: 'src/caller-2.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: 'b();',
        anchor: { before: [], after: [] },
        body: 'Caller 2 comment',
        createdAt: '2026-12-30T10:01:00Z',
        resolved: false,
        roundId: null,
      },
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(files, { contextFiles, showDismissed: false }, { comments, contextFiles })}
        />,
      );
    });

    const diffA = container.querySelector<HTMLButtonElement>('button[title="src/a.ts"]')!;
    const diffB = container.querySelector<HTMLButtonElement>('button[title="src/b.ts"]')!;
    const ctx1 = container.querySelector<HTMLButtonElement>('button[title="src/caller-1.ts"]')!;
    const ctx2 = container.querySelector<HTMLButtonElement>('button[title="src/caller-2.ts"]')!;

    // ArrowDown from last diff file enters first context file
    diffB.focus();
    await act(async () => {
      diffB.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(ctx1);

    // ArrowDown within context files moves to second context file
    await act(async () => {
      ctx1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(ctx2);

    // ArrowUp from first context file returns to last diff file
    ctx1.focus();
    await act(async () => {
      ctx1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(diffB);

    // Home from last context file jumps to first diff file
    ctx2.focus();
    await act(async () => {
      ctx2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(diffA);

    // End from first diff file jumps to last context file
    await act(async () => {
      diffA.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(ctx2);
  });
});

describe('ScopeSidebar Comments tab', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('switches between Files and Comments (N) tabs with roving keyboard nav', async () => {
    const file = makeFile('src/a.ts');
    const navComments = [
      {
        comment: {
          id: 'c-note',
          filePath: 'src/a.ts',
          side: 'additions' as const,
          lineNumber: 10,
          quote: 'const a = 1;',
          anchor: { before: [], after: [] },
          body: 'Minor note snippet',
          createdAt: '2026-12-30T10:00:00Z',
          resolved: false,
          roundId: null,
          severity: 'note' as const,
        },
        bucket: 'file-inline' as const,
        fileKey: 'src/a.ts',
        filePath: 'src/a.ts',
        resolvedLine: 10,
        side: 'additions' as const,
      },
      {
        comment: {
          id: 'c-crit',
          filePath: 'src/a.ts',
          side: 'additions' as const,
          lineNumber: 20,
          quote: 'throw err;',
          anchor: { before: [], after: [] },
          body: 'Critical finding snippet',
          createdAt: '2026-12-30T10:01:00Z',
          resolved: false,
          roundId: null,
          triageStatus: 'proposed' as const,
          severity: 'critical' as const,
        },
        bucket: 'file-inline' as const,
        fileKey: 'src/a.ts',
        filePath: 'src/a.ts',
        resolvedLine: 20,
        side: 'additions' as const,
      },
    ];
    const onSelectComment = vi.fn();

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps([file], {
            navComments,
            canComment: true,
            activeCommentId: 'c-note',
            onSelectComment,
          })}
        />,
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(['Files', 'Comments (2)']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');

    // Keyboard arrow right selects Comments tab
    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');

    const rows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-sidebar-comment-id]'),
    );
    expect(rows.map((r) => r.getAttribute('data-sidebar-comment-id'))).toEqual([
      'c-note',
      'c-crit',
    ]);
    expect(rows[0].getAttribute('aria-current')).toBe('true');
    expect(rows[1].textContent).toContain('critical');
    expect(rows[1].textContent).toContain('Proposed');
    expect(rows[1].textContent).toContain('Critical finding snippet');

    // Switch sort to Severity -> critical first
    const severityBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Severity',
    )!;
    await act(async () => {
      severityBtn.click();
    });
    const sortedRows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-sidebar-comment-id]'),
    );
    expect(sortedRows.map((r) => r.getAttribute('data-sidebar-comment-id'))).toEqual([
      'c-crit',
      'c-note',
    ]);

    await act(async () => {
      sortedRows[0].click();
    });
    expect(onSelectComment).toHaveBeenCalledWith('c-crit');
  });

  it('shows read-only empty state in Comments tab when canComment is false', async () => {
    const file = makeFile('src/a.ts');
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps([file], {
            navComments: [],
            canComment: false,
          })}
        />,
      );
    });

    const commentsTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((t) => t.textContent?.includes('Comments'))!;
    await act(async () => {
      commentsTab.click();
    });

    expect(container.textContent).toContain(
      'Comments are only available in the active branch view.',
    );
  });

  it('filters Files-tab comment badges and Outside Diff (Context) by active triage filters', async () => {
    const file = makeFile('src/a.ts');
    const contextFiles = [
      { path: 'src/ctx-filtered-out.ts', exists: true, isBinary: false, sizeBytes: 100 },
      { path: 'src/ctx-visible.ts', exists: true, isBinary: false, sizeBytes: 100 },
    ];
    const comments = [
      {
        id: 'c-file-sec',
        filePath: 'src/a.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'Security issue',
        createdAt: '2026-12-23T20:00:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'proposed' as const,
        source: 'security',
        severity: 'critical' as const,
      },
      {
        id: 'c-file-lint',
        filePath: 'src/a.ts',
        side: 'additions' as const,
        lineNumber: 2,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'Lint issue',
        createdAt: '2026-12-23T20:00:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'proposed' as const,
        source: 'lint',
        severity: 'warning' as const,
      },
      {
        id: 'c-ctx-lint',
        filePath: 'src/ctx-filtered-out.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'Context lint issue',
        createdAt: '2026-12-23T20:00:00Z',
        resolved: false,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'proposed' as const,
        source: 'lint',
        severity: 'warning' as const,
      },
      {
        id: 'c-ctx-sec',
        filePath: 'src/ctx-visible.ts',
        side: 'additions' as const,
        lineNumber: 1,
        quote: '',
        anchor: { before: [], after: [] },
        body: 'Context security resolved',
        createdAt: '2026-12-23T20:00:00Z',
        resolved: true,
        resolvedBy: 'agent' as const,
        roundId: null,
        author: 'agent' as const,
        triageStatus: 'approved' as const,
        source: 'security',
        severity: 'critical' as const,
      },
    ];

    // Filter by activeSource="security": ctx-filtered-out.ts disappears, src/a.ts shows 1 proposed
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            [file],
            {
              contextFiles,
              activeSource: 'security',
            },
            { comments, contextFiles },
          )}
        />,
      );
    });

    expect(container.textContent).not.toContain('ctx-filtered-out.ts');
    expect(container.textContent).toContain('ctx-visible.ts');
    const fileBtn = container.querySelector<HTMLButtonElement>('button[title="src/a.ts"]');
    expect(fileBtn).not.toBeNull();
    expect(fileBtn?.textContent).toContain('1 proposed');
    expect(fileBtn?.textContent).not.toContain('2 proposed');

    // Filter by agentResolvedOnly=true: only ctx-visible.ts has an agent-resolved comment
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(
            [file],
            {
              contextFiles,
              agentResolvedOnly: true,
            },
            { comments, contextFiles },
          )}
        />,
      );
    });

    expect(container.textContent).not.toContain('ctx-filtered-out.ts');
    expect(container.textContent).toContain('ctx-visible.ts');
    expect(fileBtn?.textContent).not.toContain('proposed');
  });

  it('wires sidebar tablist aria-controls/aria-labelledby, exposes sort group role, and navigates comment rows with ArrowDown/ArrowUp/Home/End', async () => {
    const file = makeFile('src/a.ts');
    const navComments = [
      {
        comment: {
          id: 'c-1',
          filePath: 'src/a.ts',
          lineNumber: 10,
          side: 'additions' as const,
          quote: '',
          anchor: { before: [], after: [] },
          body: 'First comment',
          createdAt: '2026-12-31T00:00:00Z',
          resolved: false,
          roundId: null,
          author: 'human' as const,
        },
        bucket: 'file-inline' as const,
        fileKey: 'src/a.ts',
        filePath: 'src/a.ts',
        resolvedLine: 10,
        side: 'additions' as const,
      },
      {
        comment: {
          id: 'c-2',
          filePath: 'src/a.ts',
          lineNumber: 20,
          side: 'additions' as const,
          quote: '',
          anchor: { before: [], after: [] },
          body: 'Second comment',
          createdAt: '2026-12-31T00:01:00Z',
          resolved: false,
          roundId: null,
          author: 'human' as const,
        },
        bucket: 'file-inline' as const,
        fileKey: 'src/a.ts',
        filePath: 'src/a.ts',
        resolvedLine: 20,
        side: 'additions' as const,
      },
      {
        comment: {
          id: 'c-3',
          filePath: '',
          lineNumber: 0,
          side: 'additions' as const,
          quote: '',
          anchor: { before: [], after: [] },
          body: 'General comment',
          createdAt: '2026-12-31T00:02:00Z',
          resolved: false,
          roundId: null,
          author: 'human' as const,
        },
        bucket: 'general' as const,
        fileKey: null,
        filePath: '',
        resolvedLine: null,
        side: 'additions' as const,
      },
    ];

    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps([file], {
            navComments,
            canComment: true,
          })}
        />,
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const panel = container.querySelector<HTMLElement>('[role="tabpanel"]');
    expect(tabs).toHaveLength(2);
    expect(panel).not.toBeNull();
    expect(panel?.id).toBeTruthy();
    expect(panel?.getAttribute('aria-labelledby')).toBe(tabs[0].id);
    for (const tab of tabs) {
      expect(tab.id).toBeTruthy();
      expect(tab.getAttribute('aria-controls')).toBe(panel?.id);
    }

    // Switch to Comments tab via ArrowRight and verify aria-labelledby updates.
    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(panel?.getAttribute('aria-labelledby')).toBe(tabs[1].id);

    // Sort controls expose role="group" with aria-label="Sort comments".
    const sortGroup = container.querySelector<HTMLElement>(
      '[role="group"][aria-label="Sort comments"]',
    );
    expect(sortGroup).not.toBeNull();
    expect(sortGroup?.querySelectorAll('button')).toHaveLength(2);

    // ArrowDown, ArrowUp, Home, End move focus across comment rows.
    const rows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[data-sidebar-comment-id]'),
    );
    expect(rows).toHaveLength(3);

    rows[0].focus();
    await act(async () => {
      rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(rows[1]);

    await act(async () => {
      rows[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(rows[2]);

    await act(async () => {
      rows[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(rows[1]);

    await act(async () => {
      rows[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(rows[0]);
  });
});
