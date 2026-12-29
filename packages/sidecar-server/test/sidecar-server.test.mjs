import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MIME_TYPES,
  getMimeType,
  getSingleHeader,
  hasJsonContentType,
  initSseStream,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  isAllowedLoopbackRequest,
  resolveServerPort,
} from '../src/index.mjs';

function createFakeSseResponse({ throwOnWriteCall = null } = {}) {
  const writes = [];
  const headCalls = [];
  let flushCalls = 0;
  let endCalls = 0;
  let writeCount = 0;

  return {
    writes,
    headCalls,
    get flushCalls() {
      return flushCalls;
    },
    get endCalls() {
      return endCalls;
    },
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(statusCode, headers) {
      this.headersSent = true;
      headCalls.push({ statusCode, headers });
    },
    flushHeaders() {
      flushCalls += 1;
    },
    write(chunk) {
      writeCount += 1;
      if (throwOnWriteCall !== null && writeCount >= throwOnWriteCall) {
        throw new Error('EPIPE broken pipe');
      }
      writes.push(String(chunk));
      return true;
    },
    end() {
      endCalls += 1;
      this.writableEnded = true;
    },
  };
}

describe('MIME_TYPES and getMimeType', () => {
  it('exports MIME_TYPES with all required plugin extensions', () => {
    assert.equal(MIME_TYPES['.avif'], 'image/avif');
    assert.equal(MIME_TYPES['.bmp'], 'image/bmp');
    assert.equal(MIME_TYPES['.woff'], 'font/woff');
    assert.equal(MIME_TYPES['.ttf'], 'font/ttf');
    assert.equal(MIME_TYPES['.map'], 'application/json; charset=utf-8');
    assert.equal(MIME_TYPES['.wasm'], 'application/wasm');
  });

  it('resolves MIME types case-insensitively with octet-stream fallback', () => {
    assert.equal(getMimeType('/assets/photo.AVIF'), 'image/avif');
    assert.equal(getMimeType('/assets/font.woff'), 'font/woff');
    assert.equal(getMimeType('/assets/font.ttf'), 'font/ttf');
    assert.equal(getMimeType('/assets/app.js.map'), 'application/json; charset=utf-8');
    assert.equal(getMimeType('/assets/image.bmp'), 'image/bmp');
    assert.equal(getMimeType('/assets/unknown.bin'), 'application/octet-stream');
  });
});

describe('initSseStream', () => {
  it('writes SSE headers once, frames events in a single write, and returns boolean status', () => {
    const res = createFakeSseResponse();
    const sse = initSseStream(res, { keepaliveMs: 60_000 });

    assert.equal(res.headCalls.length, 1);
    assert.equal(res.headCalls[0].statusCode, 200);
    assert.equal(res.headCalls[0].headers['Content-Type'], 'text/event-stream; charset=utf-8');
    assert.equal(res.flushCalls, 1);

    const ok = sse.send('snapshot', { hello: 'world' }, 42);
    assert.equal(ok, true);
    assert.equal(res.writes.length, 1);
    assert.equal(res.writes[0], 'id: 42\nevent: snapshot\ndata: {"hello":"world"}\n\n');

    sse.close();
    assert.equal(res.endCalls, 1);
    assert.equal(sse.send('snapshot', { after: 'close' }), false);
  });

  it('skips writeHead when headers were already sent', () => {
    const res = createFakeSseResponse();
    res.headersSent = true;
    const sse = initSseStream(res, { keepaliveMs: 60_000 });

    assert.equal(res.headCalls.length, 0);
    assert.equal(sse.send('ping', 'ok'), true);
    sse.close();
  });

  it('catches send write errors, returns false, closes stream, and invokes onError', () => {
    const res = createFakeSseResponse({ throwOnWriteCall: 1 });
    const errors = [];
    const sse = initSseStream(res, {
      keepaliveMs: 60_000,
      onError: (err) => errors.push(err),
    });

    const ok = sse.send('snapshot', { a: 1 });
    assert.equal(ok, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /EPIPE/);
    assert.equal(res.endCalls, 1);
  });

  it('catches keepalive write errors and invokes onError', async () => {
    const res = createFakeSseResponse({ throwOnWriteCall: 2 });
    const errors = [];
    const sse = initSseStream(res, {
      keepaliveMs: 20,
      onError: (err) => errors.push(err),
    });

    assert.equal(sse.send('summary', { ok: true }, 1), true);
    await new Promise((resolve) => setTimeout(resolve, 70));

    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /EPIPE/);
    assert.equal(res.writableEnded, true);
  });

  it('remains backward compatible when onError is omitted', async () => {
    const res = createFakeSseResponse({ throwOnWriteCall: 1 });
    const sse = initSseStream(res, { keepaliveMs: 20 });

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(res.writableEnded, true);
    assert.equal(sse.send('after', {}), false);
  });
});

describe('getSingleHeader and resolveServerPort', () => {
  it('normalizes string and array headers and handles missing headers', () => {
    assert.equal(
      getSingleHeader({ headers: { host: ' 127.0.0.1:4810 ' } }, 'host'),
      '127.0.0.1:4810',
    );
    assert.equal(
      getSingleHeader({ headers: { host: ['localhost:4810', 'other'] } }, 'host'),
      'localhost:4810',
    );
    assert.equal(getSingleHeader({ headers: {} }, 'host'), '');
    assert.equal(getSingleHeader(null, 'host'), '');
  });

  it('resolves port from server.address(), req.socket.localPort, or fallbackPort', () => {
    assert.equal(resolveServerPort({ address: () => ({ port: 4810 }) }, null, 9999), 4810);
    assert.equal(
      resolveServerPort({ address: () => null }, { socket: { localPort: 4811 } }, 9999),
      4811,
    );
    assert.equal(resolveServerPort(null, null, 4812), 4812);
    assert.equal(resolveServerPort(null, null, 0), 0);
  });
});

describe('isAllowedLoopbackHost, isAllowedLoopbackOrigin, and isAllowedLoopbackRequest', () => {
  it('validates loopback Host headers (127.0.0.1, localhost, [::1]) and port 80', () => {
    assert.equal(isAllowedLoopbackHost('127.0.0.1:4810', 4810), true);
    assert.equal(isAllowedLoopbackHost('LOCALHOST:4810', 4810), true);
    assert.equal(isAllowedLoopbackHost('[::1]:4810', 4810), true);
    assert.equal(isAllowedLoopbackHost('localhost', 80), true);
    assert.equal(isAllowedLoopbackHost('evil.example:4810', 4810), false);
    assert.equal(isAllowedLoopbackHost('127.0.0.1:9999', 4810), false);
    assert.equal(isAllowedLoopbackHost('', 4810), false);
  });

  it('validates http:// loopback Origin headers and rejects null or cross-origin values', () => {
    assert.equal(isAllowedLoopbackOrigin('http://127.0.0.1:4810', 4810), true);
    assert.equal(isAllowedLoopbackOrigin('HTTP://localhost:4810', 4810), true);
    assert.equal(isAllowedLoopbackOrigin('http://[::1]:4810', 4810), true);
    assert.equal(isAllowedLoopbackOrigin('https://127.0.0.1:4810', 4810), false);
    assert.equal(isAllowedLoopbackOrigin('https://example.invalid', 4810), false);
    assert.equal(isAllowedLoopbackOrigin('null', 4810), false);
  });

  it('validates combined Host, Origin, and Sec-Fetch-Site checks on requests', () => {
    assert.equal(
      isAllowedLoopbackRequest({ headers: { host: '127.0.0.1:4810' } }, 4810, {
        requireHost: true,
      }),
      true,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        { headers: { host: 'LOCALHOST:4810', origin: 'HTTP://localhost:4810' } },
        4810,
        { requireHost: true },
      ),
      true,
    );
    assert.equal(isAllowedLoopbackRequest({ headers: {} }, 4810, { requireHost: true }), false);
    assert.equal(
      isAllowedLoopbackRequest({ headers: { host: 'evil.example:4810' } }, 4810, {
        requireHost: true,
      }),
      false,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        { headers: { host: '127.0.0.1:4810', origin: 'https://example.invalid' } },
        4810,
        { requireHost: true },
      ),
      false,
    );
    assert.equal(
      isAllowedLoopbackRequest({ headers: { host: '127.0.0.1:4810', origin: 'null' } }, 4810, {
        requireHost: true,
      }),
      false,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        { headers: { host: '127.0.0.1:4810', 'sec-fetch-site': 'cross-site' } },
        4810,
        { requireHost: true },
      ),
      false,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        {
          headers: {
            host: '127.0.0.1:4810',
            origin: 'http://127.0.0.1:4810',
            'sec-fetch-site': 'cross-site',
          },
        },
        4810,
        { requireHost: true, allowCrossSiteWithValidOrigin: false },
      ),
      false,
    );
  });
});

describe('hasJsonContentType', () => {
  it('accepts application/json with optional parameters and rejects other types', () => {
    assert.equal(hasJsonContentType({ headers: { 'content-type': 'application/json' } }), true);
    assert.equal(
      hasJsonContentType({ headers: { 'content-type': 'Application/JSON; charset=utf-8' } }),
      true,
    );
    assert.equal(hasJsonContentType({ headers: { 'content-type': ['application/json'] } }), true);
    assert.equal(hasJsonContentType({ headers: { 'content-type': 'text/plain' } }), false);
    assert.equal(hasJsonContentType({ headers: {} }), false);
  });
});
