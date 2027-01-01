import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SwarmSnapshot } from '../api/types';
import { PlanDrawer } from './PlanDrawer';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('PlanDrawer', () => {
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

  it('sanitizes script tags and inline event handlers while preserving headings, checklists, and deterministic heading IDs', async () => {
    const maliciousMarkdown = [
      '# Implementation Plan',
      '',
      '<script>alert(1)</script>',
      '',
      '<img src="x" onerror="alert(1)" alt="bad">',
      '',
      '## Task 1: Setup Environment',
      '',
      '- [x] Completed step',
      '- [ ] Pending step',
      '',
      '## Notes',
      '## Notes',
      '',
      '[Safe Link](https://example.com) and [Evil](javascript:alert(1))',
    ].join('\n');

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: true, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content={maliciousMarkdown}
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    // No executable scripts or inline event handlers survive sanitization.
    expect(container.querySelectorAll('script')).toHaveLength(0);
    const imgs = container.querySelectorAll('img');
    for (const img of imgs) {
      expect(img.hasAttribute('onerror')).toBe(false);
    }
    const evilLinks = Array.from(container.querySelectorAll('a')).filter((a) =>
      (a.getAttribute('href') ?? '').toLowerCase().startsWith('javascript:'),
    );
    expect(evilLinks).toHaveLength(0);

    // Headings keep deterministic, deduplicated IDs.
    const h1 = container.querySelector('h1');
    expect(h1?.textContent).toBe('Implementation Plan');
    expect(h1?.id).toBe('implementation-plan');

    const markdownRoot = h1?.parentElement;
    expect(markdownRoot).not.toBeNull();
    const h2s = Array.from(markdownRoot!.querySelectorAll('h2'));
    expect(h2s.map((el) => el.id)).toEqual(['task-1-setup-environment', 'notes', 'notes-1']);

    // Checklists are preserved.
    const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1].checked).toBe(false);

    // Artifact tabs show only available artifacts.
    const tabs = Array.from(container.querySelectorAll('[role="tab"]')).map((t) =>
      t.textContent?.trim(),
    );
    expect(tabs).toEqual(['implementation_plan.md', 'design_spec.md']);
  });

  it('resolves targetAnchor via Task <N> extraction from swarm.tasks and scrolls matched heading into view', async () => {
    const markdown = [
      '# Plan',
      '',
      '## Task 1: Auth Foundation',
      'Details for task 1.',
      '',
      '## Task 10: Browser UI Chrome',
      'Details for task 10.',
      '',
      '## Verification',
      'Run checks.',
    ].join('\n');

    const swarm: SwarmSnapshot = {
      active: true,
      title: 'Review Board',
      goal: null,
      tasks: {
        'ui-chrome': 'Task 10: Browser UI Chrome — TopBar, ScopeSidebar, PlanDrawer',
      },
      threads: [],
      members: {},
      briefs: {},
    };

    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollSpy,
    });

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content={markdown}
          loading={false}
          targetAnchor="ui-chrome"
          swarm={swarm}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    const targetHeading = container.querySelector('#task-10-browser-ui-chrome');
    expect(targetHeading).not.toBeNull();
    expect(targetHeading?.getAttribute('data-anchor-match')).toBe('true');
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(targetHeading);
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
  });

  it('uses behavior: "auto" when prefers-reduced-motion: reduce matches and "smooth" otherwise', async () => {
    const markdown = ['# Plan', '', '## Task 2: Accessibility'].join('\n');
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollSpy,
    });

    const originalMatchMedia = window.matchMedia;
    let reducedMotion = true;
    const matchMediaMock = vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: matchMediaMock,
    });

    try {
      await act(async () => {
        root.render(
          <PlanDrawer
            open
            onClose={vi.fn()}
            artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
            activeArtifact="implementation_plan.md"
            content={markdown}
            loading={false}
            targetAnchor="task-2-accessibility"
            swarm={null}
            onSelectArtifact={vi.fn()}
          />,
        );
      });

      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'auto', block: 'start' });

      reducedMotion = false;
      await act(async () => {
        root.render(
          <PlanDrawer
            open
            onClose={vi.fn()}
            artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
            activeArtifact="implementation_plan.md"
            content={`${markdown}\n\n## Task 3: Motion`}
            loading={false}
            targetAnchor="task-3-motion"
            swarm={null}
            onSelectArtifact={vi.fn()}
          />,
        );
      });

      expect(scrollSpy).toHaveBeenCalledTimes(2);
      expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'start' });
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('resolves targetAnchor via Task <N> from swarm.briefs and substring fallback when exact slug is absent', async () => {
    const markdown = [
      '# Plan',
      '',
      '## Task 4: State Store',
      '',
      '## Custom Verification Section',
    ].join('\n');

    const swarm: SwarmSnapshot = {
      active: true,
      title: 'Review Board',
      goal: null,
      tasks: {},
      threads: [],
      members: {},
      briefs: {
        'state-worker': {
          seq: 5,
          time: '2026-12-23T19:00:00Z',
          text: 'You own Task 4: State Store in this repo.',
        },
      },
    };

    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollSpy,
    });

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content={markdown}
          loading={false}
          targetAnchor="state-worker"
          swarm={swarm}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    const task4 = container.querySelector('#task-4-state-store');
    expect(task4?.getAttribute('data-anchor-match')).toBe('true');

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content={markdown}
          loading={false}
          targetAnchor="verification"
          swarm={swarm}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    const verification = container.querySelector('#custom-verification-section');
    expect(verification?.getAttribute('data-anchor-match')).toBe('true');
    expect(task4?.getAttribute('data-anchor-match')).toBeNull();
  });

  it('calls onSelectArtifact when switching tabs and renders nothing when closed', async () => {
    const onSelectArtifact = vi.fn();

    await act(async () => {
      root.render(
        <PlanDrawer
          open={false}
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: true, walkthrough: true }}
          activeArtifact="implementation_plan.md"
          content="# Hidden"
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={onSelectArtifact}
        />,
      );
    });
    expect(container.innerHTML).toBe('');

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: true, walkthrough: true }}
          activeArtifact="implementation_plan.md"
          content="# Visible"
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={onSelectArtifact}
        />,
      );
    });

    const specTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (btn) => btn.textContent?.trim() === 'design_spec.md',
    );
    expect(specTab).toBeDefined();
    await act(async () => {
      specTab!.click();
    });
    expect(onSelectArtifact).toHaveBeenCalledWith('design_spec.md');
  });

  it('adds target="_blank" and rel="noopener noreferrer" to external https?:// links while stripping javascript:/data: links', async () => {
    const markdown = [
      '[External HTTPS](https://example.com/docs)',
      '[External HTTP](http://example.org/page)',
      '[Anchor](#section)',
      '[JS Evil](javascript:alert(1))',
      '[Data Evil](data:text/html,<script>alert(1)</script>)',
    ].join('\n\n');

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content={markdown}
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    const links = Array.from(container.querySelectorAll('a'));
    const byText = new Map(links.map((a) => [a.textContent, a]));

    const httpsLink = byText.get('External HTTPS');
    expect(httpsLink?.getAttribute('href')).toBe('https://example.com/docs');
    expect(httpsLink?.getAttribute('target')).toBe('_blank');
    expect(httpsLink?.getAttribute('rel')).toBe('noopener noreferrer');

    const httpLink = byText.get('External HTTP');
    expect(httpLink?.getAttribute('href')).toBe('http://example.org/page');
    expect(httpLink?.getAttribute('target')).toBe('_blank');
    expect(httpLink?.getAttribute('rel')).toBe('noopener noreferrer');

    const anchorLink = byText.get('Anchor');
    expect(anchorLink?.getAttribute('href')).toBe('#section');
    expect(anchorLink?.getAttribute('target')).toBeNull();

    const unsafeLinks = links.filter((a) => {
      const href = (a.getAttribute('href') ?? '').toLowerCase();
      return href.startsWith('javascript:') || href.startsWith('data:');
    });
    expect(unsafeLinks).toHaveLength(0);
  });

  it('displays error callout and retry button instead of empty message when error prop is set', async () => {
    const onRetry = vi.fn();

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content=""
          loading={false}
          error="Failed to load plan"
          onRetry={onRetry}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('Failed to load plan');
    expect(container.textContent).not.toContain('implementation_plan.md is empty.');

    const retryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim().toLowerCase() === 'retry',
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('dismisses on Escape key and backdrop click without dismissing on drawer content clicks', async () => {
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={onClose}
          artifacts={{ implementationPlan: true, designSpec: false, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content="# Plan"
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    const drawer = container.querySelector<HTMLElement>('[role="dialog"]')!;
    const backdrop = drawer.parentElement!;

    await act(async () => {
      drawer.click();
    });
    expect(onClose).toHaveBeenCalledTimes(0);

    await act(async () => {
      backdrop.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('traps focus inside drawer, restores focus on close, supports roving tablist navigation, and exposes role=status while loading', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Plan';
    document.body.appendChild(trigger);
    trigger.focus();

    const onSelectArtifact = vi.fn();
    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: true, walkthrough: true }}
          activeArtifact="implementation_plan.md"
          content=""
          loading
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={onSelectArtifact}
        />,
      );
    });

    // Loading text exposes role="status".
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain('Loading implementation_plan.md');

    // Initial focus moves to the close button inside the drawer.
    const closeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close plan drawer"]',
    )!;
    expect(document.activeElement).toBe(closeBtn);

    // Tablist uses roving tabIndex and handles ArrowRight, End, ArrowLeft, Home.
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);

    // Shift+Tab from closeBtn wraps to last focusable control (active tab).
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[0]);

    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(onSelectArtifact).toHaveBeenLastCalledWith('design_spec.md');

    await act(async () => {
      tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[2]);
    expect(onSelectArtifact).toHaveBeenLastCalledWith('walkthrough.md');

    await act(async () => {
      tabs[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[0]);
    expect(onSelectArtifact).toHaveBeenLastCalledWith('implementation_plan.md');

    // Closing drawer restores focus to trigger button.
    await act(async () => {
      root.render(
        <PlanDrawer
          open={false}
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: true, walkthrough: true }}
          activeArtifact="implementation_plan.md"
          content=""
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={onSelectArtifact}
        />,
      );
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('links artifact tabs to the drawer body tabpanel via id, aria-controls, and aria-labelledby', async () => {
    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: true, walkthrough: false }}
          activeArtifact="implementation_plan.md"
          content="# Plan"
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={vi.fn()}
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

    await act(async () => {
      root.render(
        <PlanDrawer
          open
          onClose={vi.fn()}
          artifacts={{ implementationPlan: true, designSpec: true, walkthrough: false }}
          activeArtifact="design_spec.md"
          content="# Spec"
          loading={false}
          targetAnchor={null}
          swarm={null}
          onSelectArtifact={vi.fn()}
        />,
      );
    });

    expect(panel?.getAttribute('aria-labelledby')).toBe(tabs[1].id);
  });
});
