import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CommitInfo,
  DiffFileSummary,
  ReviewRound,
  ReviewSnapshotDataResponse,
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

function makeRound(roundId: string): ReviewRound {
  return {
    roundId,
    index: 1,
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

function makeSnapshot(files: DiffFileSummary[]): ReviewSnapshotDataResponse {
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
    latestSeq: 0,
    deltaEntries: [],
    comments: [],
    viewed: {},
    rounds: [makeRound('round-1')],
    openRound: null,
    artifacts: { implementationPlan: true, designSpec: false, walkthrough: false },
  };
}

function makeProps(
  files: DiffFileSummary[],
  overrides: Partial<ScopeSidebarProps> = {},
): ScopeSidebarProps {
  const snapshot = makeSnapshot(files);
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

describe('ScopeSidebar accessibility', () => {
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

  it('exposes aria-pressed on wave, worker, provenance, and round filter buttons', async () => {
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

    // Provenance pivot
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(files, {
            pivot: 'provenance',
            selectedScope: { kind: 'provenance', bucket: 'plan' },
          })}
        />,
      );
    });
    const provBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Plan'),
    )!;
    expect(provBtn.getAttribute('aria-pressed')).toBe('true');

    // Round pivot
    await act(async () => {
      root.render(
        <ScopeSidebar
          {...makeProps(files, {
            pivot: 'round',
            selectedScope: { kind: 'round', roundId: 'round-1', point: 'post' },
          })}
        />,
      );
    });
    const roundBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('round-1'),
    )!;
    const postBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'post',
    )!;
    const preBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'pre',
    )!;
    expect(roundBtn.getAttribute('aria-pressed')).toBe('true');
    expect(postBtn.getAttribute('aria-pressed')).toBe('true');
    expect(preBtn.getAttribute('aria-pressed')).toBe('false');
  });
});
