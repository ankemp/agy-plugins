import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export const DEFAULT_THEME_PRESETS = {
  light: {
    '--background': '#f7f7f8',
    '--card': '#ffffff',
    '--card-foreground': '#1d1f21',
    '--secondary': '#e6e7e9',
    '--secondary-foreground': '#3d4348',
    '--muted': '#eff0f1',
    '--muted-foreground': '#5d676f',
    '--foreground': '#1d1f21',
    '--placeholder': '#5f6971',
    '--code-foreground': '#1d1f21',
    '--border': 'rgba(0, 0, 0, 0.08)',
    '--card-border': 'rgba(0, 0, 0, 0.1)',
    '--primary': '#007acc',
    '--primary-foreground': '#ffffff',
    '--accent': 'rgba(29, 31, 33, 0.06)',
    '--accent-foreground': '#1d1f21',
    '--error': '#cb3d3d',
    '--ring': 'rgba(0, 122, 204, 0.7)',
    '--font-family':
      "'Google Sans Flex', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    '--editor-font-family': "'Google Sans Code', ui-monospace, SFMono-Regular, Menlo, monospace",
  },
  dark: {
    '--background': '#141517',
    '--card': '#1c1e22',
    '--card-foreground': '#eceef0',
    '--secondary': '#272a30',
    '--secondary-foreground': '#c7ccd1',
    '--muted': '#202328',
    '--muted-foreground': '#9199a1',
    '--foreground': '#eceef0',
    '--placeholder': '#8b949d',
    '--code-foreground': '#eceef0',
    '--border': 'rgba(255, 255, 255, 0.08)',
    '--card-border': 'rgba(255, 255, 255, 0.1)',
    '--primary': '#4aa3f0',
    '--primary-foreground': '#0d1117',
    '--accent': 'rgba(255, 255, 255, 0.07)',
    '--accent-foreground': '#eceef0',
    '--error': '#e06c75',
    '--ring': 'rgba(74, 163, 240, 0.7)',
    '--font-family':
      "'Google Sans Flex', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    '--editor-font-family': "'Google Sans Code', ui-monospace, SFMono-Regular, Menlo, monospace",
  },
};

/**
 * Return true when Antigravity sidecar runtime env vars are all present.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function hasSidecarEnv(env = process.env) {
  return Boolean(
    env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN && env.ANTIGRAVITY_SIDECAR_WEB_PORT,
  );
}

/**
 * Return true when the current ESM module is executed directly by Node.
 * @param {string} importMetaUrl
 * @param {string | undefined} [argv1=process.argv[1]]
 */
export function isDirectExecution(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return importMetaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

/**
 * Resolve a MIME content-type header from a file path extension.
 * @param {string} filePath
 * @returns {string}
 */
export function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

/**
 * Constant-time check for `X-Sidecar-Token` header (and optionally `?token=` query param).
 * Pass `{ allowQuery: false }` on state-changing `POST` endpoints to require the
 * `X-Sidecar-Token` header.
 * Fails closed and returns `false` if `expectedToken` is missing, empty, or not a string.
 * @param {import('node:http').IncomingMessage} req
 * @param {URL} url
 * @param {string} expectedToken
 * @param {{ allowQuery?: boolean }} [options]
 * @returns {boolean}
 */
export function isTokenValid(req, url, expectedToken, { allowQuery = true } = {}) {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) {
    return false;
  }
  const rawHeader = req?.headers?.['x-sidecar-token'];
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const queryVal = allowQuery ? url?.searchParams?.get('token') : '';
  const candidate = String(headerVal || queryVal || '');
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Safely normalize a single HTTP request header value (string or string[]) to a trimmed string.
 * @param {import('node:http').IncomingMessage | { headers?: Record<string, string | string[] | undefined> }} req
 * @param {string} name Lowercase header name
 * @returns {string}
 */
export function getSingleHeader(req, name) {
  const raw = req?.headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolve the bound TCP port for a request using `server.address()`, `req.socket.localPort`,
 * and an optional fallback port. Returns `0` if no valid port (> 0) can be determined.
 * @param {import('node:http').Server | { address?: () => unknown } | null | undefined} server
 * @param {import('node:http').IncomingMessage | { socket?: { localPort?: number } } | null | undefined} req
 * @param {number} [fallbackPort=0]
 * @returns {number}
 */
export function resolveServerPort(server, req, fallbackPort = 0) {
  const addr = server?.address?.();
  if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) {
    return addr.port;
  }
  const socketPort = req?.socket?.localPort;
  if (Number.isInteger(socketPort) && socketPort > 0) {
    return socketPort;
  }
  if (Number.isInteger(fallbackPort) && fallbackPort > 0) {
    return fallbackPort;
  }
  return 0;
}

/**
 * Return true when `host` is a loopback `Host` header (`127.0.0.1`, `localhost`, or `[::1]`)
 * matching `port` (DNS rebinding guard).
 * @param {string} host
 * @param {number} port
 * @returns {boolean}
 */
export function isAllowedLoopbackHost(host, port) {
  if (typeof host !== 'string' || !Number.isInteger(port) || port <= 0) {
    return false;
  }
  const normalized = host.trim().toLowerCase();
  if (!normalized) return false;
  if (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  ) {
    return true;
  }
  return (
    port === 80 &&
    (normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]')
  );
}

/**
 * Return true when `origin` is an `http://` loopback origin (`127.0.0.1`, `localhost`, or `[::1]`)
 * matching `port`. Rejects `'null'` and cross-origin values.
 * @param {string} origin
 * @param {number} port
 * @returns {boolean}
 */
export function isAllowedLoopbackOrigin(origin, port) {
  if (typeof origin !== 'string' || !origin || !Number.isInteger(port) || port <= 0) {
    return false;
  }
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    const effectivePort = parsed.port || '80';
    if (effectivePort !== String(port)) return false;
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * Validate loopback `Host` (DNS rebinding), `Origin`, and `Sec-Fetch-Site` headers for a request.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} port
 * @param {{
 *   requireHost?: boolean,
 *   checkSecFetchSite?: boolean,
 *   allowCrossSiteWithValidOrigin?: boolean,
 * }} [options]
 * @returns {boolean}
 */
export function isAllowedLoopbackRequest(
  req,
  port,
  { requireHost = false, checkSecFetchSite = true, allowCrossSiteWithValidOrigin = true } = {},
) {
  const host = getSingleHeader(req, 'host');
  if ((requireHost || host || req?.httpVersion === '1.1') && !isAllowedLoopbackHost(host, port)) {
    return false;
  }

  const origin = getSingleHeader(req, 'origin');
  const hasAllowedOrigin = origin ? isAllowedLoopbackOrigin(origin, port) : false;
  if (origin && !hasAllowedOrigin) {
    return false;
  }

  if (checkSecFetchSite) {
    const secFetchSite = getSingleHeader(req, 'sec-fetch-site').toLowerCase();
    if (allowCrossSiteWithValidOrigin) {
      if (!origin && secFetchSite === 'cross-site') {
        return false;
      }
    } else if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return false;
    }
  }

  return true;
}

/**
 * Return true when the request's `Content-Type` media type is `application/json`
 * (ignoring parameters such as `; charset=utf-8`).
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function hasJsonContentType(req) {
  const contentType = getSingleHeader(req, 'content-type').toLowerCase();
  const mediaType = contentType.split(';', 1)[0].trim();
  return mediaType === 'application/json';
}

/**
 * Read an HTTP request body up to `maxBytes` bytes.
 * @param {import('node:http').IncomingMessage} req
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<string>}
 */
export function readRequestBody(req, { maxBytes = 10 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        const err = new Error(`Request body exceeds ${maxBytes} bytes`);
        err.statusCode = 413;
        req.resume?.();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    });
  });
}

/**
 * Generate a standalone `/preload.js` shim implementing `window.sidecar` for browser dev mode.
 * @param {{ token?: string, themePresets?: typeof DEFAULT_THEME_PRESETS }} [options]
 * @returns {string}
 */
export function createMockPreloadScript({
  token = '',
  themePresets = DEFAULT_THEME_PRESETS,
  includeUi = true,
  includeAuth = true,
} = {}) {
  const tokenJson = JSON.stringify(token);
  const presetsJson = JSON.stringify(themePresets);
  return `(() => {
  const PRESETS = ${presetsJson};
  const DEFAULT_TOKEN = ${tokenJson};

  function applyCssVars(vars) {
    if (!vars || typeof vars !== 'object') return;
    const root = document.documentElement;
    for (const [k, v] of Object.entries(vars)) {
      if (typeof k === 'string' && k.startsWith('--') && typeof v === 'string') {
        root.style.setProperty(k, v);
      }
    }
  }

  function applyTheme(name) {
    applyCssVars(PRESETS[name === 'dark' ? 'dark' : 'light'] || PRESETS.light);
  }

  const params = new URLSearchParams(window.location.search);
  const initialTheme = (params.get('theme') || '').toLowerCase();
  if (initialTheme === 'dark' || initialTheme === 'light') {
    applyTheme(initialTheme);
  }
  window.addEventListener('message', (event) => {
    const data = event?.data;
    if (data?.type !== 'theme-change') return;
    if (data.payload?.cssVariables) {
      applyCssVars(data.payload.cssVariables);
    } else if (data.theme) {
      applyTheme(data.theme);
    }
  });

  function readWorkspaces() {
    const p = new URLSearchParams(window.location.search);
    const list = [...p.getAll('workspace'), ...p.getAll('workspaceUri')];
    return list.filter(Boolean);
  }

  const listeners = new Set();
  window.addEventListener('popstate', () => {
    const uris = readWorkspaces();
    for (const cb of listeners) cb(uris);
  });

  window.sidecar = {
    get conversationId() {
      return new URLSearchParams(window.location.search).get('conversationId') || '';
    },
    fetch(url, options = {}) {
      const headers = new Headers(options.headers || {});
      if (options.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      const activeToken =
        new URLSearchParams(window.location.search).get('token') || DEFAULT_TOKEN;
      let isSameOrigin = false;
      try {
        const rawUrl =
          typeof url === 'string'
            ? url
            : typeof URL === 'function' && url instanceof URL
              ? url.href
              : url?.url;
        if (typeof rawUrl === 'string') {
          const baseHref = window.location?.href;
          const rawOrigin = window.location?.origin;
          if (rawOrigin || baseHref) {
            const pageOrigin = rawOrigin || new URL(baseHref).origin;
            const resolved = new URL(rawUrl, baseHref || rawOrigin);
            isSameOrigin = pageOrigin !== 'null' && resolved.origin === pageOrigin;
          } else {
            isSameOrigin =
              rawUrl.startsWith('/') && !rawUrl.startsWith('//') && !rawUrl.startsWith('/\\\\');
          }
        }
      } catch {
        isSameOrigin = false;
      }
      if (isSameOrigin && activeToken && !headers.has('X-Sidecar-Token')) {
        headers.set('X-Sidecar-Token', activeToken);
      }
      return window.fetch(url, { ...options, headers });
    },
    getWorkspaceUris() {
      return Promise.resolve(readWorkspaces());
    },
    onWorkspaceChange(cb) {
      if (typeof cb === 'function') listeners.add(cb);
      return () => listeners.delete(cb);
    },${
      includeUi
        ? `
    ui: {
      openExternal(url) {
        window.open(url, '_blank', 'noopener,noreferrer');
      },
    },`
        : ''
    }${
      includeAuth
        ? `
    auth: {},`
        : ''
    }
  };
})();
`;
}

/**
 * Send a response with optional pre-gzipped buffer or dynamic gzip for compressible bodies.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{
 *   statusCode?: number,
 *   headers?: Record<string, string>,
 *   body: Buffer | string,
 *   gzipBody?: Buffer | null,
 *   minGzipBytes?: number,
 * }} desc
 */
export function sendGzippableResponse(
  req,
  res,
  { statusCode = 200, headers = {}, body, gzipBody = null, minGzipBytes = 4096 },
) {
  const outHeaders = { ...headers };
  const rawBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  const contentType = String(outHeaders['Content-Type'] || outHeaders['content-type'] || '');
  const isCompressible =
    contentType.startsWith('application/json') ||
    contentType.startsWith('text/') ||
    contentType.startsWith('application/javascript') ||
    contentType.startsWith('image/svg+xml');

  let payload = rawBuf;
  if (acceptGzip && gzipBody) {
    payload = gzipBody;
    outHeaders['Content-Encoding'] = 'gzip';
    appendVary(outHeaders, 'Accept-Encoding');
  } else if (acceptGzip && isCompressible && rawBuf.length >= minGzipBytes) {
    zlib.gzip(rawBuf, (err, compressed) => {
      if (res.writableEnded || res.destroyed || res.closed || res.headersSent) {
        return;
      }
      if (err) {
        outHeaders['Content-Length'] = String(rawBuf.length);
        res.writeHead(statusCode, outHeaders);
        res.end(rawBuf);
        return;
      }
      outHeaders['Content-Encoding'] = 'gzip';
      appendVary(outHeaders, 'Accept-Encoding');
      outHeaders['Content-Length'] = String(compressed.length);
      res.writeHead(statusCode, outHeaders);
      res.end(compressed);
    });
    return;
  }

  outHeaders['Content-Length'] = String(payload.length);
  res.writeHead(statusCode, outHeaders);
  res.end(payload);
}

function appendVary(headers, value) {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'vary') || 'Vary';
  const existing = headers[key];
  if (!existing) {
    headers[key] = value;
  } else if (!existing.toLowerCase().includes(value.toLowerCase())) {
    headers[key] = `${existing}, ${value}`;
  }
}

/**
 * Replace an `http.Server`'s request listeners with `handler` (passing unmatched routes
 * to `fallbackHandler`, e.g. `sidecar_sdk`'s handler for `/preload.js` & `/_sidecar/*`).
 * Also hooks `server.close` so `onClose` runs before draining sockets.
 */
export function attachHttpRouter(server, { handler, fallbackHandler, onClose }) {
  const existing = server.listeners('request');
  const resolvedFallback = fallbackHandler ?? existing[0] ?? null;
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    handler(req, res, resolvedFallback);
  });

  if (typeof onClose === 'function') {
    const origClose = server.close.bind(server);
    let closed = false;
    server.close = (cb) => {
      if (!closed) {
        closed = true;
        try {
          onClose();
        } catch {
          // ignore close errors
        }
      }
      return origClose(cb);
    };
  }
  return server;
}

/**
 * Initialize an SSE response stream with unref'd keepalive pings.
 * @param {import('node:http').ServerResponse} res
 * @param {{ keepaliveMs?: number, onError?: (err: unknown) => void }} [options]
 */
export function initSseStream(res, { keepaliveMs = 20_000, onError } = {}) {
  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
  }

  let ended = false;
  const close = () => {
    if (ended) return;
    ended = true;
    clearInterval(keepalive);
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // ignore end errors on broken sockets
      }
    }
  };

  const handleWriteError = (err) => {
    if (ended) return;
    close();
    if (typeof onError === 'function') {
      onError(err);
    }
  };

  const keepalive = setInterval(() => {
    if (ended) return;
    if (res.writableEnded || res.destroyed) {
      handleWriteError(new Error('SSE stream closed'));
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch (err) {
      handleWriteError(err);
    }
  }, keepaliveMs);
  keepalive.unref?.();

  return {
    send(event, data, id) {
      if (ended || res.writableEnded || res.destroyed) return false;
      let chunk = '';
      if (id !== undefined && id !== null) chunk += `id: ${id}\n`;
      if (event) chunk += `event: ${event}\n`;
      const serialized = typeof data === 'string' ? data : JSON.stringify(data);
      chunk += `data: ${serialized}\n\n`;
      try {
        res.write(chunk);
        return true;
      } catch (err) {
        handleWriteError(err);
        return false;
      }
    },
    comment(text) {
      if (ended || res.writableEnded || res.destroyed) return false;
      try {
        res.write(`: ${text}\n\n`);
        return true;
      } catch (err) {
        handleWriteError(err);
        return false;
      }
    },
    close,
  };
}

/**
 * Parse a preview server port (`0..65535`) from CLI args or `env.PORT`.
 * Supports `--port <n>` and `--port=<n>`, falling back to `defaultPort`.
 * @param {string[]} argv
 * @param {number} defaultPort
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {number}
 */
export function parsePreviewPort(argv, defaultPort, env = process.env) {
  let raw;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Missing value for --port');
      }
      raw = next;
      i += 1;
    } else if (arg.startsWith('--port=')) {
      raw = arg.slice('--port='.length);
    }
  }

  if (raw === undefined) {
    const envPort = env?.PORT;
    if (envPort !== undefined && String(envPort).trim() !== '') {
      raw = envPort;
    } else {
      raw = defaultPort;
    }
  }

  const normalized = String(raw).trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`Invalid port "${raw}": expected an integer between 0 and 65535`);
  }
  const port = Number(normalized);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${raw}": expected an integer between 0 and 65535`);
  }
  return port;
}

/**
 * Run a preview CLI lifecycle: parse port, start preview, print URLs, and handle shutdown.
 * @param {{
 *   label: string,
 *   defaultPort: number,
 *   startPreview: (opts: { port: number }) => Promise<{ close: () => Promise<unknown> | unknown }>,
 *   printUrls: (preview: any, logger: Pick<Console, 'log' | 'error'>) => void,
 *   argv?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   proc?: Pick<NodeJS.Process, 'once' | 'exit'>,
 *   logger?: Pick<Console, 'log' | 'error'>,
 * }} options
 * @returns {Promise<void>}
 */
export async function runPreviewCli({
  label,
  defaultPort,
  startPreview,
  printUrls,
  argv = process.argv.slice(2),
  env = process.env,
  proc = process,
  logger = console,
}) {
  try {
    const port = parsePreviewPort(argv, defaultPort, env);
    const preview = await startPreview({ port });
    printUrls(preview, logger);

    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      let closePromise;
      try {
        closePromise = Promise.resolve(preview.close());
      } catch {
        closePromise = Promise.resolve();
      }
      closePromise.then(
        () => proc.exit(0),
        () => proc.exit(0),
      );
    };

    proc.once('SIGINT', shutdown);
    proc.once('SIGTERM', shutdown);
  } catch (err) {
    logger.error(`[${label}] ${err?.message || err}`);
    proc.exit(1);
  }
}

export {
  MCP_PROTOCOL_VERSION,
  createJsonRpcMcpHandler,
  makeJsonRpcError,
  makeToolResult,
  parseDataDirArg,
  runStdioMcpServer,
} from './mcp-stdio.mjs';
