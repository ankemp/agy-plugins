import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewRound } from '../api/types';
import { TopBar, type TopBarProps } from './TopBar';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeRound(overrides: Partial<ReviewRound> = {}): ReviewRound {
  return {
    roundId: overrides.roundId ?? 'round-1',
    index: overrides.index ?? 1,
    createdAt: overrides.createdAt ?? '2026-12-23T20:00:00Z',
    mode: overrides.mode ?? 'quick-fix',
    preReviewSha: overrides.preReviewSha ?? 'aaaaaaa111111111111111111111111111111111',
    postReviewSha: overrides.postReviewSha ?? 'bbbbbbb222222222222222222222222222222222',
    reportedShas: overrides.reportedShas ?? [],
    status: overrides.status ?? 'completed',
    exportMdPath: overrides.exportMdPath ?? '/tmp/r1.md',
    exportJsonPath: overrides.exportJsonPath ?? '/tmp/r1.json',
  };
}

function makeProps(overrides: Partial<TopBarProps> = {}): TopBarProps {
  return {
    repos: [
      {
        name: 'repo',
        repoRoot: '/repo',
        branch: 'feat/a11y',
        headSha: 'aaaaaaa111111111111111111111111111111111',
      },
    ],
    activeRepoRoot: '/repo',
    onSelectRepo: vi.fn(),
    branch: 'feat/a11y',
    baseRefInfo: null,
    onChangeBaseRef: vi.fn(),
    pivot: 'all',
    onChangePivot: vi.fn(),
    viewStyle: 'split',
    onChangeViewStyle: vi.fn(),
    theme: 'light',
    onToggleTheme: vi.fn(),
    rounds: [],
    compareRoundId: null,
    compareRoundPoint: 'post',
    onSelectCompareRound: vi.fn(),
    onChangeCompareRoundPoint: vi.fn(),
    openRound: null,
    unresolvedCount: 0,
    planOpen: false,
    onOpenPlan: vi.fn(),
    onOpenCloseRound: vi.fn(),
    onOpenSendReview: vi.fn(),
    liveStatus: 'live',
    ...overrides,
  };
}

describe('TopBar accessibility', () => {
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

  it('applies roving tabIndex and arrow/Home/End navigation to pivot tablist', async () => {
    const onChangePivot = vi.fn();
    await act(async () => {
      root.render(<TopBar {...makeProps({ pivot: 'all', onChangePivot })} />);
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1, -1, -1]);

    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(onChangePivot).toHaveBeenLastCalledWith('wave');

    await act(async () => {
      tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[4]);
    expect(onChangePivot).toHaveBeenLastCalledWith('round');

    await act(async () => {
      tabs[4].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[0]);
    expect(onChangePivot).toHaveBeenLastCalledWith('all');

    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[4]);
    expect(onChangePivot).toHaveBeenLastCalledWith('round');
  });

  it('exposes aria-pressed on round comparison buttons and aria-expanded on Plan button', async () => {
    const round = makeRound();
    await act(async () => {
      root.render(
        <TopBar
          {...makeProps({
            pivot: 'round',
            rounds: [round],
            compareRoundId: round.roundId,
            compareRoundPoint: 'post',
            planOpen: false,
          })}
        />,
      );
    });

    const postBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'post',
    )!;
    const preBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'pre',
    )!;
    const planBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Plan',
    )!;

    expect(postBtn.getAttribute('aria-pressed')).toBe('true');
    expect(preBtn.getAttribute('aria-pressed')).toBe('false');
    expect(planBtn.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      root.render(
        <TopBar
          {...makeProps({
            pivot: 'round',
            rounds: [round],
            compareRoundId: round.roundId,
            compareRoundPoint: 'pre',
            planOpen: true,
          })}
        />,
      );
    });

    expect(postBtn.getAttribute('aria-pressed')).toBe('false');
    expect(preBtn.getAttribute('aria-pressed')).toBe('true');
    expect(planBtn.getAttribute('aria-expanded')).toBe('true');
  });
});
