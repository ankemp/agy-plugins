import crypto from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as env from './lib/env.mjs';
import * as git from './lib/git.mjs';
import { createSwarmWatcher } from './lib/swarm.mjs';
import { createStateStore } from './lib/state.mjs';
import { createAgentClient } from './lib/agent.mjs';
import { createReviewRouter } from './lib/router.mjs';

const BIND_HOST = '127.0.0.1';
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function buildMockPreloadJs(uiToken = '') {
  const tokenLiteral = JSON.stringify(uiToken);
  return `(() => {
  const params = new URLSearchParams(window.location.search);
  const embeddedToken = ${tokenLiteral};
  const activeToken = params.get('token') || embeddedToken || '';
  const listeners = new Set();
  window.sidecar = {
    conversationId: params.get('conversationId') || '',
    async fetch(url, options = {}) {
      const headers = new Headers(options.headers || {});
      if (activeToken && !headers.has('X-Sidecar-Token')) {
        headers.set('X-Sidecar-Token', activeToken);
      }
      headers.set('Content-Type', 'application/json');
      return fetch(url, { ...options, headers });
    },
    async getWorkspaceUris() {
      return [];
    },
    onWorkspaceChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    ui: {
      openExternal(url) {
        window.open(url, '_blank', 'noopener,noreferrer');
      },
      toggleConversation() {},
      toggleAuxPane() {},
      addArtifactComment() {},
    },
    auth: {
      requestCredentialRefresh() {},
    },
  };
})();
`;
}

function isTokenValid(req, url, uiToken) {
  if (!uiToken) return true;
  const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
  return provided === uiToken;
}

function sendDescriptor(res, desc) {
  const status = desc.status || 200;
  const headers = { 'Content-Type': desc.contentType, ...(desc.headers || {}) };
  const body = Buffer.isBuffer(desc.body) ? desc.body : String(desc.body ?? '');
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * Starts a loopback-only HTTP server serving static assets, mock `/preload.js`,
 * and token-authenticated POST API routes from `router`.
 *
 * @param {{
 *   router: { staticRoutes: Map<string, Function>, postRoutes: Map<string, Function> },
 *   uiToken?: string,
 *   port?: number,
 * }} options
 * @returns {Promise<import('node:http').Server>}
 */
export function createStandaloneServer({ router, uiToken = '', port = 0 }) {
  const mockPreloadJs = buildMockPreloadJs(uiToken);

  const server = createServer((req, res) => {
    const hostPort = server.address()?.port ?? port;
    const url = new URL(req.url || '/', `http://${BIND_HOST}:${hostPort}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(mockPreloadJs);
      return;
    }

    if (router.postRoutes.has(pathname) && method !== 'POST') {
      if (!isTokenValid(req, url, uiToken)) {
        // GET on POST-only API paths must return 405 without leaking data.
        if (method === 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method Not Allowed' }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    if (method !== 'GET' && !isTokenValid(req, url, uiToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (method === 'GET' && router.staticRoutes.has(pathname)) {
      try {
        const desc = router.staticRoutes.get(pathname)();
        sendDescriptor(res, desc);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err?.message || 'Internal server error');
      }
      return;
    }

    if (method === 'POST' && router.postRoutes.has(pathname)) {
      const chunks = [];
      let totalBytes = 0;
      let aborted = false;

      req.on('error', () => {
        if (aborted) return;
        aborted = true;
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Request stream error' }));
        }
      });

      req.on('data', (chunk) => {
        if (aborted) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_REQUEST_BODY_BYTES) {
          aborted = true;
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Payload too large' }));
          req.destroy();
          return;
        }
        chunks.push(buf);
      });

      req.on('end', async () => {
        if (aborted) return;
        const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
        let data = {};
        for (const [key, value] of url.searchParams.entries()) {
          if (key.toLowerCase() !== 'token') {
            data[key] = value;
          }
        }
        if (body.length > 0) {
          try {
            const parsed = JSON.parse(body);
            if (parsed && typeof parsed === 'object') {
              Object.assign(data, parsed);
            }
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON body' }));
            return;
          }
        }
        try {
          const result = await router.postRoutes.get(pathname)(data);
          sendDescriptor(res, result);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'Internal server error' }));
        }
      });
      return;
    }

    if (router.staticRoutes.has(pathname) && method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

async function startMain() {
  const appDataDir = env.resolveAppDataDir(process.env);
  const dataDir = env.resolveDataDir(process.env);
  const swarm = createSwarmWatcher({ appDataDir });
  const state = createStateStore(dataDir);
  const launcherDir = path.join(__dirname, 'launcher');
  const distDir = path.join(__dirname, 'dist');

  const hasSidecarEnv = Boolean(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
      process.env.ANTIGRAVITY_LS_ADDRESS &&
      process.env.ANTIGRAVITY_CSRF_TOKEN,
  );

  if (hasSidecarEnv) {
    const { SidecarApp, Response } = await import('sidecar_sdk');
    const app = new SidecarApp();
    const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
    const agent = createAgentClient({ fallbackProjectId: app.config.projectId });
    let boundPort = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT, 10);

    const router = createReviewRouter({
      env,
      git,
      swarm,
      state,
      agent,
      getPort: () => boundPort,
      uiToken,
      launcherDir,
      distDir,
      dataDir,
    });

    for (const [route, handler] of router.staticRoutes.entries()) {
      const isHtml = route === '/' || route === '/review' || route === '/review/' || route.endsWith('.html');
      if (isHtml) {
        app.page(route, () => {
          try {
            const desc = handler();
            return new Response(desc.body, {
              status: desc.status,
              contentType: desc.contentType,
              headers: desc.headers,
            });
          } catch (err) {
            return new Response(err?.message || 'Internal server error', {
              status: 500,
              contentType: 'text/plain; charset=utf-8',
            });
          }
        });
      } else {
        app.api(
          route,
          () => {
            const desc = handler();
            return new Response(desc.body, {
              status: desc.status,
              contentType: desc.contentType,
              headers: desc.headers,
            });
          },
          'GET',
        );
      }
    }

    for (const [route, handler] of router.postRoutes.entries()) {
      app.api(
        route,
        async (data) => {
          const result = await handler(data);
          return new Response(result.body, {
            status: result.status,
            contentType: result.contentType,
            headers: result.headers,
          });
        },
        'POST',
      );
    }

    const server = await app.run();
    const actualPort = server?.address?.()?.port;
    if (typeof actualPort === 'number') {
      boundPort = actualPort;
    }
    return;
  }

  const port = Number.parseInt(process.env.PORT || '4173', 10);
  const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || crypto.randomBytes(16).toString('hex');
  const agent = createAgentClient({ fallbackProjectId: process.env.ANTIGRAVITY_PROJECT_ID || '' });
  let boundPort = port;

  const router = createReviewRouter({
    env,
    git,
    swarm,
    state,
    agent,
    getPort: () => boundPort,
    uiToken,
    launcherDir,
    distDir,
    dataDir,
  });

  const server = await createStandaloneServer({ router, uiToken, port });
  boundPort = server.address().port;
  console.log(`[review-sidecar] standalone listening on http://${BIND_HOST}:${boundPort}`);
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(env.tryRealpath(process.argv[1]) ?? path.resolve(process.argv[1])).href;

if (isMainModule) {
  startMain().catch((err) => {
    console.error('[review-sidecar] failed to start:', err);
    process.exit(1);
  });
}
