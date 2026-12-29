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
 * Constant-time check for `X-Sidecar-Token` header or `?token=` query param.
 * Returns true if `expectedToken` is empty/unset.
 * @param {import('node:http').IncomingMessage} req
 * @param {URL} url
 * @param {string} expectedToken
 */
export function isTokenValid(req, url, expectedToken) {
  if (!expectedToken) return true;
  const rawHeader = req.headers['x-sidecar-token'];
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const candidate = String(headerVal || url.searchParams.get('token') || '');
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Validate `Host` (loopback `bindHost:<port>` or `localhost:<port>`) and optional `Origin`
 * (`http://<host>`) headers to block cross-origin CSRF and DNS rebinding on standalone servers.
 * @param {import('node:http').IncomingMessage} req
 * @param {number | string} boundPort
 * @param {{ bindHost?: string }} [options]
 * @returns {boolean}
 */
export function isAllowedHostAndOrigin(req, boundPort, { bindHost = '127.0.0.1' } = {}) {
  const rawHost = req.headers.host;
  if (typeof rawHost !== 'string') {
    return false;
  }
  const host = rawHost.trim().toLowerCase();
  const normalizedBindHost = String(bindHost).trim().toLowerCase();
  const allowedHosts = new Set([`${normalizedBindHost}:${boundPort}`, `localhost:${boundPort}`]);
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

/**
 * Return true when the request's `Content-Type` media type is `application/json`
 * (case-insensitive, allowing parameters such as `; charset=utf-8`).
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function hasJsonContentType(req) {
  const raw = req.headers['content-type'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    return false;
  }
  const mediaType = value.split(';', 1)[0].trim().toLowerCase();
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
      if (activeToken && !headers.has('X-Sidecar-Token')) {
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
