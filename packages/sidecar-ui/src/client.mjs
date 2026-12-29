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
 * Detect whether a request body is a JSON string payload.
 * Never matches FormData, Blob, ArrayBuffer, TypedArray, or URLSearchParams.
 * @param {unknown} body
 * @returns {boolean}
 */
function isJsonStringBody(body) {
  if (typeof body !== 'string') return false;
  const trimmed = body.trim();
  if (!trimmed) return false;
  const first = trimmed[0];
  if (first !== '{' && first !== '[' && first !== '"') {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Default hidden/collapsed viewport detector for AUX_PANE sidecars.
 * Collapsed or pre-warmed panes shrink to 0x0 while `document.hidden` stays false.
 * @returns {boolean}
 */
function isViewportHidden() {
  if (
    typeof document !== 'undefined' &&
    (document.hidden || document.visibilityState === 'hidden')
  ) {
    return true;
  }
  if (typeof window !== 'undefined' && (window.innerWidth === 0 || window.innerHeight === 0)) {
    return true;
  }
  return false;
}

/**
 * Poll at `intervalMs` only while the sidecar is visible and has non-zero dimensions,
 * triggering a single rAF-coalesced `onWake` callback when returning from hidden/0x0.
 * @param {{
 *   intervalMs?: number,
 *   onPoll?: () => void,
 *   onWake?: () => void,
 *   isHidden?: () => boolean,
 *   autoStart?: boolean,
 * }} [options]
 */
export function createVisibilityPoller({
  intervalMs = 3000,
  onPoll,
  onWake = onPoll,
  isHidden = isViewportHidden,
  autoStart = true,
} = {}) {
  let timerId = null;
  let wakeHandle = null;
  let wakeUsesRaf = false;
  let running = false;
  let disposed = false;
  let wasHidden = Boolean(isHidden());

  function cancelPendingWake() {
    if (wakeHandle === null) return;
    if (wakeUsesRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(wakeHandle);
    } else {
      clearTimeout(wakeHandle);
    }
    wakeHandle = null;
    wakeUsesRaf = false;
  }

  function scheduleWake() {
    if (disposed || !running || wakeHandle !== null) return;
    const runWake = () => {
      wakeHandle = null;
      wakeUsesRaf = false;
      if (disposed || !running) return;
      if (isHidden()) {
        wasHidden = true;
        return;
      }
      wasHidden = false;
      if (typeof onWake === 'function') {
        onWake();
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      wakeUsesRaf = true;
      wakeHandle = requestAnimationFrame(runWake);
    } else {
      wakeUsesRaf = false;
      wakeHandle = setTimeout(runWake, 0);
    }
  }

  function handleVisibilityOrResize() {
    if (disposed || !running) return;
    if (isHidden()) {
      wasHidden = true;
      cancelPendingWake();
      return;
    }
    if (wasHidden) {
      scheduleWake();
    }
  }

  function tick() {
    if (disposed || !running) return;
    if (isHidden()) {
      wasHidden = true;
      return;
    }
    wasHidden = false;
    if (typeof onPoll === 'function') {
      onPoll();
    }
  }

  function start() {
    if (disposed || running) return;
    running = true;
    wasHidden = Boolean(isHidden());
    timerId = setInterval(tick, intervalMs);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityOrResize);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', handleVisibilityOrResize);
    }
  }

  function stop() {
    if (!running) return;
    running = false;
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
    cancelPendingWake();
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', handleVisibilityOrResize);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', handleVisibilityOrResize);
    }
  }

  function dispose() {
    stop();
    disposed = true;
  }

  if (autoStart) {
    start();
  }

  return {
    start,
    stop,
    dispose,
    isHidden: () => Boolean(isHidden()),
  };
}

/**
 * Copy text using `navigator.clipboard.writeText`, falling back to an offscreen
 * `<textarea>` + `document.execCommand('copy')` for sandboxed iframes.
 * @param {unknown} text
 * @returns {Promise<boolean>}
 */
export async function copyTextSafe(text) {
  const value = String(text ?? '');
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to offscreen textarea selection fallback.
    }
  }

  if (
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function' ||
    typeof document.execCommand !== 'function'
  ) {
    return false;
  }

  const container = document.body || document.documentElement;
  if (!container || typeof container.appendChild !== 'function') {
    return false;
  }

  const previousFocus = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  if (typeof textarea.setAttribute === 'function') {
    textarea.setAttribute('readonly', '');
  }
  textarea.style.cssText =
    'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
  container.appendChild(textarea);

  let copied = false;
  try {
    if (typeof textarea.focus === 'function') {
      textarea.focus({ preventScroll: true });
    }
    if (typeof textarea.select === 'function') {
      textarea.select();
    }
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(0, value.length);
    }
    copied = Boolean(document.execCommand('copy'));
  } catch {
    copied = false;
  } finally {
    if (typeof textarea.remove === 'function') {
      textarea.remove();
    } else if (textarea.parentNode && typeof textarea.parentNode.removeChild === 'function') {
      textarea.parentNode.removeChild(textarea);
    }
    if (
      previousFocus &&
      previousFocus !== textarea &&
      previousFocus.isConnected !== false &&
      typeof previousFocus.focus === 'function'
    ) {
      previousFocus.focus({ preventScroll: true });
    }
  }

  return copied;
}

/**
 * Trigger a Blob download safely from sandboxed `AUX_PANE` iframes by opening an
 * unsandboxed popup (`window.open('', '_blank')`) synchronously before async work,
 * handing off the Blob URL, falling back to `<a download>`, and revoking on `pagehide`.
 * @param {Blob | (() => Blob | Promise<Blob>)} blobOrFactory
 * @param {string} filename
 * @param {{ popup?: Window | null }} [options]
 */
export function downloadBlobSafe(blobOrFactory, filename, options = {}) {
  const popup =
    options.popup !== undefined
      ? options.popup
      : typeof window !== 'undefined' && typeof window.open === 'function'
        ? window.open('', '_blank')
        : null;

  const deliver = (blob) => {
    const blobUrl = URL.createObjectURL(blob);
    let revoked = false;
    const revoke = () => {
      if (revoked) return;
      revoked = true;
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // Ignore revocation errors during unload.
      }
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', revoke, { once: true });
    }
    if (popup && typeof popup.addEventListener === 'function') {
      popup.addEventListener('pagehide', revoke, { once: true });
    }

    if (popup) {
      try {
        const popupDoc = popup.document;
        if (popupDoc && typeof popupDoc.createElement === 'function') {
          const link = popupDoc.createElement('a');
          link.href = blobUrl;
          link.download = filename;
          const targetContainer = popupDoc.body || popupDoc.documentElement;
          if (targetContainer && typeof targetContainer.appendChild === 'function') {
            targetContainer.appendChild(link);
          }
          link.click();
          if (typeof link.remove === 'function') {
            link.remove();
          }
          return { method: 'popup', ok: true, blobUrl };
        }
        if (popup.location) {
          popup.location.href = blobUrl;
          return { method: 'popup', ok: true, blobUrl };
        }
      } catch {
        // Fall through to anchor download if popup handoff fails.
      }
    }

    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      const container = document.body || document.documentElement;
      if (container && typeof container.appendChild === 'function') {
        container.appendChild(link);
      }
      link.click();
      if (typeof link.remove === 'function') {
        link.remove();
      }
      return { method: 'anchor', ok: true, blobUrl };
    }

    return { method: 'none', ok: false, blobUrl };
  };

  if (typeof blobOrFactory === 'function') {
    let result;
    try {
      result = blobOrFactory();
    } catch (err) {
      try {
        popup?.close?.();
      } catch {
        // Ignore popup close errors.
      }
      return Promise.reject(err);
    }
    return Promise.resolve(result).then(deliver, (err) => {
      try {
        popup?.close?.();
      } catch {
        // Ignore popup close errors.
      }
      throw err;
    });
  }

  return deliver(blobOrFactory);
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
      if (!headers.has('Content-Type') && isJsonStringBody(options.body)) {
        headers.set('Content-Type', 'application/json');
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
      const activeSidecar = (typeof window !== 'undefined' && window.sidecar) || sidecar;
      if (typeof activeSidecar?.ui?.openExternal === 'function') {
        return activeSidecar.ui.openExternal(url);
      }
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      return undefined;
    },
  };
}
