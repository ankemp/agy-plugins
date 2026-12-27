export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'agy-site-theme';
export const THEME_COLORS = { light: '#f6f7f9', dark: '#0c1118' } as const;

type StorageReader = Pick<Storage, 'getItem'>;
type StorageAdapter = Pick<Storage, 'getItem' | 'setItem'>;

function resolveStorageReader(storage?: StorageReader): StorageReader | undefined {
  if (storage) {
    return storage;
  }
  if (typeof window === 'undefined') {
    return undefined;
  }
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function readStoredTheme(storage?: StorageReader): Theme {
  const target = resolveStorageReader(storage);
  if (!target) {
    return 'light';
  }
  try {
    const value = target.getItem(THEME_STORAGE_KEY);
    return value === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function applyTheme(theme: Theme, doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) {
    return;
  }

  targetDoc.documentElement.dataset.theme = theme;

  const themeMeta = targetDoc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', THEME_COLORS[theme]);
  }

  const screenshots = targetDoc.querySelectorAll<HTMLImageElement>('img[data-screenshot-plugin]');
  for (const img of screenshots) {
    const nextSrc = img.getAttribute(theme === 'dark' ? 'data-dark-src' : 'data-light-src');
    if (nextSrc) {
      img.setAttribute('src', nextSrc);
    }
  }

  const toggles = targetDoc.querySelectorAll<HTMLElement>('[data-theme-toggle]');
  for (const toggle of toggles) {
    toggle.setAttribute('aria-pressed', String(theme === 'dark'));
    toggle.setAttribute('aria-label', 'Dark theme');
    const labelEl = toggle.querySelector<HTMLElement>('[data-theme-label]');
    if (labelEl) {
      labelEl.textContent = theme === 'dark' ? 'Light' : 'Dark';
    }
  }
}

export function initThemeController(
  doc?: Document,
  storage?: StorageAdapter,
): { getTheme(): Theme; setTheme(next: Theme): void; destroy(): void } {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  let targetStorage: StorageAdapter | undefined = storage;
  if (!targetStorage && typeof window !== 'undefined') {
    try {
      targetStorage = window.localStorage;
    } catch {
      targetStorage = undefined;
    }
  }

  let current: Theme = readStoredTheme(targetStorage);
  applyTheme(current, targetDoc);

  const setTheme = (next: Theme): void => {
    current = next;
    applyTheme(next, targetDoc);
    if (!targetStorage) {
      return;
    }
    try {
      targetStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage may be disabled or full; keep live UI state updated.
    }
  };

  const handleToggleClick = (): void => {
    setTheme(current === 'dark' ? 'light' : 'dark');
  };

  const boundToggles: HTMLElement[] = [];
  if (targetDoc) {
    const toggles = targetDoc.querySelectorAll<HTMLElement>('[data-theme-toggle]');
    for (const toggle of toggles) {
      toggle.addEventListener('click', handleToggleClick);
      boundToggles.push(toggle);
    }
  }

  return {
    getTheme(): Theme {
      return current;
    },
    setTheme,
    destroy(): void {
      for (const toggle of boundToggles) {
        toggle.removeEventListener('click', handleToggleClick);
      }
      boundToggles.length = 0;
    },
  };
}
