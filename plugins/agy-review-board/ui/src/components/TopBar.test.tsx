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
    status: overrides.status ?? 'open',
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
    availablePivots: ['all', 'turns'],
    onChangePivot: vi.fn(),
    viewStyle: 'split',
    onChangeViewStyle: vi.fn(),
    theme: 'light',
    onToggleTheme: vi.fn(),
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

describe('TopBar smart pivots & accessibility', () => {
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

  it('renders only All and Turns tabs in direct-chat mode with roving tabIndex and keyboard nav', async () => {
    const onChangePivot = vi.fn();
    await act(async () => {
      root.render(
        <TopBar
          {...makeProps({
            pivot: 'all',
            availablePivots: ['all', 'turns'],
            onChangePivot,
          })}
        />,
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(['All', 'Turns']);
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1]);

    // Provenance and Round tabs never render.
    expect(tabs.some((t) => t.textContent?.includes('Provenance'))).toBe(false);
    expect(tabs.some((t) => t.textContent?.includes('Round'))).toBe(false);

    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(onChangePivot).toHaveBeenLastCalledWith('turns');

    await act(async () => {
      tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[0]);
    expect(onChangePivot).toHaveBeenLastCalledWith('all');

    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(onChangePivot).toHaveBeenLastCalledWith('turns');
  });

  it('renders all 4 tabs in Swarm mode without Provenance or Round', async () => {
    const onChangePivot = vi.fn();
    await act(async () => {
      root.render(
        <TopBar
          {...makeProps({
            pivot: 'all',
            availablePivots: ['all', 'turns', 'wave', 'worker'],
            onChangePivot,
          })}
        />,
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(['All', 'Turns', 'Wave', 'Worker']);
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1, -1]);

    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(onChangePivot).toHaveBeenLastCalledWith('turns');

    await act(async () => {
      tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[3]);
    expect(onChangePivot).toHaveBeenLastCalledWith('worker');

    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[3]);
    expect(onChangePivot).toHaveBeenLastCalledWith('worker');
  });

  it('shows Close Round button only when openRound is set and exposes aria-expanded on Plan', async () => {
    await act(async () => {
      root.render(<TopBar {...makeProps({ openRound: null, planOpen: false })} />);
    });

    const buttonLabels = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).map((b) =>
        b.textContent?.trim(),
      );
    expect(buttonLabels()).not.toContain('Close Round');
    expect(buttonLabels()).not.toContain('Reclassify Round');

    const planBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Plan',
    )!;
    expect(planBtn.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      root.render(
        <TopBar {...makeProps({ openRound: makeRound({ status: 'open' }), planOpen: true })} />,
      );
    });
    expect(buttonLabels()).toContain('Close Round');
    expect(planBtn.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      root.render(
        <TopBar {...makeProps({ openRound: makeRound({ status: 'awaiting_reply' }) })} />,
      );
    });
    expect(buttonLabels()).toContain('Close Round (Awaiting Reply)');
  });

  it('renders optional settingsSlot directly adjacent to the theme toggle button', async () => {
    await act(async () => {
      root.render(
        <TopBar
          {...makeProps({
            settingsSlot: (
              <button type="button" data-testid="settings-slot">
                Settings
              </button>
            ),
          })}
        />,
      );
    });

    const themeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Switch to dark theme"]',
    )!;
    const settingsBtn = container.querySelector<HTMLButtonElement>('[data-testid="settings-slot"]');
    expect(settingsBtn).not.toBeNull();
    expect(themeBtn.nextElementSibling).toBe(settingsBtn);
  });

  it('exposes unique tab ids and shared aria-controls linking to the workspace panel', async () => {
    await act(async () => {
      root.render(
        <TopBar
          {...makeProps({
            pivot: 'all',
            availablePivots: ['all', 'turns', 'wave', 'worker'],
            pivotTabIdPrefix: 'review-pivot',
            pivotPanelId: 'review-pivot-panel',
          })}
        />,
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.id)).toEqual([
      'review-pivot-tab-all',
      'review-pivot-tab-turns',
      'review-pivot-tab-wave',
      'review-pivot-tab-worker',
    ]);
    for (const tab of tabs) {
      expect(tab.getAttribute('aria-controls')).toBe('review-pivot-panel');
    }
  });
});
