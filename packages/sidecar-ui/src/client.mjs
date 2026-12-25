/**
 * Compute 'dark' or 'light' theme from any computed CSS RGB/color() string.
 * @param {string} computedColor
 * @returns {'dark' | 'light' | null}
 */
export function computeThemeFromColor(computedColor) {
  if (typeof computedColor !== 'string') return null;
  const nums = (computedColor.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3 || nums.slice(0, 3).some((n) => !Number.isFinite(n))) {
    return null;
  }
  const scale = computedColor.startsWith('color(') ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum < 0.5 ? 'dark' : 'light';
}

/**
 * Probe `--background` luminance on `:root` and set `data-theme="dark"|"light"`.
 * @param {{ fallbackColor?: string, useMatchMedia?: boolean }} [options]
 * @returns {'dark' | 'light'}
 */
export function syncScheme({ fallbackColor = '#f7f7f8', useMatchMedia = true } = {}) {
  const probe = document.createElement('span');
  probe.style.cssText = `position:absolute;visibility:hidden;color:var(--background, ${fallbackColor})`;
  document.documentElement.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();

  let theme = computeThemeFromColor(computed);
  if (!theme && useMatchMedia && typeof window.matchMedia === 'function') {
    theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  theme = theme || 'light';

  if (document.documentElement.dataset.theme !== theme) {
    document.documentElement.dataset.theme = theme;
  }
  return theme;
}

/**
 * Sync theme immediately and observe `:root` style mutations (plus prefers-color-scheme).
 * @param {{ fallbackColor?: string, useMatchMedia?: boolean }} [options]
 * @returns {() => void} cleanup function
 */
export function observeHostTheme(options = {}) {
  syncScheme(options);
  const observer = new MutationObserver(() => syncScheme(options));
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  const mql =
    options.useMatchMedia !== false && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  const onMediaChange = () => syncScheme(options);
  mql?.addEventListener?.('change', onMediaChange);

  return () => {
    observer.disconnect();
    mql?.removeEventListener?.('change', onMediaChange);
  };
}

/**
 * Safe wrapper over `window.sidecar` APIs with standalone browser fallbacks.
 */
export function createSidecarClient() {
  const sidecar = typeof window !== 'undefined' ? window.sidecar : undefined;

  return {
    get conversationId() {
      return (
        sidecar?.conversationId ||
        new URLSearchParams(window.location.search).get('conversationId') ||
        ''
      );
    },
    fetch(url, options = {}) {
      if (typeof sidecar?.fetch === 'function') {
        return sidecar.fetch.call(sidecar, url, options);
      }
      const headers = new Headers(options.headers || {});
      const token = new URLSearchParams(window.location.search).get('token');
      if (token && !headers.has('X-Sidecar-Token')) {
        headers.set('X-Sidecar-Token', token);
      }
      return window.fetch(url, { ...options, headers });
    },
    getWorkspaceUris() {
      if (typeof sidecar?.getWorkspaceUris === 'function') {
        return Promise.resolve(sidecar.getWorkspaceUris());
      }
      const params = new URLSearchParams(window.location.search);
      return Promise.resolve(
        [...params.getAll('workspace'), ...params.getAll('workspaceUri')].filter(Boolean),
      );
    },
    onWorkspaceChange(callback) {
      if (typeof sidecar?.onWorkspaceChange === 'function') {
        return sidecar.onWorkspaceChange(callback);
      }
      return () => {};
    },
    getConversationMetadata(convId) {
      if (typeof sidecar?.agent?.getConversationMetadata === 'function') {
        return Promise.resolve(sidecar.agent.getConversationMetadata(convId));
      }
      return Promise.resolve(null);
    },
    toggleAuxPane(opts) {
      if (typeof sidecar?.ui?.toggleAuxPane === 'function') {
        return sidecar.ui.toggleAuxPane(opts);
      }
      return undefined;
    },
    openExternal(url) {
      if (typeof sidecar?.ui?.openExternal === 'function') {
        return sidecar.ui.openExternal(url);
      }
      window.open(url, '_blank', 'noopener,noreferrer');
      return undefined;
    },
  };
}
