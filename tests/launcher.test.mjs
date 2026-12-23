import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    assert.match(js, /clientWidth\s*===\s*0/);
  });
});
