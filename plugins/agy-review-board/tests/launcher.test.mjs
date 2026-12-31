import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, before, describe, test } from 'node:test';

import * as env from '../sidecars/review/lib/env.mjs';
import * as git from '../sidecars/review/lib/git.mjs';
import { createSwarmWatcher } from '../sidecars/review/lib/swarm.mjs';
import { createStateStore } from '../sidecars/review/lib/state.mjs';
import { createReviewRouter } from '../sidecars/review/lib/router.mjs';
import { createStandaloneServer } from '../sidecars/review/main.mjs';

const __dirname = import.meta.dirname;
const SOURCE_LAUNCHER_DIR = path.resolve(__dirname, '../sidecars/review/launcher');
const LAUNCHER_DIR = path.resolve(
  __dirname,
  '../../../dist/plugins/agy-review-board/sidecars/review/launcher',
);

describe('static AUX_PANE launcher', () => {
  const UI_TOKEN = 'launcher-test-token';
  let dataDir;
  let server;
  let baseUrl;

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launcher-data-'));
    const swarm = createSwarmWatcher({ appDataDir: null });
    const state = createStateStore(dataDir);
    let port = 0;

    const router = createReviewRouter({
      env,
      git,
      swarm,
      state,
      agent: { async sendReviewMessage() {} },
      getPort: () => port,
      uiToken: UI_TOKEN,
      launcherDir: LAUNCHER_DIR,
    });

    server = await createStandaloneServer({ router, uiToken: UI_TOKEN, port: 0 });
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('serves /, /launcher.css, /sidecar-ui.js, and /launcher.js with expected MIME types', async () => {
    const [htmlRes, cssRes, uiRes, jsRes] = await Promise.all([
      fetch(`${baseUrl}/`),
      fetch(`${baseUrl}/launcher.css`),
      fetch(`${baseUrl}/sidecar-ui.js`),
      fetch(`${baseUrl}/launcher.js`),
    ]);

    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/i);

    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/i);

    assert.equal(uiRes.status, 200);
    assert.match(uiRes.headers.get('content-type') || '', /application\/javascript/i);

    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /application\/javascript/i);
  });

  test('index.html loads classic /preload.js before sidecar-ui.js and launcher.js and includes skeleton/header hooks', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();

    const preloadIdx = html.indexOf('<script src="/preload.js"></script>');
    const sidecarUiIdx = html.indexOf('sidecar-ui.js');
    const launcherIdx = html.indexOf('launcher.js');

    assert.notEqual(preloadIdx, -1, 'expected classic <script src="/preload.js"></script>');
    assert.notEqual(sidecarUiIdx, -1, 'expected sidecar-ui.js script tag');
    assert.notEqual(launcherIdx, -1, 'expected launcher.js script tag');
    assert.ok(preloadIdx < sidecarUiIdx, 'preload.js must load before sidecar-ui.js');
    assert.ok(sidecarUiIdx < launcherIdx, 'sidecar-ui.js must load before launcher.js');
    assert.doesNotMatch(
      html,
      /<script[^>]*type=["']module["'][^>]*src=["']\/preload\.js["']/i,
      'preload.js must never be loaded as type="module"',
    );
    assert.match(html, /aria-live=["']polite["']/);
    assert.match(html, /aria-busy=["']true["']/);
    assert.match(html, /id=["']app["']/);
    assert.match(html, /Open Review in Browser/);
  });

  test('launcher.css defines host tokens and base styles via @agy/sidecar-ui, dark theme, !important body overrides, and reduced motion', async () => {
    const res = await fetch(`${baseUrl}/launcher.css`);
    assert.equal(res.status, 200);
    const css = await res.text();
    const sourceCss = fs.readFileSync(path.join(SOURCE_LAUNCHER_DIR, 'launcher.css'), 'utf8');

    assert.doesNotMatch(sourceCss, /--ui-bg\s*:/, 'source launcher.css must not redefine --ui-bg');
    assert.doesNotMatch(
      sourceCss,
      /:root\[data-theme="dark"\]/,
      'source launcher.css must not redefine :root[data-theme="dark"]',
    );
    assert.doesNotMatch(sourceCss, /--pad-x\s*:/, 'source launcher.css must not redefine --pad-x');
    assert.doesNotMatch(sourceCss, /--col\s*:/, 'source launcher.css must not redefine --col');
    assert.doesNotMatch(
      sourceCss,
      /::-webkit-scrollbar/,
      'source launcher.css must not duplicate scrollbar rules',
    );
    assert.doesNotMatch(
      sourceCss,
      /@keyframes\s+(ping|rise|shimmer)\b/,
      'source launcher.css must not duplicate shared keyframes',
    );
    assert.doesNotMatch(
      sourceCss,
      /^\.skel\s*\{/m,
      'source launcher.css must not duplicate .skel primitive',
    );
    assert.doesNotMatch(
      sourceCss,
      /\.select::after/,
      'source launcher.css must not duplicate .select::after chevron',
    );

    const tokensIdx = css.indexOf('--ui-bg:');
    const baseIdx = css.indexOf('--pad-x:');
    const launcherIdx = css.indexOf('/* --- agy-review-board launcher styles --- */');
    assert.ok(tokensIdx !== -1 && baseIdx !== -1 && launcherIdx !== -1);
    assert.ok(tokensIdx < baseIdx && baseIdx < launcherIdx, 'expected tokens -> base -> launcher');

    assert.match(css, /--ui-bg\s*:\s*var\(--background/);
    assert.match(css, /--ui-error\s*:\s*var\(--error/);
    assert.match(css, /:root\[data-theme="dark"\]/);
    assert.match(css, /body\s*\{[^}]*font-family:[^;]*!important/s);
    assert.match(css, /body\s*\{[^}]*background:[^;]*!important/s);
    assert.match(css, /body\s*\{[^}]*color:[^;]*!important/s);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /\.live\.stale/);
  });

  test('launcher.js uses safe DOM APIs, POST SSE stream endpoint, @agy/sidecar-ui, and 0x0-aware disconnect', async () => {
    const res = await fetch(`${baseUrl}/launcher.js`);
    assert.equal(res.status, 200);
    const js = await res.text();

    assert.doesNotMatch(js, /\.innerHTML\b/, 'launcher.js must not assign innerHTML');
    assert.match(js, /\/api\/context/);
    assert.match(js, /\/api\/launcher\/stream/);
    assert.doesNotMatch(
      js,
      /\/api\/launcher\/summary/,
      'launcher.js must not poll /api/launcher/summary',
    );
    assert.doesNotMatch(js, /\?token=/, 'launcher.js must not pass tokens in URL query params');
    const sourceJs = fs.readFileSync(path.join(SOURCE_LAUNCHER_DIR, 'launcher.js'), 'utf8');
    assert.match(js, /AGYSidecarUI/);
    assert.match(js, /observeHostTheme/);
    assert.match(js, /createSidecarClient/);
    assert.match(sourceJs, /sidecarClient\.getWorkspaceUris\(/);
    assert.match(sourceJs, /sidecarClient\.onWorkspaceChange\(/);
    assert.doesNotMatch(
      js,
      /window\.sidecar\??\.getWorkspaceUris\b/,
      'launcher.js must delegate getWorkspaceUris to sidecarClient',
    );
    assert.doesNotMatch(
      js,
      /window\.sidecar\??\.onWorkspaceChange\b/,
      'launcher.js must delegate onWorkspaceChange to sidecarClient',
    );
    assert.doesNotMatch(
      js,
      /function\s+syncScheme\b/,
      'launcher.js must not define local syncScheme',
    );
    assert.doesNotMatch(
      js,
      /\bMutationObserver\b/,
      'launcher.js must not define local theme MutationObserver',
    );
    assert.doesNotMatch(
      js,
      /function\s+buildFetchHeaders\b/,
      'launcher.js must not define local buildFetchHeaders',
    );
    assert.match(js, /\/api\/launcher\/open-url/);
    assert.match(js, /openExternal/);
    assert.match(js, /ResizeObserver/);
    assert.match(js, /window\.innerWidth\s*===\s*0/);
    assert.match(js, /window\.innerHeight\s*===\s*0/);
    assert.match(js, /addEventListener\(['"]resize['"]/);
  });
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(turns = 50) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    p = p.then(() => {});
  }
  return p;
}

function createMockClassList() {
  const set = new Set();
  return {
    add(...names) {
      for (const n of names) set.add(n);
    },
    remove(...names) {
      for (const n of names) set.delete(n);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) {
      return set.has(name);
    },
  };
}

function createMockElement(id = '', tagName = 'div') {
  const listeners = new Map();
  const children = [];
  return {
    id,
    tagName,
    value: '',
    textContent: '',
    title: '',
    disabled: false,
    offsetHeight: 40,
    dataset: {},
    style: {
      cssText: '',
      setProperty(k, v) {
        this[k] = v;
      },
    },
    classList: createMockClassList(),
    children,
    get firstChild() {
      return children[0] || null;
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      return child;
    },
    remove() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
  };
}

function makeResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-type' ? 'application/json' : null;
      },
    },
    async text() {
      return text;
    },
  };
}

function createMockSseResponse(signal) {
  const encoder = new TextEncoder();
  const queue = [];
  let waiter = null;
  let closed = false;
  let errored = null;
  let aborted = false;

  const wake = () => {
    if (!waiter) return;
    const w = waiter;
    waiter = null;
    if (queue.length > 0) {
      w.resolve({ done: false, value: queue.shift() });
    } else if (errored) {
      w.reject(errored);
    } else if (closed) {
      w.resolve({ done: true, value: undefined });
    } else {
      waiter = w;
    }
  };

  if (signal) {
    const onAbort = () => {
      aborted = true;
      const err = new Error('Aborted');
      err.name = 'AbortError';
      errored = err;
      closed = true;
      wake();
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const pushRaw = (chunk) => {
    if (closed) return;
    queue.push(encoder.encode(chunk));
    wake();
  };

  const pushEvent = (event, data, id) => {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    const idLine = id !== undefined ? `id: ${id}\n` : '';
    const dataLines = payload
      .split('\n')
      .map((line) => `data: ${line}`)
      .join('\n');
    pushRaw(`${idLine}event: ${event}\n${dataLines}\n\n`);
  };

  const close = () => {
    closed = true;
    wake();
  };

  const fail = (err) => {
    errored = err;
    closed = true;
    wake();
  };

  const response = {
    ok: true,
    status: 200,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null;
      },
    },
    body: {
      getReader() {
        return {
          read() {
            if (queue.length > 0) {
              return Promise.resolve({ done: false, value: queue.shift() });
            }
            if (errored) {
              return Promise.reject(errored);
            }
            if (closed) {
              return Promise.resolve({ done: true, value: undefined });
            }
            return new Promise((resolve, reject) => {
              waiter = { resolve, reject };
            });
          },
          cancel() {
            closed = true;
            wake();
            return Promise.resolve();
          },
        };
      },
    },
  };

  return {
    response,
    pushRaw,
    pushEvent,
    close,
    fail,
    isAborted() {
      return aborted;
    },
    isClosed() {
      return closed;
    },
  };
}

function createLauncherHarness({
  search = '?conversationId=conv-1&token=tok-1',
  innerWidth = 360,
  innerHeight = 600,
  hidden = false,
  withSidecar = true,
  sidecarFetch = null,
  getWorkspaceUris = async () => ['file:///repo-a'],
  onWorkspaceChange = null,
  openExternal = null,
} = {}) {
  const sidecarUiCode = fs.readFileSync(path.join(LAUNCHER_DIR, 'sidecar-ui.js'), 'utf8');
  const launcherCode = fs.readFileSync(path.join(LAUNCHER_DIR, 'launcher.js'), 'utf8');
  const elements = new Map();
  const ids = [
    'app',
    'loading',
    'shell',
    'header',
    'live',
    'live-label',
    'error-banner',
    'error-message',
    'retry-btn',
    'empty-view',
    'empty-retry-btn',
    'active-view',
    'repo-name',
    'repo-select-wrap',
    'repo-select',
    'branch-pill',
    'swarm-title',
    'changed-count',
    'changed-label',
    'comment-count',
    'comment-label',
    'badges-row',
    'swarm-pill',
    'swarm-pill-text',
    'round-badge',
    'proposed-badge',
    'open-btn',
    'open-btn-label',
    'action-error',
  ];
  for (const id of ids) {
    elements.set(id, createMockElement(id));
  }

  const docListeners = new Map();
  const winListeners = new Map();
  const timers = new Map();
  const rafQueue = [];
  let nextTimerId = 1;
  let nowMs = 1_000_000;
  let workspaceHandler = null;
  let fetchHandler = async () => makeResponse(200, {});

  const documentElement = createMockElement('html', 'html');
  const document = {
    hidden,
    documentElement,
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tag) {
      return createMockElement('', tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of docListeners.get(event.type) || []) fn(event);
    },
  };

  const sidecar = withSidecar
    ? {
        conversationId: new URLSearchParams(search).get('conversationId') || '',
        getWorkspaceUris,
        onWorkspaceChange(cb) {
          workspaceHandler = cb;
          if (onWorkspaceChange) onWorkspaceChange(cb);
          return () => {
            workspaceHandler = null;
          };
        },
        ui: openExternal ? { openExternal } : {},
      }
    : undefined;
  if (sidecar && sidecarFetch !== false) {
    sidecar.fetch = sidecarFetch || ((url, opts) => fetchHandler(url, opts));
  }

  const windowObj = {
    location: { search },
    innerWidth,
    innerHeight,
    ...(sidecar ? { sidecar } : {}),
    fetch: (url, opts) => fetchHandler(url, opts),
    openCalls: [],
    open(url, target, features) {
      const popup = {
        opener: windowObj,
        location: { href: '' },
        closed: false,
        close() {
          this.closed = true;
        },
      };
      windowObj.openCalls.push({ url, target, features, popup });
      return popup;
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of winListeners.get(event.type) || []) fn(event);
    },
  };

  const FakeDate = class extends Date {
    static now() {
      return nowMs;
    }
  };

  const sandbox = {
    window: windowObj,
    document,
    URLSearchParams,
    Headers,
    Date: FakeDate,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle() {
      return { color: 'rgb(247, 247, 248)' };
    },
    fetch: (url, opts) => fetchHandler(url, opts),
    requestAnimationFrame(cb) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { id, fn, delay, type: 'timeout' });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { id, fn, delay, type: 'interval' });
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    console,
    AbortController,
    TextDecoder,
    TextEncoder,
    ReadableStream,
  };

  return {
    window: windowObj,
    document,
    elements,
    timers,
    rafQueue,
    setFetchHandler(fn) {
      fetchHandler = fn;
    },
    advanceNow(ms) {
      nowMs += ms;
    },
    flushRaf() {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const cb of pending) cb();
    },
    fireNextTimeout() {
      const entry = [...timers.values()].find((t) => t.type === 'timeout');
      if (!entry) return null;
      timers.delete(entry.id);
      entry.fn();
      return entry.delay;
    },
    fireTimeoutMatching(predicate) {
      const entry = [...timers.values()].find((t) => t.type === 'timeout' && predicate(t));
      if (!entry) return null;
      timers.delete(entry.id);
      entry.fn();
      return entry.delay;
    },
    fireIntervals(delayFilter = null) {
      const entries = [...timers.values()].filter(
        (t) => t.type === 'interval' && (delayFilter === null || t.delay === delayFilter),
      );
      for (const entry of entries) {
        entry.fn();
      }
      return entries.length;
    },
    triggerWorkspaceChange(uris) {
      if (workspaceHandler) workspaceHandler(uris);
    },
    start() {
      const ctx = vm.createContext(sandbox);
      vm.runInContext(sidecarUiCode, ctx, { filename: 'sidecar-ui.js' });
      windowObj.AGYSidecarUI = sandbox.AGYSidecarUI;
      vm.runInContext(launcherCode, ctx, { filename: 'launcher.js' });
    },
  };
}

describe('launcher.js behavioral contract (node:vm)', () => {
  test('boot syncs /api/context then opens /api/launcher/stream with X-Sidecar-Token (fallback fetch) and hydrates on event: summary', async () => {
    const calls = [];
    let streamCtrl = null;
    const h = createLauncherHarness({
      search: '?conversationId=conv-1&token=secret-tok',
      sidecarFetch: false,
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body || '{}') });
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();

    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/stream'],
    );
    const streamToken =
      calls[1].headers instanceof Headers
        ? calls[1].headers.get('X-Sidecar-Token')
        : calls[1].headers['X-Sidecar-Token'];
    assert.equal(streamToken, 'secret-tok');
    assert.equal(calls[1].body.conversationId, 'conv-1');
    assert.equal(calls[1].body.repoRoot, '/ws/repo');
    assert.equal(calls[1].body.lastEtag, undefined);

    streamCtrl.pushEvent(
      'summary',
      {
        etag: 'e-boot-1',
        repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
        changedFileCount: 4,
        unresolvedCommentCount: 2,
      },
      1,
    );
    await flushMicrotasks();

    assert.equal(h.elements.get('changed-count').textContent, '4');
    assert.equal(h.elements.get('comment-count').textContent, '2');
    assert.equal(h.elements.get('branch-pill').textContent, 'main');
    assert.equal(h.elements.get('live-label').textContent, 'Live');
  });

  test('live pushed event: summary updates DOM and flashes live dot with zero extra HTTP requests', async () => {
    let streamCalls = 0;
    let streamCtrl = null;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCalls += 1;
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();

    streamCtrl.pushEvent(
      'summary',
      {
        etag: 'e-1',
        repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
        changedFileCount: 1,
        unresolvedCommentCount: 0,
      },
      1,
    );
    await flushMicrotasks();
    assert.equal(h.elements.get('changed-count').textContent, '1');
    assert.equal(h.elements.get('live').classList.contains('flash'), false);

    // Push a keepalive comment + CRLF multi-line summary event split across chunks.
    streamCtrl.pushRaw(': keepalive\r\n\r\n');
    const secondPayload = JSON.stringify({
      etag: 'e-2',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'feat/sse' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'feat/sse' },
      changedFileCount: 7,
      unresolvedCommentCount: 3,
    });
    streamCtrl.pushRaw('event: summary\r\n');
    streamCtrl.pushRaw(`data: ${secondPayload.slice(0, 25)}`);
    await flushMicrotasks();
    streamCtrl.pushRaw(`${secondPayload.slice(25)}\r\n\r\n`);
    await flushMicrotasks();

    assert.equal(streamCalls, 1, 'live push must not open a second HTTP request');
    assert.equal(h.elements.get('changed-count').textContent, '7');
    assert.equal(h.elements.get('comment-count').textContent, '3');
    assert.equal(h.elements.get('branch-pill').textContent, 'feat/sse');
    assert.equal(h.elements.get('live').classList.contains('flash'), true);
  });

  test('event: unchanged preserves UI, updates lastOk, and clears stale error state', async () => {
    let streamCtrl = null;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();

    streamCtrl.pushEvent(
      'summary',
      {
        etag: 'e-1',
        repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
        changedFileCount: 5,
        unresolvedCommentCount: 1,
      },
      1,
    );
    await flushMicrotasks();

    h.advanceNow(15_000);
    streamCtrl.pushEvent('unchanged', { etag: 'e-1', rev: 2 }, 2);
    await flushMicrotasks();

    assert.equal(h.elements.get('changed-count').textContent, '5');
    assert.equal(h.elements.get('live').classList.contains('stale'), false);
    assert.equal(h.elements.get('error-banner').classList.contains('hidden'), true);
  });

  test('repo-select switch aborts previous stream, opens fresh stream, and open-btn sends selectedRepoRoot', async () => {
    const repoA = '/ws/repo-a';
    const repoB = '/ws/repo-b';
    const repos = [
      { repoRoot: repoA, name: 'repo-a', branch: 'main' },
      { repoRoot: repoB, name: 'repo-b', branch: 'feat' },
    ];
    const openCalls = [];
    const streams = [];

    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo-a', 'file:///ws/repo-b'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      if (url === '/api/context') {
        return makeResponse(200, { repos });
      }
      if (url === '/api/launcher/stream') {
        const ctrl = createMockSseResponse(opts.signal);
        streams.push({ body, signal: opts.signal, ctrl });
        return ctrl.response;
      }
      if (url === '/api/launcher/open-url') {
        openCalls.push(body);
        return makeResponse(200, { url: 'http://127.0.0.1:4321/review?repo=b' });
      }
      return makeResponse(404, { error: `unexpected ${url}` });
    });

    h.start();
    await flushMicrotasks();

    assert.equal(streams.length, 1);
    streams[0].ctrl.pushEvent('summary', {
      etag: 'etag-a-1',
      repos,
      activeRepo: repos[0],
      changedFileCount: 2,
      unresolvedCommentCount: 1,
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('repo-select').value, repoA);

    // User switches to repo-b while repo-a stream is open.
    const repoSelect = h.elements.get('repo-select');
    repoSelect.value = repoB;
    repoSelect.dispatchEvent({ type: 'change' });
    await flushMicrotasks();

    assert.equal(streams[0].signal.aborted, true, 'previous stream must be aborted on repo switch');
    assert.equal(streams.length, 2, 'must open a new stream for selected repo');
    assert.equal(streams[1].body.repoRoot, repoB);
    assert.equal(streams[1].body.lastEtag, undefined, 'repo switch must reset lastEtag');

    // Immediately click Open Review before repo-b summary arrives.
    h.elements.get('open-btn').dispatchEvent({ type: 'click' });
    await flushMicrotasks();
    assert.equal(openCalls.length, 1);
    assert.equal(
      openCalls[0].repoRoot,
      repoB,
      'open-btn must send newly selected repoRoot immediately',
    );
    assert.equal(h.window.openCalls.length, 1, 'fallback popup must open synchronously');
    assert.equal(
      h.window.openCalls[0].features,
      undefined,
      'must not pass noopener,noreferrer so popup handle is retained',
    );
    assert.equal(h.window.openCalls[0].popup.opener, null, 'must sever popup.opener immediately');
    assert.equal(h.window.openCalls[0].popup.location.href, 'http://127.0.0.1:4321/review?repo=b');

    // Stale event pushed on old repo-a stream must be ignored.
    streams[0].ctrl.pushEvent('summary', {
      etag: 'etag-a-stale',
      repos,
      activeRepo: repos[0],
      changedFileCount: 99,
      unresolvedCommentCount: 99,
    });
    await flushMicrotasks();
    assert.notEqual(
      h.elements.get('changed-count').textContent,
      '99',
      'stale stream event must not overwrite UI',
    );

    // New repo-b event renders cleanly.
    streams[1].ctrl.pushEvent('summary', {
      etag: 'etag-b-1',
      repos,
      activeRepo: repos[1],
      changedFileCount: 5,
      unresolvedCommentCount: 0,
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('changed-count').textContent, '5');
    assert.equal(h.elements.get('branch-pill').textContent, 'feat');
  });

  test('boot awaits getWorkspaceUris and initial syncContext before subscribing onWorkspaceChange', async () => {
    const wsDeferred = createDeferred();
    const ctxDeferred = createDeferred();
    let subscribedBeforeCtxDone = false;
    let ctxDone = false;
    const calls = [];

    const h = createLauncherHarness({
      getWorkspaceUris: () => wsDeferred.promise,
      onWorkspaceChange: () => {
        if (!ctxDone) subscribedBeforeCtxDone = true;
      },
    });
    h.setFetchHandler(async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body || '{}') });
      if (url === '/api/context') {
        return ctxDeferred.promise;
      }
      return createMockSseResponse(opts.signal).response;
    });

    h.start();
    await flushMicrotasks();
    assert.equal(
      subscribedBeforeCtxDone,
      false,
      'must not subscribe onWorkspaceChange before getWorkspaceUris',
    );

    wsDeferred.resolve(['file:///ws/repo']);
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/context');
    assert.equal(
      subscribedBeforeCtxDone,
      false,
      'must not subscribe onWorkspaceChange before initial syncContext resolves',
    );

    ctxDone = true;
    ctxDeferred.resolve(
      makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] }),
    );
    await flushMicrotasks();
    assert.equal(subscribedBeforeCtxDone, false);
    assert.equal(calls[1].url, '/api/launcher/stream');
  });

  test('HTTP 403 from stream triggers exponential context re-registration backoff and recovers', async () => {
    let contextCalls = 0;
    let streamCalls = 0;
    let streamCtrl = null;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        contextCalls += 1;
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCalls += 1;
        if (streamCalls === 1 || streamCalls === 2) {
          return makeResponse(403, { error: 'Workspace not registered' });
        }
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    // 1st stream call returns 403 -> immediately re-registers context (backoff cooldown = 1000ms) -> 2nd stream call also returns 403 -> waits backoff
    assert.equal(
      contextCalls,
      2,
      'first 403 must trigger immediate POST /api/context re-registration',
    );
    assert.equal(streamCalls, 2);

    // Wait for reconnect timer (cooldown) to fire
    const pendingBackoff = [...h.timers.values()].find(
      (t) => t.type === 'timeout' && t.delay !== 600,
    )?.delay;
    assert.ok(pendingBackoff >= 1000, `expected >= 1000ms cooldown backoff, got ${pendingBackoff}`);
    h.advanceNow(pendingBackoff);
    h.fireTimeoutMatching((t) => t.delay !== 600);
    await flushMicrotasks();

    assert.equal(contextCalls, 3, 'after cooldown, next 403 retries context registration');
    assert.equal(streamCalls, 3);

    streamCtrl.pushEvent('summary', {
      etag: 'e-recovered',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 3,
      unresolvedCommentCount: 0,
    });
    await flushMicrotasks();

    assert.equal(h.elements.get('error-banner').classList.contains('hidden'), true);
    assert.equal(h.elements.get('changed-count').textContent, '3');
  });

  test('conversationId switch detected via visible-only convCheckTimer (1000ms) or focus with zero HTTP calls while unchanged', async () => {
    const calls = [];
    const streams = [];
    const h = createLauncherHarness({
      search: '?conversationId=conv-1&token=tok-1',
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      calls.push({ url, body });
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        const ctrl = createMockSseResponse(opts.signal);
        streams.push({ body, signal: opts.signal, ctrl });
        return ctrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/stream'],
    );

    streams[0].ctrl.pushEvent('summary', {
      etag: 'etag-conv-1',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 1,
      unresolvedCommentCount: 0,
    });
    await flushMicrotasks();

    // Firing convCheckTimer while conversationId is unchanged makes zero HTTP calls.
    calls.length = 0;
    const convTimerCount = h.fireIntervals(1000);
    assert.equal(convTimerCount, 1, 'expected 1000ms convCheckTimer while visible');
    await flushMicrotasks();
    assert.equal(calls.length, 0, 'unchanged conversationId must trigger zero HTTP calls');

    // Switch conversationId -> detected by convCheckTimer.
    h.window.sidecar.conversationId = 'conv-2';
    h.fireIntervals(1000);
    await flushMicrotasks();

    assert.equal(
      streams[0].signal.aborted,
      true,
      'previous stream must abort on conversation switch',
    );
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/stream'],
    );
    assert.equal(calls[0].body.conversationId, 'conv-2');
    assert.equal(calls[1].body.conversationId, 'conv-2');
    assert.equal(calls[1].body.lastEtag, undefined, 'lastEtag must reset on conversation switch');

    // Switch conversationId -> detected immediately on focus.
    calls.length = 0;
    h.window.sidecar.conversationId = 'conv-3';
    h.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();

    assert.equal(streams[1].signal.aborted, true);
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/stream'],
    );
    assert.equal(calls[0].body.conversationId, 'conv-3');
    assert.equal(calls[1].body.conversationId, 'conv-3');
  });

  test('hidden pane (innerHeight === 0 or document.hidden) aborts stream, pauses convCheckTimer, and resumes with lastEtag', async () => {
    const streams = [];
    const h = createLauncherHarness({
      innerWidth: 360,
      innerHeight: 600,
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        const ctrl = createMockSseResponse(opts.signal);
        streams.push({ body, signal: opts.signal, ctrl });
        return ctrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.equal(streams.length, 1);

    streams[0].ctrl.pushEvent('summary', {
      etag: 'e-persist-1',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 2,
      unresolvedCommentCount: 0,
    });
    await flushMicrotasks();

    // Height-only collapse (width stays non-zero).
    h.window.innerHeight = 0;
    h.window.dispatchEvent({ type: 'resize' });
    h.flushRaf();
    await flushMicrotasks();

    assert.equal(streams[0].signal.aborted, true, 'hidden 0-height pane must abort SSE stream');
    assert.equal(
      [...h.timers.values()].filter((t) => t.type === 'interval' && t.delay === 1000).length,
      0,
      'convCheckTimer must be paused while hidden',
    );
    assert.equal(streams.length, 1, 'must not open new stream while hidden');

    // Restore height via resize event -> resumes stream with lastEtag.
    h.window.innerHeight = 240;
    h.window.dispatchEvent({ type: 'resize' });
    h.flushRaf();
    await flushMicrotasks();

    assert.equal(streams.length, 2, 'restoring height via resize must reopen stream');
    assert.equal(streams[1].body.lastEtag, 'e-persist-1', 'resumed stream must send lastEtag');
    assert.equal(
      [...h.timers.values()].filter((t) => t.type === 'interval' && t.delay === 1000).length,
      1,
      'convCheckTimer must resume when visible',
    );

    // Hide via document.hidden = true.
    h.document.hidden = true;
    h.document.dispatchEvent({ type: 'visibilitychange' });
    await flushMicrotasks();
    assert.equal(streams[1].signal.aborted, true, 'document.hidden must abort SSE stream');

    // Unhide via document.hidden = false.
    h.document.hidden = false;
    h.document.dispatchEvent({ type: 'visibilitychange' });
    await flushMicrotasks();
    assert.equal(streams.length, 3);
    assert.equal(streams[2].body.lastEtag, 'e-persist-1');
  });

  test('renders "Awaiting reply" badge when openRound.status is awaiting_reply over SSE', async () => {
    let streamCtrl = null;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    streamCtrl.pushEvent('summary', {
      etag: 'e-await',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 1,
      unresolvedCommentCount: 2,
      openRound: { roundId: 'round-3', index: 3, status: 'awaiting_reply', mode: 'send' },
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('round-badge').textContent, 'Round 3 · Awaiting reply');
    assert.equal(h.elements.get('round-badge').classList.contains('hidden'), false);
  });

  test('renders proposed-badge pill with singular/plural count and toggles badges-row visibility', async () => {
    let streamCtrl = null;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    const baseSummary = {
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 2,
      unresolvedCommentCount: 1,
    };

    h.start();
    await flushMicrotasks();

    // Singular: 1 proposed finding unhides proposed-badge and badges-row.
    streamCtrl.pushEvent('summary', {
      ...baseSummary,
      etag: 'e-prop-1',
      proposedCommentCount: 1,
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('proposed-badge').textContent, '1 proposed finding');
    assert.equal(h.elements.get('proposed-badge').title, '1 proposed finding');
    assert.equal(h.elements.get('proposed-badge').classList.contains('hidden'), false);
    assert.equal(h.elements.get('badges-row').classList.contains('hidden'), false);
    assert.equal(h.elements.get('swarm-pill').classList.contains('hidden'), true);
    assert.equal(h.elements.get('round-badge').classList.contains('hidden'), true);

    // Plural: 4 proposed findings.
    streamCtrl.pushEvent('summary', {
      ...baseSummary,
      etag: 'e-prop-4',
      proposedCommentCount: 4,
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('proposed-badge').textContent, '4 proposed findings');
    assert.equal(h.elements.get('proposed-badge').title, '4 proposed findings');
    assert.equal(h.elements.get('proposed-badge').classList.contains('hidden'), false);
    assert.equal(h.elements.get('badges-row').classList.contains('hidden'), false);

    // Zero hides proposed-badge and hides badges-row when no swarm/open round is active.
    streamCtrl.pushEvent('summary', {
      ...baseSummary,
      etag: 'e-prop-0',
      proposedCommentCount: 0,
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('proposed-badge').textContent, '');
    assert.equal(h.elements.get('proposed-badge').title, '');
    assert.equal(h.elements.get('proposed-badge').classList.contains('hidden'), true);
    assert.equal(h.elements.get('badges-row').classList.contains('hidden'), true);

    // Absent proposedCommentCount also stays hidden.
    streamCtrl.pushEvent('summary', {
      ...baseSummary,
      etag: 'e-prop-absent',
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('proposed-badge').classList.contains('hidden'), true);
    assert.equal(h.elements.get('badges-row').classList.contains('hidden'), true);
  });

  test('proposed-badge coexists cleanly with active swarm-pill and round-badge', async () => {
    let streamCtrl = null;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    const activeSummary = {
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 3,
      unresolvedCommentCount: 2,
      swarmSummary: {
        active: true,
        title: 'Wave 4 Review',
        activeWave: 'Wave 4',
        activeWorkerCount: 2,
        totalWorkerCount: 3,
      },
      openRound: { roundId: 'round-2', index: 2, status: 'open', mode: 'send' },
    };

    h.start();
    await flushMicrotasks();

    streamCtrl.pushEvent('summary', {
      ...activeSummary,
      etag: 'e-coexist-1',
      proposedCommentCount: 2,
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('swarm-pill').classList.contains('hidden'), false);
    assert.equal(h.elements.get('round-badge').classList.contains('hidden'), false);
    assert.equal(h.elements.get('proposed-badge').classList.contains('hidden'), false);
    assert.equal(h.elements.get('proposed-badge').textContent, '2 proposed findings');
    assert.equal(h.elements.get('badges-row').classList.contains('hidden'), false);

    // Clearing proposed findings keeps swarm-pill, round-badge, and badges-row visible.
    streamCtrl.pushEvent('summary', {
      ...activeSummary,
      etag: 'e-coexist-2',
      proposedCommentCount: 0,
    });
    await flushMicrotasks();
    assert.equal(h.elements.get('swarm-pill').classList.contains('hidden'), false);
    assert.equal(h.elements.get('round-badge').classList.contains('hidden'), false);
    assert.equal(h.elements.get('proposed-badge').classList.contains('hidden'), true);
    assert.equal(h.elements.get('badges-row').classList.contains('hidden'), false);
  });

  test('dropped stream and errors reconnect with exponential backoff [1000, 2000, 4000, 8000, 16000, 30000] and reset on summary', async () => {
    const streams = [];
    let shouldFailHttp = false;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        if (shouldFailHttp) {
          return makeResponse(500, { error: 'Internal Server Error' });
        }
        const ctrl = createMockSseResponse(opts.signal);
        streams.push({ body, signal: opts.signal, ctrl });
        return ctrl.response;
      }
      return makeResponse(404, {});
    });

    const nextReconnectDelay = () =>
      [...h.timers.values()].find((t) => t.type === 'timeout' && t.delay !== 600)?.delay;

    h.start();
    await flushMicrotasks();
    streams[0].ctrl.pushEvent('summary', {
      etag: 'e-ok-1',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 1,
      unresolvedCommentCount: 0,
    });
    await flushMicrotasks();

    // Close stream unexpectedly -> first backoff 1000ms.
    shouldFailHttp = true;
    streams[0].ctrl.close();
    await flushMicrotasks();
    assert.equal(nextReconnectDelay(), 1000);

    const expectedDelays = [2000, 4000, 8000, 16000, 30000, 30000];
    for (const expected of expectedDelays) {
      h.fireTimeoutMatching((t) => t.delay !== 600);
      await flushMicrotasks();
      assert.equal(nextReconnectDelay(), expected, `expected reconnect backoff ${expected}ms`);
    }

    // Recovery sends lastEtag and resets backoff so a subsequent drop starts at 1000ms again.
    shouldFailHttp = false;
    h.fireTimeoutMatching((t) => t.delay !== 600);
    await flushMicrotasks();
    assert.equal(streams.length, 2);
    assert.equal(streams[1].body.lastEtag, 'e-ok-1', 'reconnect must pass lastEtag');

    streams[1].ctrl.pushEvent('summary', {
      etag: 'e-ok-2',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 2,
      unresolvedCommentCount: 0,
    });
    await flushMicrotasks();

    // Drop again via event: error -> backoff must be reset to 1000ms.
    streams[1].ctrl.pushEvent('error', { error: 'boom' });
    await flushMicrotasks();
    assert.equal(
      nextReconnectDelay(),
      1000,
      'backoff must reset to 1000ms after successful summary',
    );
  });

  test('window blur/focus toggles .launcher-unfocused without tearing down active SSE stream', async () => {
    const streams = [];
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        const ctrl = createMockSseResponse(opts.signal);
        streams.push({ signal: opts.signal, ctrl });
        return ctrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.equal(streams.length, 1);

    h.window.dispatchEvent({ type: 'blur' });
    await flushMicrotasks();
    assert.equal(h.document.documentElement.classList.contains('launcher-unfocused'), true);
    assert.equal(streams[0].signal.aborted, false, 'blur must keep SSE stream open');

    h.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();
    assert.equal(h.document.documentElement.classList.contains('launcher-unfocused'), false);
    assert.equal(streams.length, 1, 'focus with unchanged conversation must not reopen SSE stream');
    assert.equal(streams[0].signal.aborted, false);
  });

  test('focus during boot awaiting getWorkspaceUris or syncContext does not fire premature stream or duplicate context', async () => {
    const wsDeferred = createDeferred();
    const ctxDeferred = createDeferred();
    const calls = [];
    const h = createLauncherHarness({
      getWorkspaceUris: () => wsDeferred.promise,
    });
    h.setFetchHandler(async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body || '{}') });
      if (url === '/api/context') {
        return ctxDeferred.promise;
      }
      return createMockSseResponse(opts.signal).response;
    });

    h.start();
    await flushMicrotasks();

    // Focus while getWorkspaceUris() is still pending.
    h.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();
    assert.deepEqual(
      calls,
      [],
      'focus while awaiting getWorkspaceUris must not trigger /api/context or /api/launcher/stream',
    );

    wsDeferred.resolve(['file:///ws/repo']);
    await flushMicrotasks();
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context'],
    );

    // Focus while initial syncContext() is still pending.
    h.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context'],
      'focus while awaiting initial syncContext must not duplicate /api/context or open stream',
    );

    // Resolve initial syncContext() -> opens exactly one stream.
    ctxDeferred.resolve(
      makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] }),
    );
    await flushMicrotasks();
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/stream'],
    );
  });

  test('onWorkspaceChange with identical workspace URIs after conversationId change immediately re-syncs context and resets etag', async () => {
    const calls = [];
    const streams = [];
    const h = createLauncherHarness({
      search: '?conversationId=conv-1&token=tok-1',
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      calls.push({ url, body });
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        const ctrl = createMockSseResponse(opts.signal);
        streams.push({ body, signal: opts.signal, ctrl });
        return ctrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    streams[0].ctrl.pushEvent('summary', {
      etag: 'etag-conv-1',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 2,
      unresolvedCommentCount: 0,
    });
    await flushMicrotasks();

    calls.length = 0;
    h.window.sidecar.conversationId = 'conv-2';
    // Fire onWorkspaceChange with identical URIs WITHOUT firing convCheckTimer.
    h.triggerWorkspaceChange(['file:///ws/repo']);
    await flushMicrotasks();

    assert.equal(
      streams[0].signal.aborted,
      true,
      'previous stream must abort on conversationId change',
    );
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/stream'],
      'must dispatch exactly one /api/context and one stream',
    );
    assert.equal(calls[0].body.conversationId, 'conv-2');
    assert.equal(calls[1].body.conversationId, 'conv-2');
    assert.equal(calls[1].body.lastEtag, undefined, 'etag must reset on conversationId change');
  });

  test('empty-workspace conversation switch invalidates older in-flight syncContext([]) via contextGen without deadlocking focus', async () => {
    const staleCtxDeferred = createDeferred();
    let ctxCalls = 0;
    const streamCalls = [];
    const h = createLauncherHarness({
      search: '?conversationId=conv-1&token=tok-1',
      getWorkspaceUris: async () => [],
    });
    let releaseFirst = false;
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      if (url === '/api/context') {
        ctxCalls += 1;
        if (ctxCalls === 2 && !releaseFirst) {
          return staleCtxDeferred.promise;
        }
        return makeResponse(200, { repos: [] });
      }
      if (url === '/api/launcher/stream') {
        const ctrl = createMockSseResponse(opts.signal);
        streamCalls.push({ body, signal: opts.signal, ctrl });
        return ctrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.equal(ctxCalls, 1);
    assert.equal(streamCalls.length, 1);

    // Trigger a fresh in-flight syncContext([]) via retry.
    h.elements.get('retry-btn').dispatchEvent({ type: 'click' });
    await flushMicrotasks();
    assert.equal(ctxCalls, 2);

    // Switch conversation while workspaceUris is [] and syncContext([]) #2 is still in flight.
    h.window.sidecar.conversationId = 'conv-2';
    h.fireIntervals(1000);
    await flushMicrotasks();
    assert.equal(
      streamCalls.length,
      2,
      'empty-workspace conversation switch opens new stream for conv-2',
    );
    assert.equal(streamCalls[1].body.conversationId, 'conv-2');

    // Now the stale syncContext([]) #2 settles; it MUST be ignored via contextGen AND decrement syncInFlightCount.
    releaseFirst = true;
    staleCtxDeferred.resolve(
      makeResponse(200, { repos: [{ repoRoot: '/stale/repo', name: 'stale', branch: 'old' }] }),
    );
    await flushMicrotasks();
    assert.equal(
      streamCalls.length,
      2,
      'stale in-flight syncContext([]) must NOT reopen a stream with stale context',
    );

    // Drop the conv-2 stream so a subsequent focus event would try to reopen it if syncInFlightCount returned to 0.
    streamCalls[1].ctrl.close();
    await flushMicrotasks();
    h.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();
    assert.equal(
      streamCalls.length,
      3,
      'focus after stale syncContext settles must not be deadlocked by syncInFlightCount',
    );
    assert.equal(streamCalls[2].body.conversationId, 'conv-2');
  });

  test('persistent 403 from stream enforces backoff without 2x back-to-back syncContext amplification', async () => {
    let contextCalls = 0;
    let streamCalls = 0;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url) => {
      if (url === '/api/context') {
        contextCalls += 1;
        // First context succeeds; later re-registrations keep succeeding while stream keeps returning 403.
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCalls += 1;
        return makeResponse(403, { error: 'Workspace not registered' });
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    // Initial boot: context #1 -> stream #1 (403) -> re-register context #2 (sets backoff=1000ms) -> stream #2 (403) -> waits 1000ms.
    assert.equal(contextCalls, 2);
    assert.equal(streamCalls, 2);

    // Advance past 1000ms cooldown and fire reconnect timer.
    // openSummaryStream sees !contextReady and arms backoff=2000ms BEFORE calling syncContext #3.
    h.advanceNow(1000);
    h.fireTimeoutMatching((t) => t.delay !== 600);
    await flushMicrotasks();

    // Must be exactly 1 re-register (context #3) and 1 stream attempt (stream #3), NOT 2x back-to-back (context #4).
    assert.equal(
      contextCalls,
      3,
      'openSummaryStream re-registration must arm backoff before calling syncContext',
    );
    assert.equal(
      streamCalls,
      3,
      'persistent 403 must not trigger 2x back-to-back stream/context bursts',
    );
    const nextDelay = [...h.timers.values()].find(
      (t) => t.type === 'timeout' && t.delay !== 600,
    )?.delay;
    assert.equal(nextDelay, 2000, 'next backoff cooldown must be 2000ms');
  });

  test(': keepalive refreshes lastOk so a transient disconnect after 15s of quiet streaming does not trip STALE_MS', async () => {
    let streamCtrl = null;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();

    streamCtrl.pushEvent('summary', {
      etag: 'e-live-1',
      repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
      activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
      changedFileCount: 3,
      unresolvedCommentCount: 1,
    });
    await flushMicrotasks();

    // Simulate 15s of quiet streaming with a keepalive comment arriving at 15s.
    h.advanceNow(15_000);
    streamCtrl.pushRaw(': keepalive\n\n');
    await flushMicrotasks();

    // 2s after keepalive (17s after last summary), a transient stream error occurs.
    h.advanceNow(2_000);
    streamCtrl.pushEvent('error', { error: 'transient reset' });
    await flushMicrotasks();

    assert.equal(
      h.elements.get('live').classList.contains('stale'),
      false,
      'keepalive must refresh lastOk so transient disconnect does not immediately trip STALE_MS',
    );
    assert.equal(h.elements.get('live-label').textContent, 'Live');
  });

  test('standalone boot without window.sidecar reads workspace and workspaceUri query params via sidecarClient and safely subscribes to onWorkspaceChange', async () => {
    const calls = [];
    let streamCtrl = null;
    const h = createLauncherHarness({
      search:
        '?workspace=file:///ws/repo-a&workspaceUri=file:///ws/repo-b&token=standalone-tok&conversationId=conv-standalone',
      withSidecar: false,
    });
    assert.equal('sidecar' in h.window, false);

    h.setFetchHandler(async (url, opts) => {
      calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body || '{}') });
      if (url === '/api/context') {
        return makeResponse(200, {
          repos: [
            { repoRoot: '/ws/repo-a', name: 'repo-a', branch: 'main' },
            { repoRoot: '/ws/repo-b', name: 'repo-b', branch: 'dev' },
          ],
        });
      }
      if (url === '/api/launcher/stream') {
        streamCtrl = createMockSseResponse(opts.signal);
        return streamCtrl.response;
      }
      return makeResponse(404, {});
    });

    assert.doesNotThrow(() => h.start());
    await flushMicrotasks();

    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/stream'],
    );
    assert.deepEqual(calls[0].body.workspaceUris, ['file:///ws/repo-a', 'file:///ws/repo-b']);
    assert.equal(calls[0].body.conversationId, 'conv-standalone');

    const streamToken =
      calls[1].headers instanceof Headers
        ? calls[1].headers.get('X-Sidecar-Token')
        : calls[1].headers['X-Sidecar-Token'];
    assert.equal(streamToken, 'standalone-tok');
    assert.equal(calls[1].body.repoRoot, '/ws/repo-a');

    streamCtrl.pushEvent('summary', {
      etag: 'e-standalone-1',
      repos: [
        { repoRoot: '/ws/repo-a', name: 'repo-a', branch: 'main' },
        { repoRoot: '/ws/repo-b', name: 'repo-b', branch: 'dev' },
      ],
      activeRepo: { repoRoot: '/ws/repo-a', name: 'repo-a', branch: 'main' },
      changedFileCount: 2,
      unresolvedCommentCount: 1,
    });
    await flushMicrotasks();

    assert.equal(h.elements.get('changed-count').textContent, '2');
    assert.equal(h.elements.get('comment-count').textContent, '1');
    assert.equal(h.elements.get('branch-pill').textContent, 'main');
    assert.equal(h.elements.get('live-label').textContent, 'Live');
  });
});
