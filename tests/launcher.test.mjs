import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import * as env from '../sidecars/review/lib/env.mjs';
import * as git from '../sidecars/review/lib/git.mjs';
import { createSwarmWatcher } from '../sidecars/review/lib/swarm.mjs';
import { createStateStore } from '../sidecars/review/lib/state.mjs';
import { createReviewRouter } from '../sidecars/review/lib/router.mjs';
import { createStandaloneServer } from '../sidecars/review/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER_DIR = path.resolve(__dirname, '../sidecars/review/launcher');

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

  test('serves /, /launcher.css, and /launcher.js with expected MIME types', async () => {
    const [htmlRes, cssRes, jsRes] = await Promise.all([
      fetch(`${baseUrl}/`),
      fetch(`${baseUrl}/launcher.css`),
      fetch(`${baseUrl}/launcher.js`),
    ]);

    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/i);

    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/i);

    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /application\/javascript/i);
  });

  test('index.html loads classic /preload.js before launcher.js and includes skeleton/header hooks', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();

    const preloadIdx = html.indexOf('<script src="/preload.js"></script>');
    const launcherIdx = html.indexOf('launcher.js');

    assert.notEqual(preloadIdx, -1, 'expected classic <script src="/preload.js"></script>');
    assert.notEqual(launcherIdx, -1, 'expected launcher.js script tag');
    assert.ok(preloadIdx < launcherIdx, 'preload.js must load before launcher.js');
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

  test('launcher.css defines host tokens, dark theme, !important body overrides, and reduced motion', async () => {
    const res = await fetch(`${baseUrl}/launcher.css`);
    assert.equal(res.status, 200);
    const css = await res.text();

    assert.match(css, /--ui-bg\s*:\s*var\(--background/);
    assert.match(css, /--ui-error\s*:\s*var\(--error/);
    assert.match(css, /:root\[data-theme="dark"\]/);
    assert.match(css, /body\s*\{[^}]*font-family:[^;]*!important/s);
    assert.match(css, /body\s*\{[^}]*background:[^;]*!important/s);
    assert.match(css, /body\s*\{[^}]*color:[^;]*!important/s);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /\.live\.stale/);
  });

  test('launcher.js uses safe DOM APIs, POST bridge endpoints, and 0x0-aware polling', async () => {
    const res = await fetch(`${baseUrl}/launcher.js`);
    assert.equal(res.status, 200);
    const js = await res.text();

    assert.doesNotMatch(js, /\.innerHTML\b/, 'launcher.js must not assign innerHTML');
    assert.match(js, /\/api\/context/);
    assert.match(js, /\/api\/launcher\/summary/);
    assert.match(js, /\/api\/launcher\/open-url/);
    assert.match(js, /openExternal/);
    assert.match(js, /syncScheme/);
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
    async text() {
      return text;
    },
  };
}

function createLauncherHarness({
  search = '?conversationId=conv-1&token=tok-1',
  innerWidth = 360,
  innerHeight = 600,
  hidden = false,
  sidecarFetch = null,
  getWorkspaceUris = async () => ['file:///repo-a'],
  onWorkspaceChange = null,
  openExternal = null,
} = {}) {
  const launcherCode = fs.readFileSync(path.join(LAUNCHER_DIR, 'launcher.js'), 'utf8');
  const elements = new Map();
  const ids = [
    'app', 'loading', 'shell', 'header', 'live', 'live-label',
    'error-banner', 'error-message', 'retry-btn', 'empty-view',
    'empty-retry-btn', 'active-view', 'repo-name', 'repo-select-wrap',
    'repo-select', 'branch-pill', 'swarm-title', 'changed-count',
    'changed-label', 'comment-count', 'comment-label', 'badges-row',
    'swarm-pill', 'swarm-pill-text', 'round-badge', 'open-btn',
    'open-btn-label', 'action-error',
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

  const sidecar = {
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
  };
  if (sidecarFetch !== false) {
    sidecar.fetch = sidecarFetch || ((url, opts) => fetchHandler(url, opts));
  }

  const windowObj = {
    location: { search },
    innerWidth,
    innerHeight,
    sidecar,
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
    triggerWorkspaceChange(uris) {
      if (workspaceHandler) workspaceHandler(uris);
    },
    start() {
      vm.runInNewContext(launcherCode, sandbox, { filename: 'launcher.js' });
    },
  };
}

describe('launcher.js behavioral contract (node:vm)', () => {
  test('repo-select switch while summary is in-flight drops stale response and open-btn sends selectedRepoRoot', async () => {
    const repoA = '/ws/repo-a';
    const repoB = '/ws/repo-b';
    const repos = [
      { repoRoot: repoA, name: 'repo-a', branch: 'main' },
      { repoRoot: repoB, name: 'repo-b', branch: 'feat' },
    ];
    const openCalls = [];
    const deferredSummaryB = createDeferred();
    let staleSummaryResolve = null;
    let summaryCallCount = 0;

    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo-a', 'file:///ws/repo-b'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      if (url === '/api/context') {
        return makeResponse(200, { repos });
      }
      if (url === '/api/launcher/summary') {
        summaryCallCount += 1;
        if (summaryCallCount === 1) {
          return makeResponse(200, {
            etag: 'etag-a-1',
            repos,
            activeRepo: repos[0],
            changedFileCount: 2,
            unresolvedCommentCount: 1,
          });
        }
        if (summaryCallCount === 2 && body.repoRoot === repoA) {
          return new Promise((resolve) => {
            staleSummaryResolve = resolve;
          });
        }
        if (body.repoRoot === repoB) {
          return deferredSummaryB.promise;
        }
      }
      if (url === '/api/launcher/open-url') {
        openCalls.push(body);
        return makeResponse(200, { url: 'http://127.0.0.1:4321/review?repo=b' });
      }
      return makeResponse(404, { error: `unexpected ${url}` });
    });

    h.start();
    await flushMicrotasks();

    assert.equal(h.elements.get('repo-select').value, repoA);

    // Kick off an in-flight poll for repo-a.
    const pollDelay = h.fireNextTimeout();
    assert.equal(pollDelay, 1500, 'active repo should use 1500ms polling cadence');
    await flushMicrotasks();
    assert.equal(typeof staleSummaryResolve, 'function', 'expected in-flight summary request for repo-a');

    // User switches to repo-b while repo-a request is still in-flight.
    const repoSelect = h.elements.get('repo-select');
    repoSelect.value = repoB;
    repoSelect.dispatchEvent({ type: 'change' });
    await flushMicrotasks();

    // Immediately click Open Review before repo-b summary resolves.
    h.elements.get('open-btn').dispatchEvent({ type: 'click' });
    await flushMicrotasks();
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].repoRoot, repoB, 'open-btn must send newly selected repoRoot immediately');
    assert.equal(h.window.openCalls.length, 1, 'fallback popup must open synchronously');
    assert.equal(h.window.openCalls[0].features, undefined, 'must not pass noopener,noreferrer so popup handle is retained');
    assert.equal(h.window.openCalls[0].popup.opener, null, 'must sever popup.opener immediately');
    assert.equal(h.window.openCalls[0].popup.location.href, 'http://127.0.0.1:4321/review?repo=b');

    // Stale repo-a response arrives late and must be discarded.
    staleSummaryResolve(
      makeResponse(200, {
        etag: 'etag-a-stale',
        repos,
        activeRepo: repos[0],
        changedFileCount: 99,
        unresolvedCommentCount: 99,
      }),
    );
    await flushMicrotasks();
    assert.notEqual(h.elements.get('changed-count').textContent, '99', 'stale response must not overwrite UI');

    // Now repo-b response arrives and renders cleanly.
    deferredSummaryB.resolve(
      makeResponse(200, {
        etag: 'etag-b-1',
        repos,
        activeRepo: repos[1],
        changedFileCount: 5,
        unresolvedCommentCount: 0,
      }),
    );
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
      return makeResponse(200, {
        etag: 'e1',
        repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
        activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
        changedFileCount: 1,
        unresolvedCommentCount: 0,
      });
    });

    h.start();
    await flushMicrotasks();
    assert.equal(subscribedBeforeCtxDone, false, 'must not subscribe onWorkspaceChange before getWorkspaceUris');

    wsDeferred.resolve(['file:///ws/repo']);
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/context');
    assert.equal(subscribedBeforeCtxDone, false, 'must not subscribe onWorkspaceChange before initial syncContext resolves');

    ctxDone = true;
    ctxDeferred.resolve(makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] }));
    await flushMicrotasks();
    assert.equal(subscribedBeforeCtxDone, false);
    assert.equal(calls[1].url, '/api/launcher/summary');
  });

  test('HTTP 403 from summary auto-re-registers context and recovers', async () => {
    let contextCalls = 0;
    let summaryCalls = 0;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url) => {
      if (url === '/api/context') {
        contextCalls += 1;
        return makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] });
      }
      if (url === '/api/launcher/summary') {
        summaryCalls += 1;
        if (summaryCalls === 2) {
          return makeResponse(403, { error: 'Workspace not registered' });
        }
        return makeResponse(200, {
          etag: `e-${summaryCalls}`,
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
          activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
          changedFileCount: 3,
          unresolvedCommentCount: 0,
        });
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.equal(contextCalls, 1);
    assert.equal(summaryCalls, 1);

    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(contextCalls, 2, '403 from summary must trigger automatic POST /api/context re-registration');
    assert.equal(summaryCalls, 3, 'successful re-registration must poll summary again and recover');
    assert.equal(h.elements.get('error-banner').classList.contains('hidden'), true);
    assert.equal(h.elements.get('changed-count').textContent, '3');
  });

  test('conversationId change resets etag and re-syncs context without racing summary', async () => {
    const calls = [];
    const h = createLauncherHarness({
      search: '?conversationId=conv-1&token=tok-1',
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      calls.push({ url, body });
      if (url === '/api/context') {
        return makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] });
      }
      if (url === '/api/launcher/summary') {
        return makeResponse(200, {
          etag: `etag-${body.conversationId}`,
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
          activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
          changedFileCount: 1,
          unresolvedCommentCount: 0,
        });
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/summary'],
      'boot must not double-sync context on first poll',
    );
    assert.equal(calls[1].body.etag, '');

    calls.length = 0;
    h.window.sidecar.conversationId = 'conv-2';
    h.fireNextTimeout();
    await flushMicrotasks();

    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/context', '/api/launcher/summary'],
      'conversation switch must re-sync /api/context before polling /api/launcher/summary',
    );
    assert.equal(calls[0].body.conversationId, 'conv-2');
    assert.equal(calls[1].body.conversationId, 'conv-2');
    assert.equal(calls[1].body.etag, '', 'etag must be reset on conversation switch');
  });

  test('height-only innerHeight collapse switches to 60000ms keepalive and resize restore immediately resumes', async () => {
    let summaryCalls = 0;
    const h = createLauncherHarness({
      innerWidth: 360,
      innerHeight: 600,
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url) => {
      if (url === '/api/context') {
        return makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] });
      }
      if (url === '/api/launcher/summary') {
        summaryCalls += 1;
        return makeResponse(200, {
          etag: `e-${summaryCalls}`,
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
          activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
          changedFileCount: summaryCalls,
          unresolvedCommentCount: 0,
        });
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.equal(summaryCalls, 1);

    // Height-only collapse (width stays non-zero).
    h.window.innerHeight = 0;
    h.window.dispatchEvent({ type: 'resize' });
    h.flushRaf();
    await flushMicrotasks();

    const hiddenDelay = [...h.timers.values()].find((t) => t.type === 'timeout')?.delay;
    assert.equal(hiddenDelay, 60000, 'hidden pane should use 60000ms keepalive cadence');
    assert.equal(summaryCalls, 1, 'must not poll immediately when hidden');

    // Restore height via resize event.
    h.window.innerHeight = 200;
    h.window.dispatchEvent({ type: 'resize' });
    h.flushRaf();
    await flushMicrotasks();
    assert.equal(summaryCalls, 2, 'restoring height via resize must immediately resume polling');
  });

  test('renders "Awaiting reply" badge when openRound.status is awaiting_reply', async () => {
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url) => {
      if (url === '/api/context') {
        return makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] });
      }
      if (url === '/api/launcher/summary') {
        return makeResponse(200, {
          etag: 'e-await',
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
          activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
          changedFileCount: 1,
          unresolvedCommentCount: 2,
          openRound: { roundId: 'round-3', index: 3, status: 'awaiting_reply', mode: 'send' },
        });
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();
    assert.equal(h.elements.get('round-badge').textContent, 'Round 3 · Awaiting reply');
    assert.equal(h.elements.get('round-badge').classList.contains('hidden'), false);
  });

  test('consecutive unchanged: true active-repo polls step up delay (1500 -> 3000 -> 6000) and reset on unchanged: false', async () => {
    let summaryCalls = 0;
    let returnUnchanged = true;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url) => {
      if (url === '/api/context') {
        return makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] });
      }
      if (url === '/api/launcher/summary') {
        summaryCalls += 1;
        if (summaryCalls === 1) {
          return makeResponse(200, {
            etag: 'e-1',
            repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
            activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
            changedFileCount: 1,
            unresolvedCommentCount: 0,
          });
        }
        if (returnUnchanged) {
          return makeResponse(200, { unchanged: true });
        }
        return makeResponse(200, {
          etag: `e-${summaryCalls}`,
          unchanged: false,
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
          activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
          changedFileCount: 2,
          unresolvedCommentCount: 0,
        });
      }
      return makeResponse(404, {});
    });

    const nextDelay = () => [...h.timers.values()].find((t) => t.type === 'timeout' && t.delay !== 600)?.delay;

    h.start();
    await flushMicrotasks();
    assert.equal(nextDelay(), 1500, 'initial active delay should be 1500ms');

    // unchanged #1 -> 1500ms
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 1500);

    // unchanged #2 -> 1500ms
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 1500);

    // unchanged #3 -> 3000ms
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 3000, '3 consecutive unchanged polls should step delay up to 3000ms');

    // unchanged #4 -> 3000ms
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 3000);

    // unchanged #5 -> 3000ms
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 3000);

    // unchanged #6 -> 6000ms
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 6000, '6 consecutive unchanged polls should step delay up to 6000ms');

    // Next poll returns unchanged: false -> resets back to 1500ms
    returnUnchanged = false;
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 1500, 'unchanged: false must reset polling delay back to 1500ms');
  });

  test('non-403 errors apply exponential backoff (3000, 6000, 12000, 24000, 30000 cap)', async () => {
    let summaryCalls = 0;
    let shouldFail = false;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url) => {
      if (url === '/api/context') {
        return makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] });
      }
      if (url === '/api/launcher/summary') {
        summaryCalls += 1;
        if (shouldFail) {
          return makeResponse(500, { error: 'Internal Server Error' });
        }
        return makeResponse(200, {
          etag: `e-${summaryCalls}`,
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
          activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
          changedFileCount: 1,
          unresolvedCommentCount: 0,
        });
      }
      return makeResponse(404, {});
    });

    const nextDelay = () => [...h.timers.values()].find((t) => t.type === 'timeout' && t.delay !== 600)?.delay;

    h.start();
    await flushMicrotasks();
    assert.equal(nextDelay(), 1500);

    shouldFail = true;
    const expectedDelays = [3000, 6000, 12000, 24000, 30000, 30000];
    for (const expected of expectedDelays) {
      h.fireNextTimeout();
      await flushMicrotasks();
      assert.equal(nextDelay(), expected, `expected exponential backoff delay ${expected}ms`);
    }

    // Recovery resets errorStreak back to 0 -> 1500ms
    shouldFail = false;
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.equal(nextDelay(), 1500, 'successful poll must reset error backoff to 1500ms');
  });

  test('window blur switches active cadence to 10000ms and focus triggers immediate refresh back to 1500ms', async () => {
    let summaryCalls = 0;
    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo'],
    });
    h.setFetchHandler(async (url) => {
      if (url === '/api/context') {
        return makeResponse(200, { repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }] });
      }
      if (url === '/api/launcher/summary') {
        summaryCalls += 1;
        return makeResponse(200, {
          etag: `e-${summaryCalls}`,
          repos: [{ repoRoot: '/ws/repo', name: 'repo', branch: 'main' }],
          activeRepo: { repoRoot: '/ws/repo', name: 'repo', branch: 'main' },
          changedFileCount: summaryCalls,
          unresolvedCommentCount: 0,
        });
      }
      return makeResponse(404, {});
    });

    const nextDelay = () => [...h.timers.values()].find((t) => t.type === 'timeout' && t.delay !== 600)?.delay;

    h.start();
    await flushMicrotasks();
    assert.equal(summaryCalls, 1);
    assert.equal(nextDelay(), 1500);

    h.window.dispatchEvent({ type: 'blur' });
    await flushMicrotasks();
    assert.equal(nextDelay(), 10000, 'window blur must reschedule pending timer to 10000ms');
    assert.equal(h.document.documentElement.classList.contains('launcher-unfocused'), true);

    h.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();
    assert.equal(summaryCalls, 2, 'window focus must trigger immediate refresh');
    assert.equal(nextDelay(), 1500, 'window focus must reset cadence to 1500ms');
    assert.equal(h.document.documentElement.classList.contains('launcher-unfocused'), false);
  });

  test('force: true poll aborts in-flight /api/launcher/summary fetch via AbortController', async () => {
    const repoA = '/ws/repo-a';
    const repoB = '/ws/repo-b';
    const repos = [
      { repoRoot: repoA, name: 'repo-a', branch: 'main' },
      { repoRoot: repoB, name: 'repo-b', branch: 'feat' },
    ];
    let inFlightSignal = null;
    let inFlightAbortEvents = 0;
    let secondSignal = null;
    let summaryCalls = 0;

    const h = createLauncherHarness({
      getWorkspaceUris: async () => ['file:///ws/repo-a', 'file:///ws/repo-b'],
    });
    h.setFetchHandler(async (url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      if (url === '/api/context') {
        return makeResponse(200, { repos });
      }
      if (url === '/api/launcher/summary') {
        summaryCalls += 1;
        if (summaryCalls === 1) {
          return makeResponse(200, {
            etag: 'e-1',
            repos,
            activeRepo: repos[0],
            changedFileCount: 1,
            unresolvedCommentCount: 0,
          });
        }
        if (summaryCalls === 2) {
          inFlightSignal = opts.signal;
          if (inFlightSignal) {
            inFlightSignal.addEventListener('abort', () => {
              inFlightAbortEvents += 1;
            });
          }
          return new Promise((_resolve, reject) => {
            if (inFlightSignal) {
              inFlightSignal.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              });
            }
          });
        }
        secondSignal = opts.signal;
        return makeResponse(200, {
          etag: 'e-b-1',
          repos,
          activeRepo: repos[1],
          changedFileCount: 4,
          unresolvedCommentCount: 0,
        });
      }
      return makeResponse(404, {});
    });

    h.start();
    await flushMicrotasks();

    // Start in-flight summary poll for repo-a.
    h.fireNextTimeout();
    await flushMicrotasks();
    assert.ok(inFlightSignal, 'expected AbortSignal to be passed to fetch');
    assert.equal(inFlightSignal.aborted, false);

    // Switching repo calls pollSummary({ force: true }) which must abort the in-flight fetch.
    const repoSelect = h.elements.get('repo-select');
    repoSelect.value = repoB;
    repoSelect.dispatchEvent({ type: 'change' });
    await flushMicrotasks();

    assert.equal(inFlightSignal.aborted, true, 'in-flight summary fetch must be aborted on force: true');
    assert.equal(inFlightAbortEvents, 1);
    assert.ok(secondSignal, 'forced poll must pass its own AbortSignal');
    assert.equal(secondSignal.aborted, false);
    assert.equal(h.elements.get('changed-count').textContent, '4');
    assert.equal(h.elements.get('error-banner').classList.contains('hidden'), true);
  });
});
