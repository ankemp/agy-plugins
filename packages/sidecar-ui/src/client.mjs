/**
 * Compute 'dark' or 'light' theme from any computed CSS RGB/color(srgb) string.
 * Returns `null` for invalid or transparent (`alpha <= 0`) values.
 * @param {unknown} computedColor
 * @returns {'dark' | 'light' | null}
 */
export function computeThemeFromColor(computedColor) {
  if (typeof computedColor !== 'string') return null;
  const trimmed = computedColor.trim();
  if (!trimmed) return null;

  const srgbMatch = trimmed.match(/^color\(\s*srgb\s+([^)]+)\)$/i);
  const rgbMatch = !srgbMatch ? trimmed.match(/^rgba?\(\s*([^)]+)\s*\)$/i) : null;
  if (!srgbMatch && !rgbMatch) return null;

  const body = (srgbMatch ? srgbMatch[1] : rgbMatch[1]).trim();
  const nums = (body.match(/[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/gi) || []).map(Number);
  if (nums.length < 3 || nums.slice(0, 4).some((n) => !Number.isFinite(n))) {
    return null;
  }
  if (nums.length >= 4 && nums[3] <= 0) {
    return null;
  }

  const scale = srgbMatch ? 1 : 255;
  const r = nums[0] / scale;
  const g = nums[1] / scale;
  const b = nums[2] / scale;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum < 0.5 ? 'dark' : 'light';
}

/**
 * Resolve a CSS color expression via a hidden `<span>` probe attached to `:root`.
 * @param {string} cssColorValue
 * @returns {string | null}
 */
function probeColor(cssColorValue) {
  if (
    typeof document === 'undefined' ||
    !document.documentElement ||
    typeof document.createElement !== 'function' ||
    typeof getComputedStyle !== 'function'
  ) {
    return null;
  }
  const probe = document.createElement('span');
  probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:${cssColorValue}`;
  document.documentElement.appendChild(probe);
  try {
    return getComputedStyle(probe).color;
  } finally {
    probe.remove();
  }
}

/**
 * Probe `--background` luminance on `:root` and set `data-theme="dark"|"light"`.
 * Probes `--background` without an opaque fallback first so unset/transparent host
 * tokens fall through to `window.matchMedia('(prefers-color-scheme: dark)')` when
 * `useMatchMedia` is enabled, using `fallbackColor` only when `matchMedia` is
 * disabled or unavailable.
 * @param {{ fallbackColor?: string, useMatchMedia?: boolean }} [options]
 * @returns {'dark' | 'light'}
 */
export function syncScheme({ fallbackColor = '#f7f7f8', useMatchMedia = true } = {}) {
  const computed = probeColor('var(--background, transparent)');
  let theme = computeThemeFromColor(computed);

  if (
    !theme &&
    useMatchMedia &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  if (!theme && fallbackColor) {
    theme =
      computeThemeFromColor(fallbackColor) || computeThemeFromColor(probeColor(fallbackColor));
  }
  theme = theme || 'light';

  if (typeof document !== 'undefined' && document.documentElement?.dataset) {
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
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
  const observer =
    typeof MutationObserver === 'function' &&
    typeof document !== 'undefined' &&
    document.documentElement
      ? new MutationObserver(() => syncScheme(options))
      : null;
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  const mql =
    options.useMatchMedia !== false &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  const onMediaChange = () => syncScheme(options);
  mql?.addEventListener?.('change', onMediaChange);

  return () => {
    observer?.disconnect();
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
      if (
        typeof options.body === 'string' &&
        options.body.length > 0 &&
        !headers.has('Content-Type')
      ) {
        headers.set('Content-Type', 'application/json');
      }
      const token = new URLSearchParams(window.location.search).get('token');
      if (token && !headers.has('X-Sidecar-Token')) {
        headers.set('X-Sidecar-Token', token);
      }
      const fetchFn =
        typeof window !== 'undefined' && typeof window.fetch === 'function'
          ? window.fetch.bind(window)
          : fetch;
      return fetchFn(url, { ...options, headers });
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
