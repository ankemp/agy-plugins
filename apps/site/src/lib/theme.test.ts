import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindCopyButtons, copyText } from './clipboard';
import { THEME_STORAGE_KEY, applyTheme, initThemeController, readStoredTheme } from './theme';

function createMemoryStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      map.set(key, value);
    }),
    map,
  };
}

describe('theme helpers', () => {
  afterEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    delete document.documentElement.dataset.theme;
    vi.useRealTimers();
  });

  it('readStoredTheme defaults to light when unset, invalid, or storage throws', () => {
    expect(readStoredTheme(createMemoryStorage())).toBe('light');
    expect(readStoredTheme(createMemoryStorage({ [THEME_STORAGE_KEY]: 'sepia' }))).toBe('light');
    expect(readStoredTheme(createMemoryStorage({ [THEME_STORAGE_KEY]: 'dark' }))).toBe('dark');
    expect(readStoredTheme(createMemoryStorage({ [THEME_STORAGE_KEY]: 'light' }))).toBe('light');

    const throwingStorage = {
      getItem: vi.fn(() => {
        throw new Error('storage blocked');
      }),
    };
    expect(readStoredTheme(throwingStorage)).toBe('light');
  });

  it('applyTheme updates data-theme, theme-color meta, swaps screenshot srcs, and updates toggle aria-pressed', () => {
    document.head.innerHTML = '<meta name="theme-color" content="#f6f7f9" />';
    document.body.innerHTML = `
      <button type="button" data-theme-toggle aria-pressed="false" aria-label="Dark theme">
        <span data-theme-label>Dark</span>
      </button>
      <img
        data-screenshot-plugin="agy-review-board"
        data-light-src="/agy-plugins/screenshots/agy-review-board-light.webp"
        data-dark-src="/agy-plugins/screenshots/agy-review-board-dark.webp"
        src="/agy-plugins/screenshots/agy-review-board-light.webp"
      />
      <img
        data-screenshot-plugin="agy-todo"
        data-light-src="/agy-plugins/screenshots/agy-todo-light.webp"
        data-dark-src="/agy-plugins/screenshots/agy-todo-dark.webp"
        src="/agy-plugins/screenshots/agy-todo-light.webp"
      />
    `;

    applyTheme('dark', document);

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#0c1118',
    );
    const toggle = document.querySelector<HTMLButtonElement>('[data-theme-toggle]');
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');
    expect(toggle?.getAttribute('aria-label')).toBe('Dark theme');

    const imgs = document.querySelectorAll<HTMLImageElement>('img[data-screenshot-plugin]');
    expect(imgs[0]?.getAttribute('src')).toBe(
      '/agy-plugins/screenshots/agy-review-board-dark.webp',
    );
    expect(imgs[1]?.getAttribute('src')).toBe('/agy-plugins/screenshots/agy-todo-dark.webp');

    applyTheme('light', document);

    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#f6f7f9',
    );
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(toggle?.getAttribute('aria-label')).toBe('Dark theme');
    expect(imgs[0]?.getAttribute('src')).toBe(
      '/agy-plugins/screenshots/agy-review-board-light.webp',
    );
  });

  it('initThemeController applies stored theme, toggles and persists on click, tolerates setItem throws, and destroys cleanly', () => {
    document.body.innerHTML = `
      <button type="button" data-theme-toggle aria-pressed="false">Toggle theme</button>
      <img
        data-screenshot-plugin="agy-review-board"
        data-light-src="/agy-plugins/screenshots/agy-review-board-light.webp"
        data-dark-src="/agy-plugins/screenshots/agy-review-board-dark.webp"
        src="/agy-plugins/screenshots/agy-review-board-light.webp"
      />
    `;

    const storage = createMemoryStorage({ [THEME_STORAGE_KEY]: 'dark' });
    const controller = initThemeController(document, storage);

    expect(controller.getTheme()).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');

    const toggle = document.querySelector<HTMLButtonElement>('[data-theme-toggle]');
    toggle?.click();

    expect(controller.getTheme()).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(storage.setItem).toHaveBeenCalledWith(THEME_STORAGE_KEY, 'light');

    storage.setItem.mockImplementationOnce(() => {
      throw new Error('quota exceeded');
    });
    expect(() => toggle?.click()).not.toThrow();
    expect(controller.getTheme()).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');

    controller.destroy();
    toggle?.click();
    expect(controller.getTheme()).toBe('dark');
  });
});

describe('clipboard helpers', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('copyText returns true on success and false when clipboard API is missing or rejects', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    await expect(
      copyText('hello', { clipboard: { writeText } as unknown as Clipboard }),
    ).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');

    await expect(copyText('hello', {})).resolves.toBe(false);

    const rejecting = vi.fn().mockRejectedValue(new Error('denied'));
    await expect(
      copyText('hello', { clipboard: { writeText: rejecting } as unknown as Clipboard }),
    ).resolves.toBe(false);
  });

  it('bindCopyButtons updates button label and live region, then restores after resetMs', async () => {
    vi.useFakeTimers();

    document.body.innerHTML = `
      <span role="status" aria-live="polite" data-copy-status></span>
      <button type="button" data-copy-text="abc123">Copy hash</button>
    `;

    const copy = vi.fn().mockResolvedValue(true);
    const cleanup = bindCopyButtons(document, { copy, resetMs: 500 });

    const button = document.querySelector<HTMLButtonElement>('[data-copy-text]');
    const status = document.querySelector<HTMLElement>('[data-copy-status]');

    button?.click();
    await Promise.resolve();

    expect(copy).toHaveBeenCalledWith('abc123');
    expect(button?.textContent).toBe('Copied');
    expect(status?.textContent).toBe('Copied');

    vi.advanceTimersByTime(500);
    expect(button?.textContent).toBe('Copy hash');
    expect(status?.textContent).toBe('');

    copy.mockResolvedValueOnce(false);
    button?.click();
    await Promise.resolve();

    expect(button?.textContent).toBe('Copy failed');
    expect(status?.textContent).toBe('Copy failed');

    vi.advanceTimersByTime(500);
    expect(button?.textContent).toBe('Copy hash');
    expect(status?.textContent).toBe('');

    cleanup();
  });

  it('bindCopyButtons works safely when no [data-copy-status] live region exists', async () => {
    vi.useFakeTimers();

    document.body.innerHTML = `
      <button type="button" data-copy-text="cmd">Copy command</button>
    `;

    const copy = vi.fn().mockResolvedValue(true);
    const cleanup = bindCopyButtons(document, { copy, resetMs: 200 });
    const button = document.querySelector<HTMLButtonElement>('[data-copy-text]');

    expect(() => button?.click()).not.toThrow();
    await Promise.resolve();
    expect(button?.textContent).toBe('Copied');

    vi.advanceTimersByTime(200);
    expect(button?.textContent).toBe('Copy command');

    cleanup();
  });
});
