import { afterEach, describe, expect, it } from 'vitest';
import { initWorkbench, renderWorkbenchMarkup } from './index';

function mountWorkbench() {
  const host = document.createElement('div');
  host.innerHTML = renderWorkbenchMarkup();
  document.body.appendChild(host);
  const cleanup = initWorkbench(host);
  return { host, cleanup };
}

describe('interactive hero workbench', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('supports keyboard navigation across all 3 ARIA tabs', () => {
    const { host, cleanup } = mountWorkbench();

    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const panels = Array.from(host.querySelectorAll<HTMLElement>('[role="tabpanel"]'));

    expect(tabs).toHaveLength(3);
    expect(panels).toHaveLength(3);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]?.getAttribute('tabindex')).toBe('0');
    expect(panels[0]?.hidden).toBe(false);
    expect(panels[1]?.hidden).toBe(true);
    expect(panels[2]?.hidden).toBe(true);

    tabs[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.getAttribute('tabindex')).toBe('0');
    expect(tabs[0]?.getAttribute('tabindex')).toBe('-1');
    expect(panels[1]?.hidden).toBe(false);
    expect(panels[0]?.hidden).toBe(true);

    tabs[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true');
    expect(panels[2]?.hidden).toBe(false);

    tabs[2]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(panels[0]?.hidden).toBe(false);

    tabs[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true');
    expect(panels[2]?.hidden).toBe(false);

    tabs[2]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(panels[0]?.hidden).toBe(false);

    cleanup();
  });

  it('Review Board demo updates pivots, split/unified layout, reveal slider, and handoff mode', () => {
    const { host, cleanup } = mountWorkbench();

    const summary = host.querySelector<HTMLElement>('[data-rb-scope-summary]');
    const fileList = host.querySelector<HTMLElement>('[data-rb-file-list]');
    const initialSummary = summary?.textContent ?? '';
    const initialFiles = fileList?.textContent ?? '';

    const pivots = ['wave', 'worker', 'provenance', 'round', 'all'] as const;
    const seenSummaries = new Set<string>([initialSummary]);
    for (const pivot of pivots) {
      const btn = host.querySelector<HTMLButtonElement>(`[data-rb-pivot="${pivot}"]`);
      expect(btn).not.toBeNull();
      btn?.click();
      expect(btn?.getAttribute('aria-pressed')).toBe('true');
      seenSummaries.add(summary?.textContent ?? '');
      if (pivot === 'wave') {
        expect(summary?.textContent).toContain('(+64 / -13)');
      }
    }
    expect(seenSummaries.size).toBeGreaterThanOrEqual(5);
    expect(fileList?.textContent).toBe(initialFiles);

    const diffPane = host.querySelector<HTMLElement>('[data-rb-diff-pane]');
    expect(diffPane?.dataset.layout).toBe('split');
    host.querySelector<HTMLButtonElement>('[data-rb-layout="unified"]')?.click();
    expect(diffPane?.dataset.layout).toBe('unified');
    host.querySelector<HTMLButtonElement>('[data-rb-layout="split"]')?.click();
    expect(diffPane?.dataset.layout).toBe('split');

    const reveal = host.querySelector<HTMLElement>('[data-rb-reveal]');
    const slider = host.querySelector<HTMLInputElement>('[data-rb-reveal-input]');
    expect(reveal).not.toBeNull();
    expect(slider).not.toBeNull();
    if (slider) {
      slider.value = '78';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }
    expect(reveal?.style.getPropertyValue('--reveal')).toBe('78%');
    expect(slider?.getAttribute('aria-valuenow')).toBe('78');

    const handoffPreview = host.querySelector<HTMLElement>('[data-rb-handoff-preview]');
    const quickText = handoffPreview?.textContent ?? '';
    host.querySelector<HTMLButtonElement>('[data-rb-handoff="plan-followup"]')?.click();
    const planText = handoffPreview?.textContent ?? '';
    expect(planText).not.toBe(quickText);
    expect(planText.toLowerCase()).toContain('plan');

    cleanup();
  });

  it('Todo demo toggles Live Preview/Source, updates task counters, switches shelf scope, and attaches @path', () => {
    const { host, cleanup } = mountWorkbench();

    host.querySelector<HTMLButtonElement>('[data-wb-tab="todo"]')?.click();

    const previewPane = host.querySelector<HTMLElement>('[data-td-view="preview"]');
    const sourcePane = host.querySelector<HTMLElement>('[data-td-view="source"]');
    expect(previewPane?.hidden).toBe(false);
    expect(sourcePane?.hidden).toBe(true);

    host.querySelector<HTMLButtonElement>('[data-td-mode="source"]')?.click();
    expect(previewPane?.hidden).toBe(true);
    expect(sourcePane?.hidden).toBe(false);
    expect(sourcePane?.textContent).toContain('- [ ]');

    host.querySelector<HTMLButtonElement>('[data-td-mode="preview"]')?.click();
    expect(previewPane?.hidden).toBe(false);

    const counter = host.querySelector<HTMLElement>('[data-td-counter]');
    const beforeCounter = counter?.textContent ?? '';
    expect(beforeCounter).toMatch(/\d+ open · \d+ done/);

    const firstTask = host.querySelector<HTMLInputElement>('[data-td-task]');
    expect(firstTask).not.toBeNull();
    firstTask?.click();
    const afterCounter = counter?.textContent ?? '';
    expect(afterCounter).not.toBe(beforeCounter);
    expect(afterCounter).toMatch(/\d+ open · \d+ done/);

    const listView = host.querySelector<HTMLElement>('[data-td-list]');
    const kanbanView = host.querySelector<HTMLElement>('[data-td-kanban]');
    expect(listView?.hidden).toBe(false);
    expect(kanbanView?.hidden).toBe(true);

    host.querySelector<HTMLButtonElement>('[data-td-layout="kanban"]')?.click();
    expect(listView?.hidden).toBe(true);
    expect(kanbanView?.hidden).toBe(false);

    const beforeKanbanCounter = counter?.textContent ?? '';
    const moveTodoCard = kanbanView?.querySelector<HTMLButtonElement>('[data-td-advance="1"]');
    expect(moveTodoCard).not.toBeNull();
    moveTodoCard?.click(); // todo -> in-progress
    kanbanView?.querySelector<HTMLButtonElement>('[data-td-advance="1"]')?.click(); // in-progress -> done
    expect(counter?.textContent).not.toBe(beforeKanbanCounter);
    expect(sourcePane?.textContent).toContain('### Done');

    const fileList = host.querySelector<HTMLElement>('[data-td-file-list]');
    const projectFiles = fileList?.textContent ?? '';
    host.querySelector<HTMLButtonElement>('[data-td-scope="global"]')?.click();
    const globalFiles = fileList?.textContent ?? '';
    expect(globalFiles).not.toBe(projectFiles);

    const attachBtn = host.querySelector<HTMLButtonElement>('[data-td-attach]');
    const expectedPath = attachBtn?.getAttribute('data-td-attach') ?? '';
    expect(expectedPath.startsWith('@')).toBe(true);
    attachBtn?.click();

    const feedback = host.querySelector<HTMLElement>('[data-td-attach-feedback]');
    expect(feedback?.textContent).toContain(expectedPath);

    cleanup();
  });

  it('Project Manager demo filters worktrees, opens dirty-worktree safety guard, and updates purge math', () => {
    const { host, cleanup } = mountWorkbench();

    host.querySelector<HTMLButtonElement>('[data-wb-tab="project-manager"]')?.click();

    const allRows = host.querySelectorAll('[data-pm-worktree]');
    expect(allRows.length).toBe(4);

    host.querySelector<HTMLButtonElement>('[data-pm-filter="cleanup"]')?.click();
    const filteredRows = Array.from(host.querySelectorAll<HTMLElement>('[data-pm-worktree]'));
    expect(filteredRows.length).toBe(3);
    expect(filteredRows.every((row) => row.dataset.state !== 'clean')).toBe(true);

    const dirtyDeleteBtn = host.querySelector<HTMLButtonElement>(
      '[data-pm-worktree][data-state="dirty"] [data-pm-delete]',
    );
    expect(dirtyDeleteBtn).not.toBeNull();
    dirtyDeleteBtn?.click();

    const guard = host.querySelector<HTMLElement>('[data-pm-guard]');
    expect(guard?.hidden).toBe(false);
    expect(document.activeElement).toBe(host.querySelector('[data-pm-guard-cancel]'));
    expect(guard?.textContent?.toLowerCase()).toContain('app');
    expect(guard?.textContent?.toLowerCase()).toContain('read-only');

    const confirmBtn = host.querySelector<HTMLButtonElement>('[data-pm-guard-confirm]');
    expect(confirmBtn?.textContent).toBe('Confirm sample delete');
    confirmBtn?.click();

    const statusNote = host.querySelector<HTMLElement>('[data-pm-status-note]');
    expect(statusNote?.hidden).toBe(false);
    expect(statusNote?.textContent).toContain('Preview only:');

    const cruftToggle = host.querySelector<HTMLButtonElement>('[data-pm-cruft-toggle]');
    const cruftPanel = host.querySelector<HTMLElement>('[data-pm-cruft-panel]');
    expect(cruftToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(cruftPanel?.hidden).toBe(true);
    cruftToggle?.click();
    expect(cruftToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(cruftPanel?.hidden).toBe(false);
    expect(cruftPanel?.textContent).toContain('app_get_cruft_details');

    const countEl = host.querySelector<HTMLElement>('[data-pm-purge-count]');
    const sizeEl = host.querySelector<HTMLElement>('[data-pm-purge-size]');
    const seenMetrics = new Set<string>();
    for (const age of ['7d', '30d', '90d', '6m'] as const) {
      host.querySelector<HTMLButtonElement>(`[data-pm-age="${age}"]`)?.click();
      seenMetrics.add(`${countEl?.textContent ?? ''}|${sizeEl?.textContent ?? ''}`);
    }
    expect(seenMetrics.size).toBe(4);

    cleanup();
  });
});
