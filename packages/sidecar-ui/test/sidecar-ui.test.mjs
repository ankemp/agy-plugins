import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

import {
  BASE_CSS_PATH,
  CLIENT_ENTRY_PATH,
  TOKENS_CSS_PATH,
  computeThemeFromColor,
  copyTextSafe,
  createSidecarClient,
  createVisibilityPoller,
  downloadBlobSafe,
  observeHostTheme,
  syncScheme,
} from '../src/index.mjs';

function withMockBrowserEnv(
  {
    probeResolver = () => 'rgb(247, 247, 248)',
    prefersDark = false,
    hasMatchMedia = true,
    search = '',
    sidecar = undefined,
    fetchImpl = undefined,
  } = {},
  fn,
) {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    fetch: globalThis.fetch,
  };

  const observers = [];
  const mediaListeners = new Set();
  const probedCssTexts = [];
  let currentPrefersDark = prefersDark;

  const documentElement = {
    dataset: {},
    children: [],
    appendChild(node) {
      this.children.push(node);
      return node;
    },
  };

  const documentMock = {
    documentElement,
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        style: { cssText: '' },
        remove() {
          const idx = documentElement.children.indexOf(this);
          if (idx >= 0) documentElement.children.splice(idx, 1);
        },
      };
    },
  };

  const mql = {
    get matches() {
      return currentPrefersDark;
    },
    addEventListener(type, listener) {
      if (type === 'change') mediaListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'change') mediaListeners.delete(listener);
    },
  };

  const windowMock = {
    location: { search },
    sidecar,
    ...(hasMatchMedia ? { matchMedia: () => mql } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      this.observed = null;
      observers.push(this);
    }
    observe(target, opts) {
      this.observed = { target, opts };
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.cb([], this);
    }
  }

  globalThis.document = documentMock;
  globalThis.window = windowMock;
  globalThis.MutationObserver = MockMutationObserver;
  globalThis.getComputedStyle = (el) => {
    const cssText = el?.style?.cssText || '';
    probedCssTexts.push(cssText);
    return { color: probeResolver(cssText, el) };
  };
  if (fetchImpl) {
    globalThis.fetch = fetchImpl;
  }

  const restore = () => {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.MutationObserver = prev.MutationObserver;
    globalThis.fetch = prev.fetch;
  };

  try {
    const result = fn({
      document: documentMock,
      window: windowMock,
      observers,
      mediaListeners,
      probedCssTexts,
      setPrefersDark(val) {
        currentPrefersDark = val;
        for (const listener of [...mediaListeners]) {
          listener({ matches: val });
        }
      },
    });
    if (result && typeof result.finally === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('@agy/sidecar-ui computeThemeFromColor', () => {
  test('classifies rgb, rgba, and color(srgb) strings by luminance', () => {
    assert.equal(computeThemeFromColor('rgb(247, 247, 248)'), 'light');
    assert.equal(computeThemeFromColor('rgb(17, 19, 24)'), 'dark');
    assert.equal(computeThemeFromColor('rgba(17, 19, 24, 0.9)'), 'dark');
    assert.equal(computeThemeFromColor('rgba(247, 247, 248, 0.5)'), 'light');
    assert.equal(computeThemeFromColor('color(srgb 0.08 0.09 0.1)'), 'dark');
    assert.equal(computeThemeFromColor('color(srgb 0.96 0.96 0.97)'), 'light');
    assert.equal(computeThemeFromColor('color(srgb 0.08 0.09 0.1 / 0.85)'), 'dark');
  });

  test('returns null for transparent and invalid color strings', () => {
    assert.equal(computeThemeFromColor('rgba(0, 0, 0, 0)'), null);
    assert.equal(computeThemeFromColor('rgba(255, 255, 255, 0)'), null);
    assert.equal(computeThemeFromColor('color(srgb 0 0 0 / 0)'), null);
    assert.equal(computeThemeFromColor('color(srgb 1 1 1 / 0%)'), null);
    assert.equal(computeThemeFromColor('transparent'), null);
    assert.equal(computeThemeFromColor(''), null);
    assert.equal(computeThemeFromColor('   '), null);
    assert.equal(computeThemeFromColor('#111318'), null);
    assert.equal(computeThemeFromColor('not-a-color'), null);
    assert.equal(computeThemeFromColor(null), null);
    assert.equal(computeThemeFromColor(undefined), null);
    assert.equal(computeThemeFromColor(42), null);
  });
});

describe('@agy/sidecar-ui syncScheme & observeHostTheme', () => {
  test('syncScheme probes var(--background, transparent) without an opaque inline fallback', () => {
    withMockBrowserEnv(
      {
        probeResolver: () => 'rgb(17, 19, 24)',
        prefersDark: false,
      },
      ({ document, probedCssTexts }) => {
        const theme = syncScheme();
        assert.equal(theme, 'dark');
        assert.equal(document.documentElement.dataset.theme, 'dark');
        assert.equal(probedCssTexts.length, 1);
        assert.match(probedCssTexts[0], /color:var\(--background,\s*transparent\)/);
      },
    );
  });

  test('syncScheme falls through to matchMedia when --background is unset/transparent', () => {
    withMockBrowserEnv(
      {
        probeResolver: () => 'rgba(0, 0, 0, 0)',
        prefersDark: true,
      },
      ({ document }) => {
        const theme = syncScheme();
        assert.equal(theme, 'dark');
        assert.equal(document.documentElement.dataset.theme, 'dark');
      },
    );

    withMockBrowserEnv(
      {
        probeResolver: () => 'color(srgb 0 0 0 / 0)',
        prefersDark: false,
      },
      ({ document }) => {
        const theme = syncScheme();
        assert.equal(theme, 'light');
        assert.equal(document.documentElement.dataset.theme, 'light');
      },
    );
  });

  test('syncScheme uses fallbackColor only when matchMedia is disabled or unavailable', () => {
    withMockBrowserEnv(
      {
        probeResolver: (cssText) =>
          cssText.includes('#111318') ? 'rgb(17, 19, 24)' : 'rgba(0, 0, 0, 0)',
        prefersDark: false,
      },
      ({ document }) => {
        const theme = syncScheme({ fallbackColor: '#111318', useMatchMedia: false });
        assert.equal(theme, 'dark');
        assert.equal(document.documentElement.dataset.theme, 'dark');
      },
    );

    withMockBrowserEnv(
      {
        probeResolver: () => 'rgba(0, 0, 0, 0)',
        hasMatchMedia: false,
      },
      ({ document }) => {
        const theme = syncScheme({ fallbackColor: 'rgb(17, 19, 24)', useMatchMedia: true });
        assert.equal(theme, 'dark');
        assert.equal(document.documentElement.dataset.theme, 'dark');
      },
    );
  });

  test('observeHostTheme syncs immediately, reacts to :root style and media changes, and cleans up', () => {
    let hostBg = 'rgba(0, 0, 0, 0)';
    withMockBrowserEnv(
      {
        probeResolver: () => hostBg,
        prefersDark: false,
      },
      ({ document, observers, mediaListeners, setPrefersDark }) => {
        const dispose = observeHostTheme();
        assert.equal(document.documentElement.dataset.theme, 'light');
        assert.equal(observers.length, 1);
        assert.deepEqual(observers[0].observed.opts, {
          attributes: true,
          attributeFilter: ['style'],
        });
        assert.equal(mediaListeners.size, 1);

        // OS dark preference updates theme when host --background is unset
        setPrefersDark(true);
        assert.equal(document.documentElement.dataset.theme, 'dark');

        // Host style mutation overrides OS preference
        hostBg = 'rgb(247, 247, 248)';
        observers[0].trigger();
        assert.equal(document.documentElement.dataset.theme, 'light');

        // Cleanup disconnects observer and removes media listener
        dispose();
        assert.equal(observers[0].disconnected, true);
        assert.equal(mediaListeners.size, 0);
      },
    );
  });
});

describe('@agy/sidecar-ui createSidecarClient', () => {
  test('delegates to window.sidecar.fetch when available and injects X-Sidecar-Token on fallback', async () => {
    const calls = [];
    await withMockBrowserEnv(
      {
        search: '?conversationId=conv-42&token=tok-secret',
        fetchImpl: async (url, opts) => {
          calls.push({ url, headers: opts.headers });
          return { ok: true, status: 200 };
        },
      },
      async () => {
        const client = createSidecarClient();
        assert.equal(client.conversationId, 'conv-42');
        await Promise.all([
          client.fetch('/api/context', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          }),
          client.fetch('/api/context', {
            method: 'POST',
            body: JSON.stringify({ ok: true }),
          }),
          client.fetch('/api/context', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: 'hello',
          }),
        ]);
        assert.equal(calls.length, 3);
        assert.equal(calls[0].headers.get('X-Sidecar-Token'), 'tok-secret');
        assert.equal(calls[0].headers.get('Content-Type'), 'application/json');
        assert.equal(calls[1].headers.get('X-Sidecar-Token'), 'tok-secret');
        assert.equal(calls[1].headers.get('Content-Type'), 'application/json');
        assert.equal(calls[2].headers.get('Content-Type'), 'text/plain');
      },
    );

    const sidecarCalls = [];
    await withMockBrowserEnv(
      {
        search: '?token=tok-secret',
        sidecar: {
          conversationId: 'host-conv',
          fetch: async (url, opts) => {
            sidecarCalls.push({ url, opts });
            return { ok: true, status: 200 };
          },
        },
      },
      async () => {
        const client = createSidecarClient();
        assert.equal(client.conversationId, 'host-conv');
        await client.fetch('/api/context', { method: 'POST' });
        assert.equal(sidecarCalls.length, 1);
        assert.equal(sidecarCalls[0].url, '/api/context');
      },
    );
  });

  test('injects Content-Type: application/json for standalone JSON string bodies without overriding FormData or explicit headers', async () => {
    const calls = [];
    await withMockBrowserEnv(
      {
        search: '?token=tok-json',
        fetchImpl: async (url, opts) => {
          calls.push({ url, headers: opts.headers, body: opts.body });
          return { ok: true, status: 200 };
        },
      },
      async () => {
        const client = createSidecarClient();

        // JSON object string body gets Content-Type: application/json
        await client.fetch('/api/notes', {
          method: 'POST',
          body: JSON.stringify({ notes: 'hello' }),
        });
        assert.equal(calls[0].headers.get('Content-Type'), 'application/json');
        assert.equal(calls[0].headers.get('X-Sidecar-Token'), 'tok-json');

        // JSON array string body gets Content-Type: application/json
        await client.fetch('/api/batch', {
          method: 'POST',
          body: JSON.stringify([1, 2, 3]),
        });
        assert.equal(calls[1].headers.get('Content-Type'), 'application/json');

        // Explicit Content-Type is preserved
        await client.fetch('/api/custom', {
          method: 'POST',
          headers: { 'Content-Type': 'application/merge-patch+json' },
          body: JSON.stringify({ ok: true }),
        });
        assert.equal(calls[2].headers.get('Content-Type'), 'application/merge-patch+json');

        // FormData body must NOT have Content-Type forced
        const formData = new FormData();
        formData.append('name', 'plan.md');
        await client.fetch('/api/upload', {
          method: 'POST',
          body: formData,
        });
        assert.equal(calls[3].headers.has('Content-Type'), false);

        // Binary Uint8Array body must NOT have Content-Type forced
        await client.fetch('/api/binary', {
          method: 'POST',
          body: new Uint8Array([1, 2, 3]),
        });
        assert.equal(calls[4].headers.has('Content-Type'), false);

        // Plain non-JSON text body must NOT have Content-Type forced
        await client.fetch('/api/text', {
          method: 'POST',
          body: 'plain text payload',
        });
        assert.equal(calls[5].headers.has('Content-Type'), false);
      },
    );
  });

  test('openExternal delegates to window.sidecar.ui.openExternal, falls back to window.open, and guards missing window.open', () => {
    const hostCalls = [];
    withMockBrowserEnv(
      {
        sidecar: {
          ui: {
            openExternal: (url) => {
              hostCalls.push(url);
              return 'handled-by-host';
            },
          },
        },
      },
      ({ window }) => {
        const openCalls = [];
        window.open = (...args) => openCalls.push(args);
        const client = createSidecarClient();
        const result = client.openExternal('https://example.com/host');
        assert.equal(result, 'handled-by-host');
        assert.deepEqual(hostCalls, ['https://example.com/host']);
        assert.equal(openCalls.length, 0);
      },
    );

    withMockBrowserEnv({}, ({ window }) => {
      const openCalls = [];
      window.open = (...args) => openCalls.push(args);
      const client = createSidecarClient();
      client.openExternal('https://example.com/fallback');
      assert.deepEqual(openCalls, [
        ['https://example.com/fallback', '_blank', 'noopener,noreferrer'],
      ]);
    });

    withMockBrowserEnv({}, ({ window }) => {
      window.open = undefined;
      const client = createSidecarClient();
      assert.doesNotThrow(() => client.openExternal('https://example.com/no-open'));
    });
  });
});

describe('@agy/sidecar-ui createVisibilityPoller', () => {
  test('pauses at 0x0 or document.hidden and triggers one rAF-coalesced wake on resize restore', async () => {
    const prev = {
      document: globalThis.document,
      window: globalThis.window,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };

    const docListeners = new Map();
    const winListeners = new Map();
    const rafQueue = [];
    let rafId = 0;

    const docMock = {
      hidden: false,
      visibilityState: 'visible',
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
      dispatch(type) {
        for (const fn of [...(docListeners.get(type) || [])]) fn({ type });
      },
    };

    const winMock = {
      innerWidth: 0,
      innerHeight: 0,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
      dispatch(type) {
        for (const fn of [...(winListeners.get(type) || [])]) fn({ type });
      },
    };

    globalThis.document = docMock;
    globalThis.window = winMock;
    globalThis.requestAnimationFrame = (cb) => {
      const id = ++rafId;
      rafQueue.push({ id, cb, cancelled: false });
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      const entry = rafQueue.find((item) => item.id === id);
      if (entry) entry.cancelled = true;
    };

    let pollCount = 0;
    let wakeCount = 0;

    try {
      const poller = createVisibilityPoller({
        intervalMs: 25,
        onPoll: () => {
          pollCount += 1;
        },
        onWake: () => {
          wakeCount += 1;
        },
      });

      assert.equal(poller.isHidden(), true);
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(pollCount, 0, 'Expected zero polls while viewport is 0x0');
      assert.equal(wakeCount, 0);

      // Restoring non-zero dimensions with multiple rapid resize events coalesces to 1 rAF wake
      winMock.innerWidth = 360;
      winMock.innerHeight = 800;
      winMock.dispatch('resize');
      winMock.dispatch('resize');
      winMock.dispatch('resize');
      assert.equal(rafQueue.length, 1, 'Expected resize wakes to coalesce into a single rAF');
      assert.equal(wakeCount, 0, 'Wake should wait for rAF');

      rafQueue[0].cb();
      assert.equal(wakeCount, 1);

      // Additional resizes while already visible must not trigger extra wakes
      winMock.innerWidth = 420;
      winMock.dispatch('resize');
      assert.equal(rafQueue.length, 1);

      // Polling resumes while visible
      await new Promise((r) => setTimeout(r, 65));
      assert.ok(pollCount >= 1, 'Expected polling to resume while visible');

      // Pauses again when document.hidden becomes true
      const pollsBeforeHide = pollCount;
      docMock.hidden = true;
      docMock.visibilityState = 'hidden';
      docMock.dispatch('visibilitychange');
      await new Promise((r) => setTimeout(r, 65));
      assert.equal(pollCount, pollsBeforeHide, 'Expected polling to pause when document.hidden');

      // Dispose cleans up listeners and stops polling
      poller.dispose();
      assert.equal(docListeners.get('visibilitychange')?.size || 0, 0);
      assert.equal(winListeners.get('resize')?.size || 0, 0);
    } finally {
      globalThis.document = prev.document;
      globalThis.window = prev.window;
      globalThis.requestAnimationFrame = prev.requestAnimationFrame;
      globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    }
  });
});

describe('@agy/sidecar-ui copyTextSafe & downloadBlobSafe', () => {
  test('copyTextSafe uses navigator.clipboard.writeText and falls back to offscreen textarea execCommand', async () => {
    const prev = {
      navigator: globalThis.navigator,
      document: globalThis.document,
    };

    try {
      // 1. Primary path: navigator.clipboard.writeText succeeds
      const written = [];
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            writeText: async (text) => {
              written.push(text);
            },
          },
        },
      });
      assert.equal(await copyTextSafe('hello world'), true);
      assert.deepEqual(written, ['hello world']);

      // 2. Fallback path: clipboard rejects -> offscreen textarea + execCommand('copy') + restores focus
      let execCommandArg = null;
      let focusedPrev = false;
      let createdTextarea = null;
      const prevEl = {
        isConnected: true,
        focus() {
          focusedPrev = true;
        },
      };
      const bodyChildren = [];
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            writeText: async () => {
              throw new Error('NotAllowedError');
            },
          },
        },
      });
      globalThis.document = {
        activeElement: prevEl,
        body: {
          children: bodyChildren,
          appendChild(node) {
            bodyChildren.push(node);
            return node;
          },
        },
        createElement(tag) {
          const el = {
            tagName: tag.toUpperCase(),
            value: '',
            attrs: {},
            style: { cssText: '' },
            selected: false,
            setAttribute(k, v) {
              this.attrs[k] = v;
            },
            focus() {},
            select() {
              this.selected = true;
            },
            setSelectionRange() {},
            remove() {
              const idx = bodyChildren.indexOf(this);
              if (idx >= 0) bodyChildren.splice(idx, 1);
            },
          };
          createdTextarea = el;
          return el;
        },
        execCommand(cmd) {
          execCommandArg = cmd;
          return true;
        },
      };

      assert.equal(await copyTextSafe('fallback text'), true);
      assert.equal(execCommandArg, 'copy');
      assert.equal(createdTextarea.value, 'fallback text');
      assert.equal(createdTextarea.selected, true);
      assert.equal(bodyChildren.length, 0, 'Textarea must be removed after copy');
      assert.equal(focusedPrev, true, 'Previous focus must be restored');
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: prev.navigator,
      });
      globalThis.document = prev.document;
    }
  });

  test('downloadBlobSafe opens popup synchronously before async factory, falls back to anchor, and revokes on pagehide', async () => {
    const prev = {
      window: globalThis.window,
      document: globalThis.document,
      createObjectURL: URL.createObjectURL,
      revokeObjectURL: URL.revokeObjectURL,
    };

    const createdUrls = [];
    const revokedUrls = [];
    const winListeners = new Map();
    const openCalls = [];
    const popupClicks = [];
    const docClicks = [];

    URL.createObjectURL = (blob) => {
      const url = `blob:mock-${createdUrls.length + 1}`;
      createdUrls.push({ url, size: blob.size });
      return url;
    };
    URL.revokeObjectURL = (url) => {
      revokedUrls.push(url);
    };

    const makeMockDoc = (clicksArr) => ({
      body: {
        children: [],
        appendChild(el) {
          this.children.push(el);
          return el;
        },
      },
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          href: '',
          download: '',
          click() {
            clicksArr.push({ href: this.href, download: this.download });
          },
          remove() {},
        };
      },
    });

    const popupListeners = new Map();
    let openShouldSucceed = true;
    globalThis.window = {
      open(url, target) {
        openCalls.push({ url, target });
        if (!openShouldSucceed) return null;
        return {
          document: makeMockDoc(popupClicks),
          addEventListener(type, fn) {
            if (!popupListeners.has(type)) popupListeners.set(type, new Set());
            popupListeners.get(type).add(fn);
          },
          close() {},
        };
      },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
    };
    globalThis.document = makeMockDoc(docClicks);

    try {
      // 1. Synchronous window.open happens before async blob factory resolves
      let resolveBlob;
      const pending = downloadBlobSafe(
        () =>
          new Promise((resolve) => {
            resolveBlob = resolve;
          }),
        'notes.md',
      );
      assert.deepEqual(openCalls, [{ url: '', target: '_blank' }]);
      assert.equal(popupClicks.length, 0);

      resolveBlob(new Blob(['# Hello'], { type: 'text/markdown' }));
      const popupResult = await pending;
      assert.equal(popupResult.method, 'popup');
      assert.equal(popupResult.ok, true);
      assert.deepEqual(popupClicks, [{ href: 'blob:mock-1', download: 'notes.md' }]);

      // Revocation happens on pagehide
      assert.equal(revokedUrls.length, 0);
      for (const fn of [...(winListeners.get('pagehide') || [])]) fn();
      assert.deepEqual(revokedUrls, ['blob:mock-1']);

      // 2. Anchor fallback when popup is blocked
      openShouldSucceed = false;
      const anchorResult = downloadBlobSafe(
        new Blob(['# Fallback'], { type: 'text/markdown' }),
        'fallback.md',
      );
      assert.equal(anchorResult.method, 'anchor');
      assert.equal(anchorResult.ok, true);
      assert.deepEqual(docClicks, [{ href: 'blob:mock-2', download: 'fallback.md' }]);
    } finally {
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      URL.createObjectURL = prev.createObjectURL;
      URL.revokeObjectURL = prev.revokeObjectURL;
    }
  });
});

describe('@agy/sidecar-ui tokens.css, base.css & exports', () => {
  test('exports valid TOKENS_CSS_PATH, BASE_CSS_PATH, and CLIENT_ENTRY_PATH', () => {
    assert.equal(fs.existsSync(TOKENS_CSS_PATH), true);
    assert.equal(fs.existsSync(BASE_CSS_PATH), true);
    assert.equal(fs.existsSync(CLIENT_ENTRY_PATH), true);
  });

  test('tokens.css defines all 20 host tokens, canonical scales, color-mix interactive tones, and dark-mode rules', () => {
    const css = fs.readFileSync(TOKENS_CSS_PATH, 'utf8');

    const requiredHostTokens = [
      '--background',
      '--foreground',
      '--card',
      '--card-foreground',
      '--card-border',
      '--border',
      '--primary',
      '--primary-foreground',
      '--secondary',
      '--secondary-foreground',
      '--muted',
      '--muted-foreground',
      '--accent',
      '--accent-foreground',
      '--error',
      '--placeholder',
      '--code-foreground',
      '--ring',
      '--font-family',
      '--editor-font-family',
    ];
    for (const token of requiredHostTokens) {
      assert.ok(css.includes(token), `Expected tokens.css to bind ${token}`);
    }
    assert.ok(!css.includes('--destructive'), 'tokens.css must use --error, not --destructive');

    // Canonical color-mix() hover & press tones (no static rgba() for --ui-hover/--ui-press)
    assert.match(css, /--ui-hover:\s*color-mix\(in srgb,\s*var\(--ui-fg\)\s*5%,\s*transparent\);/);
    assert.match(css, /--ui-press:\s*color-mix\(in srgb,\s*var\(--ui-fg\)\s*9%,\s*transparent\);/);
    assert.doesNotMatch(css, /--ui-hover:\s*rgba\(/);
    assert.doesNotMatch(css, /--ui-press:\s*rgba\(/);

    // Canonical type, radii, and motion scales
    for (const scaleToken of [
      '--text-2xs: 11px;',
      '--text-xs: 12px;',
      '--text-sm: 13px;',
      '--text-base: 14px;',
      '--r-sm: 4px;',
      '--r-md: 6px;',
      '--r-lg: 8px;',
      '--r-xl: 10px;',
      '--r-2xl: 12px;',
      '--shimmer-ms: 1900ms;',
    ]) {
      assert.ok(css.includes(scaleToken), `Expected tokens.css to define ${scaleToken}`);
    }

    // Dark theme and scoped OS dark fallback
    assert.match(css, /:root\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark;/);
    assert.match(
      css,
      /:root\[data-theme="dark"\][^}]*--ui-hover:\s*color-mix\(in srgb,\s*var\(--ui-fg\)\s*6%,\s*transparent\);/,
    );
    assert.match(
      css,
      /:root\[data-theme="dark"\][^}]*--ui-press:\s*color-mix\(in srgb,\s*var\(--ui-fg\)\s*11%,\s*transparent\);/,
    );
    assert.match(
      css,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)/,
    );

    // Body !important overrides
    assert.match(css, /body\s*\{[^}]*background:\s*var\(--ui-bg\)\s*!important;/s);
    assert.match(css, /body\s*\{[^}]*color:\s*var\(--ui-fg\)\s*!important;/s);
    assert.match(css, /body\s*\{[^}]*font-family:\s*var\(--ui-font\)\s*!important;/s);
  });

  test('base.css defines shared column tokens, scrollbars, typography, focus, animations, skeletons, selects, and reduced motion', () => {
    const css = fs.readFileSync(BASE_CSS_PATH, 'utf8');

    // Responsive shell column tokens
    assert.match(css, /--pad-x:\s*16px;/);
    assert.match(css, /--col:\s*760px;/);
    assert.match(
      css,
      /--inline:\s*max\(var\(--pad-x\),\s*calc\(\(100%\s*-\s*var\(--col\)\)\s*\/\s*2\)\);/,
    );
    assert.match(css, /@media\s*\(max-width:\s*420px\)\s*\{\s*:root\s*\{\s*--pad-x:\s*14px;/);

    // Box-sizing and thin Hub scrollbars
    assert.match(css, /box-sizing:\s*border-box;/);
    assert.match(css, /scrollbar-width:\s*thin;/);
    assert.ok(css.includes('::-webkit-scrollbar'));
    assert.ok(css.includes('::-webkit-scrollbar-thumb'));
    assert.ok(css.includes('::-webkit-scrollbar-track'));

    // Base typography & font variations
    assert.match(css, /font-variant-ligatures:\s*no-contextual;/);
    assert.match(css, /font-variation-settings:\s*"ROND"\s*0,\s*"slnt"\s*0,\s*"wdth"\s*92;/);
    assert.match(css, /font-variation-settings:\s*"ROND"\s*20,\s*"slnt"\s*0,\s*"wdth"\s*100;/);
    assert.ok(css.includes('.empty-title'));
    assert.ok(css.includes('.mono'));

    // Form resets, focus ring, selection
    assert.match(css, /button,\s*input,\s*select,\s*textarea\s*\{[^}]*font:\s*inherit;/s);
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--ui-ring\);/s);
    assert.ok(css.includes('::selection'));

    // Shared animations, skeleton, and borderless select primitives
    assert.match(css, /@keyframes\s+ping\b/);
    assert.match(css, /@keyframes\s+rise\b/);
    assert.match(css, /@keyframes\s+shimmer\b/);
    assert.ok(css.includes('.skel'));
    assert.ok(css.includes('.select'));
    assert.ok(css.includes('.select select'));
    assert.ok(css.includes('.select select.set'));
    assert.ok(css.includes('.select::after'));
    assert.ok(css.includes('.select option'));

    // Reduced motion
    assert.match(
      css,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*animation:\s*none\s*!important;[^}]*transition:\s*none\s*!important;/s,
    );
  });
});
