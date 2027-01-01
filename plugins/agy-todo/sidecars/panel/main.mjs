import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  attachHttpRouter,
  createMockPreloadScript,
  hasJsonContentType,
  hasSidecarEnv,
  isAllowedLoopbackRequest,
  isDirectExecution,
  isTokenValid,
  readRequestBody,
  resolveServerPort,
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
const gzipAsync = promisify(gzip);
let staticAssetsPromise = null;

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
  {
    path: '/vendor/board-schema.js',
    file: 'vendor/board-schema.js',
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

async function resolvePublicDir() {
  try {
    await fsp.access(join(LOCAL_PUBLIC_DIR, 'vendor', 'cm6-bundle.js'));
    return LOCAL_PUBLIC_DIR;
  } catch {
    return BUILT_PUBLIC_DIR;
  }
}

async function loadStaticAssets() {
  if (!staticAssetsPromise) {
    staticAssetsPromise = (async () => {
      const publicDir = await resolvePublicDir();
      const entries = await Promise.all(
        STATIC_ROUTES.map(async (route) => {
          const body = await fsp.readFile(join(publicDir, route.file));
          const gzipBody = await gzipAsync(body);
          return [
            route.path,
            {
              contentType: route.contentType,
              body,
              gzipBody,
            },
          ];
        }),
      );
      return new Map(entries);
    })().catch((err) => {
      staticAssetsPromise = null;
      throw err;
    });
  }
  return staticAssetsPromise;
}

const API_RESPONSE_ENVELOPE = Symbol('apiResponseEnvelope');

function formatEtag(version) {
  return `"${version}"`;
}

function normalizeEtagValue(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  let trimmed = raw.trim();
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    trimmed = trimmed.slice(2).trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    trimmed = trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseIfNoneMatchTokens(headerValue) {
  if (typeof headerValue !== 'string' || headerValue.trim() === '') {
    return [];
  }
  return headerValue
    .split(',')
    .map((part) => normalizeEtagValue(part))
    .filter(Boolean);
}

function extractClientVersion(data, ctx) {
  const ifNoneMatchTokens = parseIfNoneMatchTokens(ctx?.ifNoneMatch);
  const queryVersion =
    typeof data?.version === 'string' && data.version.trim() !== ''
      ? normalizeEtagValue(data.version)
      : typeof data?.ifVersion === 'string' && data.ifVersion.trim() !== ''
        ? normalizeEtagValue(data.ifVersion)
        : '';
  return {
    ifNoneMatchTokens,
    queryVersion,
    candidateVersion:
      ifNoneMatchTokens[0] && ifNoneMatchTokens[0] !== '*' ? ifNoneMatchTokens[0] : queryVersion,
    hasConditional: ifNoneMatchTokens.length > 0 || queryVersion !== '',
  };
}

function versionMatchesClient(version, { ifNoneMatchTokens, queryVersion }) {
  if (!version) {
    return { matched: false, matchedHeader: false };
  }
  if (ifNoneMatchTokens.some((tok) => tok === '*' || tok === version)) {
    return { matched: true, matchedHeader: true };
  }
  if (queryVersion && queryVersion === version) {
    return { matched: true, matchedHeader: false };
  }
  return { matched: false, matchedHeader: false };
}

function shouldIncludeFileSettings(data, hasConditional) {
  if (data?.includeSettings !== undefined) {
    return (
      data.includeSettings === '1' ||
      data.includeSettings === 'true' ||
      data.includeSettings === true
    );
  }
  return !hasConditional;
}

function apiEnvelope({ status = 200, contentType = 'application/json', body = '', headers } = {}) {
  return { [API_RESPONSE_ENVELOPE]: true, status, contentType, body, headers };
}

function buildResponse(ResponseCtor, status, contentType, body, headers) {
  if (typeof ResponseCtor === 'function') {
    const opts = headers ? { status, contentType, headers } : { status, contentType };
    return new ResponseCtor(body, opts);
  }
  return headers ? { status, contentType, body, headers } : { status, contentType, body };
}

function jsonResponse(ResponseCtor, status, payload, headers) {
  return buildResponse(ResponseCtor, status, 'application/json', JSON.stringify(payload), headers);
}

function wrapApiHandler(ResponseCtor, handler) {
  return async (data, ctx = {}) => {
    try {
      const payload = data && typeof data === 'object' ? data : {};
      const result = await handler(payload, ctx);
      if (result && typeof result === 'object' && result[API_RESPONSE_ENVELOPE]) {
        return buildResponse(
          ResponseCtor,
          result.status,
          result.contentType,
          result.body,
          result.headers,
        );
      }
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
      handler: async (d, ctx) => {
        if (typeof store.getScratchpadConditional !== 'function') {
          return store.getScratchpad(d.workspaceUri);
        }
        const client = extractClientVersion(d, ctx);
        const result = await store.getScratchpadConditional(
          d.workspaceUri,
          client.hasConditional ? (v) => versionMatchesClient(v, client).matched : null,
        );
        const version = result.version || null;
        const headers = version
          ? { ETag: formatEtag(version), 'Cache-Control': 'no-cache' }
          : undefined;
        const match = versionMatchesClient(version, client);
        if (result.unchanged || match.matched) {
          if (ctx?.isStandalone && match.matchedHeader) {
            return apiEnvelope({ status: 304, contentType: '', body: '', headers });
          }
          return apiEnvelope({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ unchanged: true, version }),
            headers,
          });
        }
        const bodyPayload = version ? { ...result.data, version } : result.data;
        return apiEnvelope({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(bodyPayload),
          headers,
        });
      },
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
      handler: async (d, ctx) => {
        const client = extractClientVersion(d, ctx);
        const includeSettings = shouldIncludeFileSettings(d, client.hasConditional);

        if (typeof fileStore.listFilesConditional !== 'function') {
          if (includeSettings) {
            const [listing, settings] = await Promise.all([
              fileStore.listFiles(d.scope, d.workspaceUri),
              fileStore.getSettings(),
            ]);
            return { ...listing, settings };
          }
          return fileStore.listFiles(d.scope, d.workspaceUri);
        }

        if (client.hasConditional) {
          const result = await fileStore.listFilesConditional(
            d.scope,
            d.workspaceUri,
            (v) => versionMatchesClient(v, client).matched,
          );
          const version = result.version || null;
          const headers = version
            ? { ETag: formatEtag(version), 'Cache-Control': 'no-cache' }
            : undefined;
          const match = versionMatchesClient(version, client);
          if (result.unchanged || match.matched) {
            if (ctx?.isStandalone && match.matchedHeader) {
              return apiEnvelope({ status: 304, contentType: '', body: '', headers });
            }
            return apiEnvelope({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ unchanged: true, version }),
              headers,
            });
          }
          const settings = includeSettings ? await fileStore.getSettings() : undefined;
          const bodyPayload = {
            ...result.data,
            ...(settings !== undefined ? { settings } : {}),
            ...(version ? { version } : {}),
          };
          return apiEnvelope({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(bodyPayload),
            headers,
          });
        }

        const [result, settings] = includeSettings
          ? await Promise.all([
              fileStore.listFilesConditional(d.scope, d.workspaceUri, null),
              fileStore.getSettings(),
            ])
          : [await fileStore.listFilesConditional(d.scope, d.workspaceUri, null), undefined];
        const version = result.version || null;
        const headers = version
          ? { ETag: formatEtag(version), 'Cache-Control': 'no-cache' }
          : undefined;
        const bodyPayload = {
          ...result.data,
          ...(settings !== undefined ? { settings } : {}),
          ...(version ? { version } : {}),
        };
        return apiEnvelope({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(bodyPayload),
          headers,
        });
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
          includeListing: d.includeListing,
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

function sendJson(req, res, statusCode, payload) {
  sendGzippableResponse(req, res, {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function startStandaloneServer(store, port, fileStore, editorRunner, staticAssets, uiToken = '') {
  const sessionToken =
    uiToken || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || randomBytes(16).toString('hex');
  const mockPreloadJs = createMockPreloadScript({
    token: sessionToken,
    includeUi: true,
    includeAuth: true,
  });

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
        const boundPort = resolveServerPort(server, req, port);
        const url = new URL(req.url || '/', `http://${BIND_HOST}:${boundPort}`);
        const method = (req.method || 'GET').toUpperCase();

        if (url.pathname.startsWith('/api/')) {
          if (!isAllowedLoopbackRequest(req, boundPort, { requireHost: true })) {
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

        if (staticAssets.has(url.pathname)) {
          if (method !== 'GET') {
            sendJson(req, res, 405, { error: 'Method Not Allowed' });
            return;
          }
          const asset = staticAssets.get(url.pathname);
          sendGzippableResponse(req, res, {
            statusCode: 200,
            headers: { 'Content-Type': asset.contentType },
            body: asset.body,
            gzipBody: asset.gzipBody,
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
          const hasDeclaredBody = Number.isFinite(contentLength) && contentLength > 0;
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

          const rawIfNoneMatch = req.headers['if-none-match'];
          const ifNoneMatch = Array.isArray(rawIfNoneMatch)
            ? rawIfNoneMatch.join(', ')
            : rawIfNoneMatch;
          const result = await methodMap.get(method)(data, {
            ifNoneMatch,
            isStandalone: true,
          });
          if (result.status === 304) {
            res.writeHead(304, result.headers || {});
            res.end();
            return;
          }
          sendGzippableResponse(req, res, {
            statusCode: result.status,
            headers: {
              'Content-Type': result.contentType,
              ...(result.headers || {}),
            },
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
  const [sidecarSdk, staticAssets] = await Promise.all([
    loadSidecarSdk(options.sidecarSdk),
    loadStaticAssets(),
  ]);
  const useSidecarSdk = Boolean(
    sidecarSdk?.SidecarApp && (options.forceSidecarSdk || hasSidecarEnv()),
  );

  if (useSidecarSdk) {
    const ResponseCtor = sidecarSdk.Response;
    const app = new sidecarSdk.SidecarApp();

    for (const route of STATIC_ROUTES) {
      const asset = staticAssets.get(route.path);
      app.page(route.path, () => buildResponse(ResponseCtor, 200, asset.contentType, asset.body));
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
    (typeof options.uiToken === 'string' && options.uiToken.length > 0 ? options.uiToken : '') ||
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
    randomBytes(16).toString('hex');

  return startStandaloneServer(store, port, fileStore, editorRunner, staticAssets, uiToken);
}

if (isDirectExecution(import.meta.url)) {
  startServer()
    .then(({ mode, port, uiToken }) => {
      if (mode === 'standalone') {
        console.log(
          `[agy-todo] standalone server listening on http://${BIND_HOST}:${port}/?token=${encodeURIComponent(uiToken)}`,
        );
      }
    })
    .catch((err) => {
      console.error('[agy-todo] failed to start sidecar:', err);
      process.exit(1);
    });
}
