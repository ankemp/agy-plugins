import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  attachHttpRouter,
  createMockPreloadScript,
  hasSidecarEnv,
  isDirectExecution,
  isTokenValid,
  readRequestBody,
  sendGzippableResponse,
} from '@agy/sidecar-server';

import { NotFoundError, ValidationError, createStore } from './store.mjs';
import { createFileStore } from './files-store.mjs';
import { openFileInEditor } from './editor.mjs';

const BIND_HOST = '127.0.0.1';
const DEFAULT_STANDALONE_PORT = 4810;
const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const PANEL_DIR = import.meta.dirname;
const LOCAL_PUBLIC_DIR = join(PANEL_DIR, 'public');
const BUILT_PUBLIC_DIR = join(PANEL_DIR, '../../../../dist/plugins/agy-todo/sidecars/panel/public');
const PUBLIC_DIR = existsSync(join(LOCAL_PUBLIC_DIR, 'vendor', 'cm6-bundle.js'))
  ? LOCAL_PUBLIC_DIR
  : BUILT_PUBLIC_DIR;

const STATIC_ROUTES = [
  { path: '/', file: 'index.html', contentType: 'text/html; charset=utf-8' },
  { path: '/styles.css', file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  { path: '/app.js', file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
  { path: '/helpers.js', file: 'helpers.js', contentType: 'application/javascript; charset=utf-8' },
  {
    path: '/notes-editor.js',
    file: 'notes-editor.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    path: '/board.js',
    file: 'board.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    path: '/vendor/sidecar-ui.js',
    file: 'vendor/sidecar-ui.js',
    contentType: 'application/javascript; charset=utf-8',
  },
  {
    path: '/vendor/cm6-bundle.js',
    file: 'vendor/cm6-bundle.js',
    contentType: 'application/javascript; charset=utf-8',
  },
];

function pickDefined(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
}

function readPublicAsset(filename) {
  return readFileSync(join(PUBLIC_DIR, filename), 'utf8');
}

function buildResponse(ResponseCtor, status, contentType, body) {
  if (typeof ResponseCtor === 'function') {
    return new ResponseCtor(body, { status, contentType });
  }
  return { status, contentType, body };
}

function jsonResponse(ResponseCtor, status, payload) {
  return buildResponse(ResponseCtor, status, 'application/json', JSON.stringify(payload));
}

function wrapApiHandler(ResponseCtor, handler) {
  return async (data) => {
    try {
      const payload = data && typeof data === 'object' ? data : {};
      const result = await handler(payload);
      return jsonResponse(ResponseCtor, 200, result);
    } catch (err) {
      if (err instanceof ValidationError) {
        return jsonResponse(ResponseCtor, 400, { error: err.message });
      }
      if (err instanceof NotFoundError) {
        return jsonResponse(ResponseCtor, 404, { error: err.message });
      }
      return jsonResponse(ResponseCtor, 500, {
        error: err?.message || 'Internal Server Error',
      });
    }
  };
}

export function createApiRoutes(
  store,
  ResponseCtor,
  fileStore = createFileStore(),
  editorRunner = openFileInEditor,
) {
  const specs = [
    {
      method: 'GET',
      path: '/api/scratchpad',
      handler: (d) => store.getScratchpad(d.workspaceUri),
    },
    {
      method: 'POST',
      path: '/api/notes',
      handler: (d) => store.saveNotes(d.workspaceUri, d.notes),
    },
    {
      method: 'POST',
      path: '/api/todos/add',
      handler: (d) => {
        const opts = pickDefined(d, ['description', 'laneId', 'lane']);
        return Object.keys(opts).length > 0
          ? store.addTodo(d.workspaceUri, d.text, opts)
          : store.addTodo(d.workspaceUri, d.text);
      },
    },
    {
      method: 'POST',
      path: '/api/todos/toggle',
      handler: (d) => store.toggleTodo(d.workspaceUri, d.id, d.done),
    },
    {
      method: 'POST',
      path: '/api/todos/update',
      handler: (d) => {
        const patch = pickDefined(d, ['text', 'description', 'laneId', 'lane']);
        return store.updateTodo(d.workspaceUri, d.id, patch);
      },
    },
    {
      method: 'POST',
      path: '/api/todos/move',
      handler: (d) =>
        store.moveTodo(d.workspaceUri, d.id, d.laneId !== undefined ? d.laneId : d.lane, d.index),
    },
    {
      method: 'POST',
      path: '/api/board/configure',
      handler: async (d) => {
        const config = pickDefined(d, [
          'mode',
          'addLane',
          'renameLane',
          'reorderLanes',
          'deleteLane',
          'setDoneLane',
          'lanes',
        ]);
        const { scratchpad, migratedCount } = await store.configureBoard(d.workspaceUri, config);
        return migratedCount > 0 ? { ...scratchpad, migratedCount } : scratchpad;
      },
    },
    {
      method: 'POST',
      path: '/api/todos/delete',
      handler: (d) => store.deleteTodo(d.workspaceUri, d.id),
    },
    {
      method: 'POST',
      path: '/api/todos/clear-done',
      handler: (d) => store.clearDoneTodos(d.workspaceUri),
    },
    {
      method: 'POST',
      path: '/api/links/add',
      handler: (d) => store.addLink(d.workspaceUri, d.label, d.url),
    },
    {
      method: 'POST',
      path: '/api/links/delete',
      handler: (d) => store.deleteLink(d.workspaceUri, d.id),
    },
    {
      method: 'GET',
      path: '/api/files',
      handler: async (d) => {
        const listing = await fileStore.listFiles(d.scope, d.workspaceUri);
        const settings = await fileStore.getSettings();
        return { ...listing, settings };
      },
    },
    {
      method: 'POST',
      path: '/api/files/save',
      handler: (d) =>
        fileStore.saveFile({
          scope: d.scope,
          workspaceUri: d.workspaceUri,
          filename: d.filename,
          content: d.content,
          encoding: d.encoding,
        }),
    },
    {
      method: 'POST',
      path: '/api/files/import',
      handler: (d) =>
        fileStore.importFileFromPath({
          scope: d.scope,
          workspaceUri: d.workspaceUri,
          sourcePath: d.sourcePath,
        }),
    },
    {
      method: 'POST',
      path: '/api/files/rename',
      handler: (d) =>
        fileStore.renameFile({
          scope: d.scope,
          workspaceUri: d.workspaceUri,
          filename: d.filename,
          newFilename: d.newFilename,
        }),
    },
    {
      method: 'POST',
      path: '/api/files/delete',
      handler: (d) =>
        fileStore.deleteFile({
          scope: d.scope,
          workspaceUri: d.workspaceUri,
          filename: d.filename,
        }),
    },
    {
      method: 'POST',
      path: '/api/files/open',
      handler: async (d) => {
        if (d.editor !== undefined && typeof d.editor !== 'string') {
          throw new ValidationError('editor must be a string');
        }
        if (d.customCommand !== undefined) {
          throw new ValidationError(
            'customCommand override is not allowed; configure customEditorCommand in settings',
          );
        }

        const filePath = await fileStore.resolveManagedFilePath({
          scope: d.scope,
          workspaceUri: d.workspaceUri,
          filename: d.filename,
        });

        let editor = typeof d.editor === 'string' ? d.editor.trim() : '';
        let customCommand = '';

        if (!editor || editor === 'custom') {
          const settings = await fileStore.getSettings();
          if (!editor) {
            editor = settings.defaultEditor;
          }
          if (editor === 'custom') {
            customCommand = settings.customEditorCommand;
          }
        }

        return editorRunner(filePath, { editor, customCommand });
      },
    },
    {
      method: 'POST',
      path: '/api/settings',
      handler: async (d) => {
        const settings = await fileStore.saveSettings({
          defaultEditor: d.defaultEditor,
          customEditorCommand: d.customEditorCommand,
        });
        return { settings };
      },
    },
  ];

  return specs.map((spec) => ({
    method: spec.method,
    path: spec.path,
    handler: wrapApiHandler(ResponseCtor, spec.handler),
  }));
}

async function loadSidecarSdk(explicitSdk) {
  if (explicitSdk !== undefined) {
    return explicitSdk;
  }
  try {
    return await import('sidecar_sdk');
  } catch {
    return null;
  }
}

function isAllowedHostAndOrigin(req, boundPort) {
  const rawHost = req.headers.host;
  if (typeof rawHost !== 'string') {
    return false;
  }
  const host = rawHost.trim().toLowerCase();
  const allowedHosts = new Set([`${BIND_HOST}:${boundPort}`, `localhost:${boundPort}`]);
  if (!allowedHosts.has(host)) {
    return false;
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== 'string') {
      return false;
    }
    const origin = rawOrigin.trim().toLowerCase();
    if (origin !== `http://${host}`) {
      return false;
    }
  }

  return true;
}

function hasJsonContentType(req) {
  const raw = req.headers['content-type'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    return false;
  }
  const mediaType = value.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

function sendJson(req, res, statusCode, payload) {
  sendGzippableResponse(req, res, {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function startStandaloneServer(store, port, fileStore, editorRunner, uiToken = '') {
  const sessionToken =
    uiToken || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || randomBytes(16).toString('hex');
  const mockPreloadJs = createMockPreloadScript({
    token: sessionToken,
    includeUi: true,
    includeAuth: true,
  });

  const staticHandlers = new Map();
  for (const route of STATIC_ROUTES) {
    staticHandlers.set(route.path, () =>
      buildResponse(null, 200, route.contentType, readPublicAsset(route.file)),
    );
  }

  const apiHandlers = new Map();
  for (const route of createApiRoutes(store, null, fileStore, editorRunner)) {
    if (!apiHandlers.has(route.path)) {
      apiHandlers.set(route.path, new Map());
    }
    apiHandlers.get(route.path).set(route.method, route.handler);
  }

  const server = createServer();
  attachHttpRouter(server, {
    fallbackHandler: (req, res) => {
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      const url = new URL(req.url || '/', `http://${BIND_HOST}:${boundPort}`);
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'GET' && url.pathname === '/preload.js') {
        sendGzippableResponse(req, res, {
          statusCode: 200,
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
            'Cross-Origin-Resource-Policy': 'same-origin',
          },
          body: mockPreloadJs,
        });
        return;
      }
      sendJson(req, res, 404, { error: 'Not Found' });
    },
    handler: async (req, res, resolvedFallback) => {
      try {
        const addr = server.address();
        const boundPort = addr && typeof addr === 'object' ? addr.port : port;
        const url = new URL(req.url || '/', `http://${BIND_HOST}:${boundPort}`);
        const method = (req.method || 'GET').toUpperCase();

        if (url.pathname.startsWith('/api/')) {
          if (!isAllowedHostAndOrigin(req, boundPort)) {
            sendJson(req, res, 403, { error: 'Forbidden' });
            return;
          }

          if (!isTokenValid(req, url, sessionToken)) {
            sendJson(req, res, 401, { error: 'Unauthorized' });
            return;
          }
        } else if (method !== 'GET' && !isTokenValid(req, url, sessionToken)) {
          sendJson(req, res, 401, { error: 'Unauthorized' });
          return;
        }

        if (staticHandlers.has(url.pathname)) {
          if (method !== 'GET') {
            sendJson(req, res, 405, { error: 'Method Not Allowed' });
            return;
          }
          const result = staticHandlers.get(url.pathname)();
          sendGzippableResponse(req, res, {
            statusCode: result.status,
            headers: { 'Content-Type': result.contentType },
            body: result.body,
          });
          return;
        }

        if (apiHandlers.has(url.pathname)) {
          const methodMap = apiHandlers.get(url.pathname);
          if (!methodMap.has(method)) {
            sendJson(req, res, 405, { error: 'Method Not Allowed' });
            return;
          }

          const contentLength = Number(req.headers['content-length']);
          const hasDeclaredBody =
            (Number.isFinite(contentLength) && contentLength > 0) ||
            Boolean(req.headers['transfer-encoding']);
          if (method === 'POST' && hasDeclaredBody && !hasJsonContentType(req)) {
            sendJson(req, res, 415, { error: 'Unsupported Media Type' });
            return;
          }

          const data = {};
          if (method === 'GET' || url.searchParams.size > 0) {
            for (const [key, value] of url.searchParams.entries()) {
              if (key.toLowerCase() !== 'token') {
                data[key] = value;
              }
            }
          }

          let rawBody;
          try {
            rawBody = await readRequestBody(req, { maxBytes: MAX_REQUEST_BODY_BYTES });
          } catch (err) {
            if (err?.statusCode === 413) {
              sendJson(req, res, 413, { error: err.message });
              return;
            }
            throw err;
          }
          if (rawBody.trim() !== '') {
            if (method === 'POST' && !hasJsonContentType(req)) {
              sendJson(req, res, 415, { error: 'Unsupported Media Type' });
              return;
            }
            let parsed;
            try {
              parsed = JSON.parse(rawBody);
            } catch {
              sendJson(req, res, 400, { error: 'Invalid JSON body' });
              return;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(req, res, 400, { error: 'Request body must be a JSON object' });
              return;
            }
            Object.assign(data, parsed);
          }

          const result = await methodMap.get(method)(data);
          sendGzippableResponse(req, res, {
            statusCode: result.status,
            headers: { 'Content-Type': result.contentType },
            body: result.body,
          });
          return;
        }

        if (typeof resolvedFallback === 'function') {
          resolvedFallback(req, res);
          return;
        }

        sendJson(req, res, 404, { error: 'Not Found' });
      } catch (err) {
        if (!res.headersSent) {
          sendJson(req, res, 500, { error: err?.message || 'Internal Server Error' });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    },
  });

  return new Promise((resolveServer, rejectServer) => {
    server.once('error', rejectServer);
    server.listen(port, BIND_HOST, () => {
      server.off('error', rejectServer);
      const addr = server.address();
      resolveServer({
        mode: 'standalone',
        port: addr && typeof addr === 'object' ? addr.port : port,
        uiToken: sessionToken,
        server,
        close: () =>
          new Promise((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

/**
 * Start the agy-todo panel server in SidecarApp mode (inside Antigravity) or
 * standalone loopback HTTP mode (local development and tests).
 */
export async function startServer(options = {}) {
  const store = createStore({ dataDir: options.dataDir });
  const fileStore = createFileStore({ dataDir: options.dataDir });
  const editorRunner = options.editorRunner || openFileInEditor;
  const sidecarSdk = await loadSidecarSdk(options.sidecarSdk);
  const useSidecarSdk = Boolean(
    sidecarSdk?.SidecarApp && (options.forceSidecarSdk || hasSidecarEnv()),
  );

  if (useSidecarSdk) {
    const ResponseCtor = sidecarSdk.Response;
    const app = new sidecarSdk.SidecarApp();

    for (const route of STATIC_ROUTES) {
      app.page(route.path, () =>
        buildResponse(ResponseCtor, 200, route.contentType, readPublicAsset(route.file)),
      );
    }

    for (const route of createApiRoutes(store, ResponseCtor, fileStore, editorRunner)) {
      app.api(route.path, route.handler, route.method);
    }

    const server = await app.run();
    const addr = server?.address?.();
    const port =
      addr && typeof addr === 'object'
        ? addr.port
        : Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);

    return {
      mode: 'sidecar_sdk',
      port,
      server,
      close: () => app.close(),
    };
  }

  const port =
    options.port ??
    (process.env.PORT !== undefined && process.env.PORT !== ''
      ? Number(process.env.PORT)
      : DEFAULT_STANDALONE_PORT);
  const uiToken =
    options.uiToken || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || randomBytes(16).toString('hex');

  return startStandaloneServer(store, port, fileStore, editorRunner, uiToken);
}

if (isDirectExecution(import.meta.url)) {
  startServer()
    .then(({ mode, port, uiToken }) => {
      if (mode === 'standalone') {
        console.log(
          `[agy-todo] standalone server listening on http://${BIND_HOST}:${port}/?token=${uiToken}`,
        );
      }
    })
    .catch((err) => {
      console.error('[agy-todo] failed to start sidecar:', err);
      process.exit(1);
    });
}
