import crypto from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import * as env from './lib/env.mjs';
import * as git from './lib/git.mjs';
import { createSwarmWatcher } from './lib/swarm.mjs';
import { createStateStore } from './lib/state.mjs';
import { createAgentClient } from './lib/agent.mjs';
import { createReviewRouter } from './lib/router.mjs';

const BIND_HOST = '127.0.0.1';
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
const MIN_JSON_GZIP_BYTES = 4096;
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
  const rawProvided = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
  const provided = Array.isArray(rawProvided) ? rawProvided[0] || '' : String(rawProvided);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(String(uiToken), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function acceptsGzip(req) {
  if (!req || !req.headers) return false;
  const header = String(req.headers['accept-encoding'] || '');
  return /\bgzip\b/i.test(header);
}

function sendDescriptor(res, desc, req) {
  const status = desc.status || 200;
  const headers = { 'Content-Type': desc.contentType, ...(desc.headers || {}) };
  const canGzip = acceptsGzip(req);

  if (canGzip && desc.gzipBody) {
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = headers.Vary ? `${headers.Vary}, Accept-Encoding` : 'Accept-Encoding';
    res.writeHead(status, headers);
    res.end(desc.gzipBody);
    return;
  }

  const rawBuf = Buffer.isBuffer(desc.body)
    ? desc.body
    : Buffer.from(String(desc.body ?? ''), 'utf8');
  const isJson = typeof desc.contentType === 'string' && desc.contentType.includes('application/json');
  if (canGzip && isJson && rawBuf.length >= MIN_JSON_GZIP_BYTES) {
    const gz = zlib.gzipSync(rawBuf);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = headers.Vary ? `${headers.Vary}, Accept-Encoding` : 'Accept-Encoding';
    res.writeHead(status, headers);
    res.end(gz);
    return;
  }

  res.writeHead(status, headers);
  res.end(rawBuf);
}

function readJsonRequestBody(req, res, url, onReady) {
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

  req.on('end', () => {
    if (aborted) return;
    const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
    const data = {};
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
    onReady(data);
  });
}

/**
 * Attaches the review router's HTTP handler (static pre-gzipped assets,
 * authenticated POST API routes, SSE stream routes with `res.on('close')`
 * disconnect abort, and fallback delegation) to an `http.Server`.
 *
 * Wraps `server.close` so `router.close?.()` runs before draining connections.
 *
 * @param {import('node:http').Server} server
 * @param {{
 *   router: {
 *     staticRoutes: Map<string, Function>,
 *     postRoutes: Map<string, Function>,
 *     streamRoutes?: Map<string, Function>,
 *     close?: () => void,
 *   },
 *   uiToken?: string,
 *   fallbackHandler?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
 * }} options
 */
export function attachRouterHttpHandler(server, { router, uiToken = '', fallbackHandler }) {
  const originalClose = typeof server.close === 'function' ? server.close.bind(server) : null;
  if (originalClose) {
    server.close = (cb) => {
      try {
        router.close?.();
      } catch {
        // Ignore teardown errors so server.close still proceeds.
      }
      return originalClose(cb);
    };
  }

  server.on('request', (req, res) => {
    const hostPort = server.address?.()?.port ?? 0;
    const url = new URL(req.url || '/', `http://${BIND_HOST}:${hostPort}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const isStreamRoute = Boolean(router.streamRoutes?.has(pathname));
    const isPostRoute = router.postRoutes.has(pathname);

    // 1. GET on POST-only or SSE stream routes returns 405 without leaking data.
    if ((isStreamRoute || isPostRoute) && method === 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    // 2. Global non-GET auth guard (matches sidecar-bridge.md §2).
    if (method !== 'GET' && !isTokenValid(req, url, uiToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    // 3. Authorized non-POST on POST/stream routes returns 405.
    if ((isStreamRoute || isPostRoute) && method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    // 4. POST stream or JSON API routes.
    if (isStreamRoute || isPostRoute) {
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          controller.abort();
        }
      });

      readJsonRequestBody(req, res, url, async (data) => {
        if (res.destroyed || res.closed) {
          controller.abort();
        }

        if (isStreamRoute) {
          let streamStarted = false;
          const startStream = () => {
            if (streamStarted || res.headersSent) return;
            streamStarted = true;
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            });
            res.flushHeaders();
          };
          try {
            await router.streamRoutes.get(pathname)(data, {
              req,
              res,
              signal: controller.signal,
              startStream,
            });
          } catch (err) {
            if (!res.headersSent) {
              const status =
                typeof err?.status === 'number'
                  ? err.status
                  : err?.code === 'INVALID_REF' || err?.code === 'EINVAL'
                    ? 400
                    : err?.code === 'EACCES_PATH'
                      ? 403
                      : err?.code === 'ENOENT'
                        ? 404
                        : 500;
              res.writeHead(status, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err?.message || 'Internal server error' }));
            } else if (!res.writableEnded) {
              res.end();
            }
          }
          return;
        }

        try {
          const result = await router.postRoutes.get(pathname)(data, { signal: controller.signal });
          if (!res.writableEnded) {
            sendDescriptor(res, result, req);
          }
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err?.message || 'Internal server error' }));
          } else if (!res.writableEnded) {
            res.end();
          }
        }
      });
      return;
    }

    // 5. Static routes (GET only; authorized non-GET returns 405).
    if (router.staticRoutes.has(pathname)) {
      if (method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
      }
      try {
        const desc = router.staticRoutes.get(pathname)();
        sendDescriptor(res, desc, req);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err?.message || 'Internal server error');
      }
      return;
    }

    // 6. Delegate everything else (e.g. /preload.js, /_sidecar/*) to fallback.
    if (typeof fallbackHandler === 'function') {
      fallbackHandler(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });
}

/**
 * Starts a loopback-only HTTP server serving static assets, mock `/preload.js`,
 * token-authenticated POST API routes, and SSE streams from `router`.
 *
 * @param {{
 *   router: {
 *     staticRoutes: Map<string, Function>,
 *     postRoutes: Map<string, Function>,
 *     streamRoutes?: Map<string, Function>,
 *     close?: () => void,
 *   },
 *   uiToken?: string,
 *   port?: number,
 * }} options
 * @returns {Promise<import('node:http').Server>}
 */
export function createStandaloneServer({ router, uiToken = '', port = 0 }) {
  const mockPreloadJs = buildMockPreloadJs(uiToken);
  const server = createServer();

  attachRouterHttpHandler(server, {
    router,
    uiToken,
    fallbackHandler: (req, res) => {
      const hostPort = server.address()?.port ?? port;
      const url = new URL(req.url || '/', `http://${BIND_HOST}:${hostPort}`);
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'GET' && url.pathname === '/preload.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(mockPreloadJs);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    },
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function wireShutdownSignals(router, server) {
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      router.close?.();
    } catch {
      // ignore
    }
    if (server && typeof server.close === 'function') {
      server.close(() => process.exit(0));
    } else {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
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
    const { SidecarApp } = await import('sidecar_sdk');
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

    const server = await app.run();
    const [sdkHandler] = server.listeners('request');
    server.removeAllListeners('request');
    attachRouterHttpHandler(server, {
      router,
      uiToken,
      fallbackHandler: sdkHandler,
    });
    const actualPort = server?.address?.()?.port;
    if (typeof actualPort === 'number') {
      boundPort = actualPort;
    }
    wireShutdownSignals(router, server);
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
  wireShutdownSignals(router, server);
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
