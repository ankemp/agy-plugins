import crypto from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  attachHttpRouter,
  createMockPreloadScript,
  hasJsonContentType,
  hasSidecarEnv as hasHostSidecarEnv,
  isAllowedLoopbackRequest,
  isDirectExecution,
  isTokenValid,
  readRequestBody,
  resolveServerPort,
  sendGzippableResponse,
} from '@agy/sidecar-server';

import * as env from './lib/env.mjs';
import * as git from './lib/git.mjs';
import { createSwarmWatcher } from './lib/swarm.mjs';
import { createStateStore } from './lib/state.mjs';
import { createPreferencesStore } from './lib/preferences.mjs';
import { createAgentClient } from './lib/agent.mjs';
import { createReviewRouter, errorToResponse } from './lib/router.mjs';

const BIND_HOST = '127.0.0.1';
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
const MIN_JSON_GZIP_BYTES = 4096;
const __dirname = import.meta.dirname;

function assertNonEmptyUiToken(uiToken, caller) {
  if (typeof uiToken !== 'string' || uiToken.length === 0) {
    throw new Error(`${caller} requires a non-empty uiToken`);
  }
}

function sendDescriptor(res, desc, req) {
  sendGzippableResponse(req, res, {
    statusCode: desc.status || 200,
    headers: { 'Content-Type': desc.contentType, ...(desc.headers || {}) },
    body: Buffer.isBuffer(desc.body) ? desc.body : Buffer.from(String(desc.body ?? ''), 'utf8'),
    gzipBody: desc.gzipBody || null,
    minGzipBytes: MIN_JSON_GZIP_BYTES,
  });
}

async function readJsonRequestBody(req, res, url, onReady) {
  let body;
  try {
    body = await readRequestBody(req, { maxBytes: MAX_REQUEST_BODY_BYTES });
  } catch (err) {
    if (res.headersSent) return;
    if (err?.statusCode === 413) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Payload too large' }));
      req.destroy();
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Request stream error' }));
    return;
  }

  const data = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() !== 'token') {
      data[key] = value;
    }
  }
  if (body.length > 0) {
    if (!hasJsonContentType(req)) {
      res.writeHead(415, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unsupported Media Type: expected application/json' }));
      return;
    }
    try {
      const parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'JSON body must be an object' }));
        return;
      }
      Object.assign(data, parsed);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }
  }
  onReady(data);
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
 *     resolveStaticRoute?: (pathname: string) => Function | undefined,
 *     postRoutes: Map<string, Function>,
 *     streamRoutes?: Map<string, Function>,
 *     close?: () => void,
 *   },
 *   uiToken?: string,
 *   port?: number,
 *   enforceLoopbackGuard?: boolean,
 *   fallbackHandler?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
 * }} options
 */
export function attachRouterHttpHandler(
  server,
  { router, uiToken = '', port = 0, enforceLoopbackGuard = true, fallbackHandler },
) {
  return attachHttpRouter(server, {
    fallbackHandler,
    onClose: () => router.close?.(),
    handler: (req, res, resolvedFallback) => {
      const hostPort = resolveServerPort(server, req, port);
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

      // 2. Global non-GET Host / Origin / Sec-Fetch-Site CSRF (standalone) and token auth guard.
      if (method !== 'GET') {
        if (enforceLoopbackGuard && !isAllowedLoopbackRequest(req, hostPort)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }
        const isPluginRoute = isStreamRoute || isPostRoute;
        if (!isTokenValid(req, url, uiToken, { allowQuery: !isPluginRoute })) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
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
            try {
              await router.streamRoutes.get(pathname)(data, {
                req,
                res,
                signal: controller.signal,
              });
            } catch (err) {
              if (!res.headersSent) {
                sendDescriptor(res, errorToResponse(err), req);
              } else if (!res.writableEnded) {
                res.end();
              }
            }
            return;
          }

          try {
            const result = await router.postRoutes.get(pathname)(data, {
              signal: controller.signal,
            });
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
      const staticHandler = router.resolveStaticRoute
        ? router.resolveStaticRoute(pathname)
        : router.staticRoutes.get(pathname);
      if (staticHandler) {
        if (method !== 'GET') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method Not Allowed' }));
          return;
        }
        try {
          const desc = staticHandler();
          sendDescriptor(res, desc, req);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(err?.message || 'Internal server error');
        }
        return;
      }

      // 6. Delegate everything else (e.g. /preload.js, /_sidecar/*) to fallback.
      if (typeof resolvedFallback === 'function') {
        resolvedFallback(req, res);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    },
  });
}

/**
 * Starts a loopback-only HTTP server serving static assets, mock `/preload.js`,
 * token-authenticated POST API routes, and SSE streams from `router`.
 *
 * @param {{
 *   router: {
 *     staticRoutes: Map<string, Function>,
 *     resolveStaticRoute?: (pathname: string) => Function | undefined,
 *     postRoutes: Map<string, Function>,
 *     streamRoutes?: Map<string, Function>,
 *     close?: () => void,
 *   },
 *   uiToken: string,
 *   port?: number,
 * }} options
 * @returns {Promise<import('node:http').Server>}
 */
export async function createStandaloneServer({ router, uiToken, port = 0 }) {
  assertNonEmptyUiToken(uiToken, 'createStandaloneServer');
  const mockPreloadJs = createMockPreloadScript({
    token: uiToken,
    includeUi: true,
    includeAuth: true,
  });
  const server = createServer();

  attachRouterHttpHandler(server, {
    router,
    uiToken,
    port,
    fallbackHandler: (req, res) => {
      const hostPort = resolveServerPort(server, req, port);
      const url = new URL(req.url || '/', `http://${BIND_HOST}:${hostPort}`);
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'GET' && url.pathname === '/preload.js') {
        if (!isAllowedLoopbackRequest(req, hostPort, { allowCrossSiteWithValidOrigin: false })) {
          res.writeHead(403, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end('Forbidden');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff',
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
  const preferences = createPreferencesStore(dataDir);
  const launcherDir = path.join(__dirname, 'launcher');
  const distDir = path.join(__dirname, 'dist');
  const buildReviewRouter = ({ agent, getPort, uiToken }) =>
    createReviewRouter({
      env,
      git,
      swarm,
      state,
      agent,
      getPort,
      uiToken,
      launcherDir,
      distDir,
      dataDir,
      preferences,
    });

  const hasSidecarEnv = hasHostSidecarEnv(process.env);

  if (hasSidecarEnv) {
    const { SidecarApp } = await import('sidecar_sdk');
    const app = new SidecarApp();
    const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
    if (!uiToken) {
      console.warn(
        '[review-sidecar] ANTIGRAVITY_SIDECAR_UI_TOKEN is unset or empty; non-GET API routes will fail closed with 401',
      );
    }
    const agent = createAgentClient({ fallbackProjectId: app.config.projectId });
    let boundPort = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT, 10);

    const router = buildReviewRouter({
      agent,
      getPort: () => boundPort,
      uiToken,
    });

    const server = await app.run();
    attachRouterHttpHandler(server, {
      router,
      uiToken,
      port: Number.isInteger(boundPort) && boundPort > 0 ? boundPort : 0,
      enforceLoopbackGuard: false,
    });
    const actualPort = server?.address?.()?.port;
    if (typeof actualPort === 'number') {
      boundPort = actualPort;
    }
    wireShutdownSignals(router, server);
    return;
  }

  const port = Number.parseInt(process.env.PORT || '4173', 10);
  const uiToken =
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || crypto.randomBytes(16).toString('hex');
  const agent = createAgentClient({ fallbackProjectId: process.env.ANTIGRAVITY_PROJECT_ID || '' });
  let boundPort = port;

  const router = buildReviewRouter({
    agent,
    getPort: () => boundPort,
    uiToken,
  });

  const server = await createStandaloneServer({ router, uiToken, port });
  boundPort = server.address().port;
  wireShutdownSignals(router, server);
  console.log(`[review-sidecar] standalone listening on http://${BIND_HOST}:${boundPort}`);
}

if (isDirectExecution(import.meta.url)) {
  startMain().catch((err) => {
    console.error('[review-sidecar] failed to start:', err);
    process.exit(1);
  });
}
