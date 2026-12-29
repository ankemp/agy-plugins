import assert from 'node:assert/strict';
import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { describe, it, mock } from 'node:test';
import zlib from 'node:zlib';

import { sendGzippableResponse } from '../src/index.mjs';

function createMockRes() {
  const state = {
    statusCode: null,
    headers: null,
    body: null,
    writeHeadCalls: 0,
    endCalls: 0,
  };
  let resolveEnd;
  const ended = new Promise((resolve) => {
    resolveEnd = resolve;
  });

  const res = {
    writableEnded: false,
    destroyed: false,
    closed: false,
    headersSent: false,
    writeHead(statusCode, headers) {
      state.writeHeadCalls += 1;
      state.statusCode = statusCode;
      state.headers = { ...headers };
      this.headersSent = true;
    },
    end(payload) {
      state.endCalls += 1;
      state.body = payload;
      this.writableEnded = true;
      resolveEnd(state);
    },
  };

  return { res, state, ended };
}

function makeSemiRandomJsonPayload(targetBytes) {
  // Deterministic LCG producing realistic, non-trivial-to-compress ASCII JSON diff lines.
  let seed = 0x12345678;
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:=+()[]{}';
  const chunks = ['['];
  let total = 1;
  let idx = 0;

  while (total < targetBytes) {
    let text = '';
    for (let j = 0; j < 96; j += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += alphabet[seed % alphabet.length];
    }
    const entry = `${idx > 0 ? ',' : ''}{"id":${idx},"patch":"${text}"}`;
    chunks.push(entry);
    total += entry.length;
    idx += 1;
  }
  chunks.push(']');
  return Buffer.from(chunks.join(''), 'utf8');
}

function httpGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const parts = [];
      res.on('data', (chunk) => parts.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(parts),
          durationMs: performance.now() - start,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('sendGzippableResponse', () => {
  it('compresses large compressible responses asynchronously with exact headers', async () => {
    const rawJson = JSON.stringify({ items: Array.from({ length: 500 }, (_, i) => `item-${i}`) });
    const req = { headers: { 'accept-encoding': 'br, gzip, deflate' } };
    const { res, state, ended } = createMockRes();

    const ret = sendGzippableResponse(req, res, {
      statusCode: 201,
      headers: { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin' },
      body: rawJson,
    });

    assert.equal(ret, undefined);
    await ended;

    assert.equal(state.statusCode, 201);
    assert.equal(state.headers['Content-Encoding'], 'gzip');
    assert.equal(state.headers.Vary, 'Origin, Accept-Encoding');
    assert.equal(state.headers['Content-Length'], String(state.body.length));
    assert.equal(zlib.gunzipSync(state.body).toString('utf8'), rawJson);
  });

  it('uses pre-compressed gzipBody synchronously without calling zlib.gzip', async () => {
    const rawBuf = Buffer.from('x'.repeat(8192), 'utf8');
    const precompressed = await new Promise((resolve, reject) => {
      zlib.gzip(rawBuf, (err, buf) => (err ? reject(err) : resolve(buf)));
    });
    const gzipSpy = mock.method(zlib, 'gzip', () => {
      throw new Error('zlib.gzip should not be called when gzipBody is provided');
    });

    try {
      const req = { headers: { 'accept-encoding': 'gzip' } };
      const { res, state } = createMockRes();

      sendGzippableResponse(req, res, {
        statusCode: 200,
        headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
        body: rawBuf,
        gzipBody: precompressed,
      });

      assert.equal(gzipSpy.mock.callCount(), 0);
      assert.equal(state.endCalls, 1);
      assert.equal(state.headers['Content-Encoding'], 'gzip');
      assert.equal(state.headers.Vary, 'Accept-Encoding');
      assert.equal(state.headers['Content-Length'], String(precompressed.length));
      assert.deepEqual(state.body, precompressed);
    } finally {
      gzipSpy.mock.restore();
    }
  });

  it('sends payloads below minGzipBytes synchronously and uncompressed', () => {
    const smallBody = JSON.stringify({ ok: true });
    const gzipSpy = mock.method(zlib, 'gzip', () => {
      throw new Error('zlib.gzip should not be called for small payloads');
    });

    try {
      const req = { headers: { 'accept-encoding': 'gzip' } };
      const { res, state } = createMockRes();

      sendGzippableResponse(req, res, {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: smallBody,
      });

      assert.equal(gzipSpy.mock.callCount(), 0);
      assert.equal(state.endCalls, 1);
      assert.equal(state.headers['Content-Encoding'], undefined);
      assert.equal(state.headers.Vary, undefined);
      assert.equal(state.headers['Content-Length'], String(Buffer.byteLength(smallBody)));
      assert.equal(state.body.toString('utf8'), smallBody);
    } finally {
      gzipSpy.mock.restore();
    }
  });

  it('sends uncompressed synchronously when client does not accept gzip or type is not compressible', () => {
    const largeBody = Buffer.from('a'.repeat(8192), 'utf8');
    const gzipSpy = mock.method(zlib, 'gzip', () => {
      throw new Error('zlib.gzip should not be called');
    });

    try {
      const noGzip = createMockRes();
      sendGzippableResponse({ headers: { 'accept-encoding': 'identity' } }, noGzip.res, {
        headers: { 'Content-Type': 'application/json' },
        body: largeBody,
      });
      assert.equal(noGzip.state.endCalls, 1);
      assert.equal(noGzip.state.headers['Content-Encoding'], undefined);
      assert.equal(noGzip.state.headers['Content-Length'], String(largeBody.length));

      const binaryRes = createMockRes();
      sendGzippableResponse({ headers: { 'accept-encoding': 'gzip' } }, binaryRes.res, {
        headers: { 'Content-Type': 'application/octet-stream' },
        body: largeBody,
      });
      assert.equal(binaryRes.state.endCalls, 1);
      assert.equal(binaryRes.state.headers['Content-Encoding'], undefined);
      assert.equal(binaryRes.state.headers['Content-Length'], String(largeBody.length));
      assert.equal(gzipSpy.mock.callCount(), 0);
    } finally {
      gzipSpy.mock.restore();
    }
  });

  it('skips writing headers and body when response closes during async compression', async () => {
    const flags = ['writableEnded', 'destroyed', 'closed', 'headersSent'];

    for (const flag of flags) {
      let pendingCallback = null;
      const gzipMock = mock.method(zlib, 'gzip', (_buf, cb) => {
        pendingCallback = cb;
      });

      try {
        const req = { headers: { 'accept-encoding': 'gzip' } };
        const { res, state } = createMockRes();
        const body = Buffer.from('z'.repeat(8192), 'utf8');

        sendGzippableResponse(req, res, {
          statusCode: 200,
          headers: { 'Content-Type': 'application/json' },
          body,
        });

        assert.equal(typeof pendingCallback, 'function');
        res[flag] = true;
        pendingCallback(null, Buffer.from('compressed'));

        assert.equal(state.writeHeadCalls, 0, `expected no writeHead when res.${flag} is true`);
        assert.equal(state.endCalls, 0, `expected no end when res.${flag} is true`);
      } finally {
        gzipMock.mock.restore();
      }
    }
  });

  it('handles client socket abort mid-compression on a real HTTP server without crashing', async () => {
    let releaseGzip;
    let gzipStarted;
    const startedPromise = new Promise((resolve) => {
      gzipStarted = resolve;
    });
    const origGzip = zlib.gzip.bind(zlib);
    const gzipMock = mock.method(zlib, 'gzip', (buf, cb) => {
      gzipStarted();
      releaseGzip = () => origGzip(buf, cb);
    });

    const server = http.createServer((req, res) => {
      sendGzippableResponse(req, res, {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from('b'.repeat(8192), 'utf8'),
      });
    });

    try {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/abort',
        headers: { 'Accept-Encoding': 'gzip' },
      });
      req.on('error', () => {
        // Expected on client-initiated destroy
      });
      req.end();

      await startedPromise;
      req.destroy();
      await new Promise((resolve) => setTimeout(resolve, 25));

      releaseGzip();
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      gzipMock.mock.restore();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('falls back to uncompressed response when zlib.gzip errors', async () => {
    const gzipMock = mock.method(zlib, 'gzip', (_buf, cb) => {
      queueMicrotask(() => cb(new Error('mock zlib failure')));
    });

    try {
      const rawBuf = Buffer.from('f'.repeat(8192), 'utf8');
      const req = { headers: { 'accept-encoding': 'gzip' } };
      const { res, state, ended } = createMockRes();

      sendGzippableResponse(req, res, {
        statusCode: 202,
        headers: { 'Content-Type': 'application/json' },
        body: rawBuf,
      });

      await ended;

      assert.equal(state.statusCode, 202);
      assert.equal(state.headers['Content-Encoding'], undefined);
      assert.equal(state.headers['Content-Length'], String(rawBuf.length));
      assert.deepEqual(state.body, rawBuf);
    } finally {
      gzipMock.mock.restore();
    }
  });

  it('does not stall the event loop during 2 MiB dynamic gzip responses', async () => {
    const largePayload = makeSemiRandomJsonPayload(2 * 1024 * 1024);
    const server = http.createServer((req, res) => {
      if (req.url === '/ping') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '11' });
        res.end('{"ok":true}');
        return;
      }
      sendGzippableResponse(req, res, {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: largePayload,
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const gzipSyncSpy = mock.method(zlib, 'gzipSync', () => {
      throw new Error('zlib.gzipSync must not be called for dynamic gzip responses');
    });

    try {
      // Warmup
      const warm = await httpGet(port, '/data', { 'Accept-Encoding': 'gzip' });
      assert.equal(warm.statusCode, 200);
      assert.equal(warm.headers['content-encoding'], 'gzip');
      assert.equal(zlib.gunzipSync(warm.body).length, largePayload.length);

      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();

      const pingLatencies = [];
      let running = true;
      const pinger = (async () => {
        while (running) {
          const r = await httpGet(port, '/ping');
          assert.equal(r.statusCode, 200);
          pingLatencies.push(r.durationMs);
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      })();

      for (let i = 0; i < 6; i += 1) {
        const resp = await httpGet(port, '/data', { 'Accept-Encoding': 'gzip' });
        assert.equal(resp.statusCode, 200);
        assert.equal(resp.headers['content-encoding'], 'gzip');
        assert.equal(resp.headers['content-length'], String(resp.body.length));
      }

      running = false;
      await pinger;
      histogram.disable();

      assert.equal(gzipSyncSpy.mock.callCount(), 0);

      // Use p95 rather than single-sample p99 so transient CI runner jitter doesn't flake
      // while still catching synchronous compression stalls (~50-80+ ms per 2 MiB payload).
      const eventLoopP95Ms = histogram.percentile(95) / 1e6;
      pingLatencies.sort((a, b) => a - b);
      const pingP95Ms =
        pingLatencies[
          Math.min(pingLatencies.length - 1, Math.ceil(0.95 * pingLatencies.length) - 1)
        ] ?? 0;

      assert.ok(
        eventLoopP95Ms < 20,
        `Expected event-loop p95 delay < 20 ms during 2 MiB gzip, got ${eventLoopP95Ms.toFixed(2)} ms`,
      );
      assert.ok(
        pingP95Ms < 20,
        `Expected concurrent /ping p95 latency < 20 ms during 2 MiB gzip, got ${pingP95Ms.toFixed(2)} ms`,
      );
    } finally {
      gzipSyncSpy.mock.restore();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
