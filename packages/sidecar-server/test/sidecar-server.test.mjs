import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MIME_TYPES,
  getMimeType,
  hasJsonContentType,
  initSseStream,
  isAllowedHostAndOrigin,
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

describe('isAllowedHostAndOrigin', () => {
  it('allows matching loopback Host with no Origin or matching Origin', () => {
    assert.equal(isAllowedHostAndOrigin({ headers: { host: '127.0.0.1:4810' } }, 4810), true);
    assert.equal(
      isAllowedHostAndOrigin(
        { headers: { host: 'LOCALHOST:4810', origin: 'HTTP://localhost:4810' } },
        4810,
      ),
      true,
    );
    assert.equal(
      isAllowedHostAndOrigin(
        { headers: { host: '127.0.0.1:4810', origin: 'http://127.0.0.1:4810' } },
        4810,
      ),
      true,
    );
  });

  it('rejects missing/mismatched Host or cross-origin/wrong-scheme Origin', () => {
    assert.equal(isAllowedHostAndOrigin({ headers: {} }, 4810), false);
    assert.equal(isAllowedHostAndOrigin({ headers: { host: 'evil.example:4810' } }, 4810), false);
    assert.equal(isAllowedHostAndOrigin({ headers: { host: '127.0.0.1:9999' } }, 4810), false);
    assert.equal(
      isAllowedHostAndOrigin(
        { headers: { host: '127.0.0.1:4810', origin: 'https://example.invalid' } },
        4810,
      ),
      false,
    );
    assert.equal(
      isAllowedHostAndOrigin({ headers: { host: '127.0.0.1:4810', origin: 'null' } }, 4810),
      false,
    );
    assert.equal(
      isAllowedHostAndOrigin(
        { headers: { host: '127.0.0.1:4810', origin: 'https://127.0.0.1:4810' } },
        4810,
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
