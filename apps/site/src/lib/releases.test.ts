import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_VISIBLE_RELEASES,
  formatReleaseDate,
  formatReleasesCount,
  initReleasesController,
} from './releases';

const ENTRIES = [
  { id: 'release-agy-review-board-v0-6-0', plugin: 'agy-review-board' },
  { id: 'release-agy-review-board-v0-5-0', plugin: 'agy-review-board' },
  { id: 'release-agy-review-board-v0-4-0', plugin: 'agy-review-board' },
  { id: 'release-agy-review-board-v0-3-0', plugin: 'agy-review-board' },
  { id: 'release-agy-review-board-v0-2-0', plugin: 'agy-review-board' },
  { id: 'release-agy-todo-v1-2-0', plugin: 'agy-todo' },
  { id: 'release-agy-todo-v1-1-0', plugin: 'agy-todo' },
  { id: 'release-agy-todo-v1-0-0', plugin: 'agy-todo' },
];

function buildReleasesDom(entries = ENTRIES): HTMLElement {
  const container = document.createElement('section');
  container.innerHTML = `
    <div role="group" aria-label="Filter releases by plugin">
      <button type="button" data-release-filter="all" aria-pressed="true">All</button>
      <button type="button" data-release-filter="agy-review-board" aria-pressed="false">Review Board</button>
      <button type="button" data-release-filter="agy-todo" aria-pressed="false">Todo</button>
      <button type="button" data-release-filter="agy-project-manager" aria-pressed="false">PM</button>
    </div>
    <p data-releases-count></p>
    <a id="jump-to-old" href="#release-agy-todo-v1-0-0">Jump to Todo 1.0</a>
    <a id="jump-to-rb" href="#release-agy-review-board-v0-6-0">Jump to Review Board 0.6</a>
    <div data-releases-list>
      ${entries
        .map(
          (entry) =>
            `<article id="${entry.id}" data-release-entry="${entry.plugin}">${entry.id}</article>`,
        )
        .join('')}
    </div>
    <button type="button" data-releases-toggle aria-expanded="false">Show all releases</button>
  `;
  document.body.innerHTML = '';
  document.body.appendChild(container);
  return container;
}

function getVisibleIds(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-release-entry]'))
    .filter((el) => !el.hidden)
    .map((el) => el.id);
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  document.body.innerHTML = '';
});

describe('INITIAL_VISIBLE_RELEASES', () => {
  it('defaults to 6', () => {
    expect(INITIAL_VISIBLE_RELEASES).toBe(6);
  });
});

describe('formatReleaseDate', () => {
  it('formats valid ISO dates deterministically in UTC', () => {
    expect(formatReleaseDate('2026-12-30')).toBe('Dec 30, 2026');
    expect(formatReleaseDate('2026-01-05')).toBe('Jan 5, 2026');
  });

  it('falls back to the original value for malformed or impossible dates', () => {
    expect(formatReleaseDate('')).toBe('');
    expect(formatReleaseDate('not-a-date')).toBe('not-a-date');
    expect(formatReleaseDate('2026-13-01')).toBe('2026-13-01');
    expect(formatReleaseDate('2026-02-30')).toBe('2026-02-30');
  });
});

describe('formatReleasesCount', () => {
  it('formats capped, singular, and plural release counts', () => {
    expect(formatReleasesCount(6, 8)).toBe('Showing 6 of 8 releases');
    expect(formatReleasesCount(1, 1)).toBe('1 release');
    expect(formatReleasesCount(8, 8)).toBe('8 releases');
    expect(formatReleasesCount(0, 0)).toBe('0 releases');
  });
});

describe('initReleasesController', () => {
  it('caps initial visibility at 6 releases and toggles expanded state', () => {
    const root = buildReleasesDom();
    const cleanup = initReleasesController(root, document);

    const countEl = root.querySelector<HTMLElement>('[data-releases-count]') as HTMLElement;
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-releases-toggle]',
    ) as HTMLButtonElement;

    expect(getVisibleIds(root)).toHaveLength(6);
    expect(countEl.textContent).toBe('Showing 6 of 8 releases');
    expect(toggleBtn.hidden).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn.textContent).toBe('Show all 8 releases');

    toggleBtn.click();
    expect(getVisibleIds(root)).toHaveLength(8);
    expect(countEl.textContent).toBe('8 releases');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(toggleBtn.textContent).toBe('Show fewer releases');

    toggleBtn.click();
    expect(getVisibleIds(root)).toHaveLength(6);
    expect(countEl.textContent).toBe('Showing 6 of 8 releases');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn.textContent).toBe('Show all 8 releases');

    cleanup();
  });

  it('filters entries by plugin, updates aria-pressed, and hides toggle when <= cap', () => {
    const root = buildReleasesDom();
    const cleanup = initReleasesController(root, document);

    const todoFilter = root.querySelector<HTMLButtonElement>(
      '[data-release-filter="agy-todo"]',
    ) as HTMLButtonElement;
    const allFilter = root.querySelector<HTMLButtonElement>(
      '[data-release-filter="all"]',
    ) as HTMLButtonElement;
    const countEl = root.querySelector<HTMLElement>('[data-releases-count]') as HTMLElement;
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-releases-toggle]',
    ) as HTMLButtonElement;

    todoFilter.click();
    expect(todoFilter.getAttribute('aria-pressed')).toBe('true');
    expect(allFilter.getAttribute('aria-pressed')).toBe('false');
    expect(getVisibleIds(root)).toEqual([
      'release-agy-todo-v1-2-0',
      'release-agy-todo-v1-1-0',
      'release-agy-todo-v1-0-0',
    ]);
    expect(countEl.textContent).toBe('3 releases');
    expect(toggleBtn.hidden).toBe(true);

    allFilter.click();
    expect(allFilter.getAttribute('aria-pressed')).toBe('true');
    expect(todoFilter.getAttribute('aria-pressed')).toBe('false');
    expect(getVisibleIds(root)).toHaveLength(6);
    expect(countEl.textContent).toBe('Showing 6 of 8 releases');
    expect(toggleBtn.hidden).toBe(false);

    cleanup();
  });

  it('formats singular count when a filter matches one release', () => {
    const root = buildReleasesDom([
      { id: 'release-agy-project-manager-v1-0-0', plugin: 'agy-project-manager' },
    ]);
    const cleanup = initReleasesController(root, document);

    const countEl = root.querySelector<HTMLElement>('[data-releases-count]') as HTMLElement;
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-releases-toggle]',
    ) as HTMLButtonElement;

    expect(countEl.textContent).toBe('1 release');
    expect(toggleBtn.hidden).toBe(true);

    cleanup();
  });

  it('synchronously reveals a deep-linked release beyond the initial cap on init', () => {
    window.history.replaceState(null, '', '/#release-agy-todo-v1-0-0');
    const root = buildReleasesDom();
    const cleanup = initReleasesController(root, document);

    const target = document.getElementById('release-agy-todo-v1-0-0') as HTMLElement;
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-releases-toggle]',
    ) as HTMLButtonElement;
    const countEl = root.querySelector<HTMLElement>('[data-releases-count]') as HTMLElement;

    expect(target.hidden).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(countEl.textContent).toBe('8 releases');

    cleanup();
  });

  it('resets filter and reveals target on hashchange without throwing on invalid hashes', () => {
    const root = buildReleasesDom();
    const cleanup = initReleasesController(root, document);

    const todoFilter = root.querySelector<HTMLButtonElement>(
      '[data-release-filter="agy-todo"]',
    ) as HTMLButtonElement;
    const allFilter = root.querySelector<HTMLButtonElement>(
      '[data-release-filter="all"]',
    ) as HTMLButtonElement;
    todoFilter.click();

    expect((document.getElementById('release-agy-review-board-v0-6-0') as HTMLElement).hidden).toBe(
      true,
    );

    window.history.replaceState(null, '', '/#release-[invalid="selector"]');
    expect(() => window.dispatchEvent(new HashChangeEvent('hashchange'))).not.toThrow();

    window.history.replaceState(null, '', '/#release-agy-review-board-v0-6-0');
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(allFilter.getAttribute('aria-pressed')).toBe('true');
    expect(todoFilter.getAttribute('aria-pressed')).toBe('false');
    expect((document.getElementById('release-agy-review-board-v0-6-0') as HTMLElement).hidden).toBe(
      false,
    );

    cleanup();
  });

  it('reveals target release when clicking a same-page #release-* anchor', () => {
    const root = buildReleasesDom();
    const cleanup = initReleasesController(root, document);

    const todoFilter = root.querySelector<HTMLButtonElement>(
      '[data-release-filter="agy-todo"]',
    ) as HTMLButtonElement;
    todoFilter.click();

    const jumpRb = document.getElementById('jump-to-rb') as HTMLAnchorElement;
    jumpRb.click();
    expect((document.getElementById('release-agy-review-board-v0-6-0') as HTMLElement).hidden).toBe(
      false,
    );

    const jumpOld = document.getElementById('jump-to-old') as HTMLAnchorElement;
    jumpOld.click();
    expect((document.getElementById('release-agy-todo-v1-0-0') as HTMLElement).hidden).toBe(false);

    cleanup();
  });

  it('detaches event listeners when cleanup is called', () => {
    const root = buildReleasesDom();
    const cleanup = initReleasesController(root, document);

    const toggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-releases-toggle]',
    ) as HTMLButtonElement;
    const todoFilter = root.querySelector<HTMLButtonElement>(
      '[data-release-filter="agy-todo"]',
    ) as HTMLButtonElement;

    cleanup();

    toggleBtn.click();
    expect(getVisibleIds(root)).toHaveLength(6);

    todoFilter.click();
    expect(todoFilter.getAttribute('aria-pressed')).toBe('false');

    window.history.replaceState(null, '', '/#release-agy-todo-v1-0-0');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect((document.getElementById('release-agy-todo-v1-0-0') as HTMLElement).hidden).toBe(true);
  });

  it('scrolls a newly revealed capped entry into view on hashchange', () => {
    const root = buildReleasesDom();
    const target = document.getElementById('release-agy-todo-v1-0-0') as HTMLElement;
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;

    const cleanup = initReleasesController(root, document);

    expect(target.hidden).toBe(true);
    window.history.replaceState(null, '', '/#release-agy-todo-v1-0-0');
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(target.hidden).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto' });

    cleanup();
  });

  it('scrolls a newly revealed filtered-out entry into view on hashchange', () => {
    const root = buildReleasesDom();
    const target = document.getElementById('release-agy-review-board-v0-6-0') as HTMLElement;
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;

    const cleanup = initReleasesController(root, document);

    const todoFilter = root.querySelector<HTMLButtonElement>(
      '[data-release-filter="agy-todo"]',
    ) as HTMLButtonElement;
    todoFilter.click();
    expect(target.hidden).toBe(true);

    window.history.replaceState(null, '', '/#release-agy-review-board-v0-6-0');
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(target.hidden).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto' });

    cleanup();
  });

  it('does not call scrollIntoView on hashchange for an already-visible entry', () => {
    const root = buildReleasesDom();
    const target = document.getElementById('release-agy-review-board-v0-6-0') as HTMLElement;
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;

    const cleanup = initReleasesController(root, document);

    expect(target.hidden).toBe(false);
    window.history.replaceState(null, '', '/#release-agy-review-board-v0-6-0');
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(scrollIntoView).not.toHaveBeenCalled();

    cleanup();
  });
});
