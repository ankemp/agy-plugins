import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  createSseReconnectLoop,
  parseSseBlock,
  readSseStream,
} from '../sidecars/review/shared/sse-client.mjs';

function makeMockResponseFromChunks(chunks, { onCancel, onReleaseLock } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  let cancelCount = 0;
  let releaseLockCount = 0;

  const reader = {
    async read() {
      if (idx < chunks.length) {
        const chunk = chunks[idx++];
        return {
          done: false,
          value: typeof chunk === 'string' ? encoder.encode(chunk) : chunk,
        };
      }
      return { done: true, value: undefined };
    },
    async cancel() {
      cancelCount += 1;
      onCancel?.();
    },
    releaseLock() {
      releaseLockCount += 1;
      onReleaseLock?.();
    },
  };

  return {
    response: {
      ok: true,
      body: {
        getReader: () => reader,
      },
    },
    get cancelCount() {
      return cancelCount;
    },
    get releaseLockCount() {
      return releaseLockCount;
    },
  };
}

describe('parseSseBlock', () => {
  test('parses event and multi-line data with optional space after colon and CR stripping', () => {
    assert.deepEqual(parseSseBlock('event: summary\r\ndata: line1\r\ndata:line2\r'), {
      event: 'summary',
      data: 'line1\nline2',
    });
  });

  test('defaults to message event when event field is omitted or empty', () => {
    assert.deepEqual(parseSseBlock('data: {"ok":true}'), {
      event: 'message',
      data: '{"ok":true}',
    });
    assert.deepEqual(parseSseBlock('event:\ndata: hello'), {
      event: 'message',
      data: 'hello',
    });
  });

  test('returns a single keepalive marker for comment-only blocks regardless of comment line count', () => {
    assert.deepEqual(parseSseBlock(': keepalive'), { keepalive: true });
    assert.deepEqual(parseSseBlock(': comment 1\n: comment 2\r\n: comment 3'), {
      keepalive: true,
    });
  });

  test('returns event payload rather than keepalive when comments accompany data lines', () => {
    assert.deepEqual(parseSseBlock(': preamble\nevent: snapshot\ndata: {"rev":1}'), {
      event: 'snapshot',
      data: '{"rev":1}',
    });
  });

  test('returns null for empty or field-only blocks without comments or data', () => {
    assert.equal(parseSseBlock(''), null);
    assert.equal(parseSseBlock('\r\n\n'), null);
    assert.equal(parseSseBlock('id: 42\nretry: 1000'), null);
  });
});

describe('readSseStream', () => {
  test('throws when response body is missing', async () => {
    await assert.rejects(
      readSseStream({ ok: true, body: null }, { onEvent: () => {} }),
      /SSE response missing readable body/,
    );
  });

  test('normalizes split CRLF boundaries and flushes dangling trailingCr at EOF', async () => {
    const events = [];
    let keepalives = 0;
    const mock = makeMockResponseFromChunks([
      ': ping 1\r',
      '\n: ping 2\r\n\r\n',
      'event: snapshot\r',
      '\ndata: {"a":1}\r',
      '\n\r\n',
      'event: final\r\ndata: {"eof":true}\r',
    ]);

    await readSseStream(mock.response, {
      onEvent: (ev) => events.push(ev),
      onKeepalive: () => {
        keepalives += 1;
      },
    });

    assert.equal(keepalives, 1, 'comment-only block with multiple comment lines fires once');
    assert.deepEqual(events, [
      { event: 'snapshot', data: '{"a":1}' },
      { event: 'final', data: '{"eof":true}' },
    ]);
    assert.equal(mock.cancelCount, 0, 'clean EOF does not cancel reader');
    assert.equal(mock.releaseLockCount, 1, 'clean EOF releases reader lock');
  });

  test('cancels reader and releases lock when onEvent throws', async () => {
    const mock = makeMockResponseFromChunks([
      'event: snapshot\ndata: {"a":1}\n\n',
      'event: snapshot\ndata: {"a":2}\n\n',
    ]);

    await assert.rejects(
      readSseStream(mock.response, {
        onEvent: () => {
          throw new Error('handler failure');
        },
      }),
      /handler failure/,
    );

    assert.equal(mock.cancelCount, 1, 'error cancels reader');
    assert.equal(mock.releaseLockCount, 1, 'error still releases reader lock');
  });

  test('cancels reader and releases lock when signal aborts during dispatch', async () => {
    const controller = new AbortController();
    const events = [];
    const mock = makeMockResponseFromChunks([
      'event: error\ndata: {"error":"stop"}\n\n',
      'event: snapshot\ndata: {"ignored":true}\n\n',
    ]);

    await readSseStream(mock.response, {
      signal: controller.signal,
      onEvent: (ev) => {
        events.push(ev);
        controller.abort();
      },
    });

    assert.deepEqual(events, [{ event: 'error', data: '{"error":"stop"}' }]);
    assert.equal(mock.cancelCount, 1, 'abort cancels reader');
    assert.equal(mock.releaseLockCount, 1, 'abort releases reader lock');
  });
});

describe('createSseReconnectLoop', () => {
  test('computes capped exponential backoff, supports delayOverride, and resets backoff', () => {
    const delays = [];
    const scheduled = [];
    let connectCount = 0;

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let nextId = 1;
    const timers = new Map();

    globalThis.setTimeout = (fn, delay) => {
      const id = nextId++;
      timers.set(id, { fn, delay });
      scheduled.push(delay);
      return id;
    };
    globalThis.clearTimeout = (id) => {
      timers.delete(id);
    };

    try {
      const loop = createSseReconnectLoop({
        baseMs: 1000,
        maxMs: 5000,
        onConnect: () => {
          connectCount += 1;
        },
        onScheduleReconnect: (delay) => {
          delays.push(delay);
        },
      });

      assert.equal(loop.scheduleReconnect(), true);
      assert.equal(loop.scheduleReconnect(), true);
      assert.equal(loop.scheduleReconnect(), true);
      assert.equal(loop.scheduleReconnect(), true);
      assert.deepEqual(delays, [1000, 2000, 4000, 5000]);

      // delayOverride does not advance exponential backoff.
      assert.equal(loop.scheduleReconnect(1234), true);
      assert.equal(delays.at(-1), 1234);
      assert.equal(timers.size, 1, 'scheduling replaces previous timer');

      // Firing the active timer invokes onConnect.
      const [{ fn }] = [...timers.values()];
      timers.clear();
      fn();
      assert.equal(connectCount, 1);

      // resetBackoff returns next exponential delay to baseMs.
      loop.resetBackoff();
      assert.equal(loop.scheduleReconnect(), true);
      assert.equal(delays.at(-1), 1000);

      loop.dispose();
      assert.equal(timers.size, 0, 'dispose clears pending timer');
      assert.equal(loop.scheduleReconnect(), false, 'disposed loop refuses scheduling');
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test('manages AbortController attempts, visibility pause/resume, syncVisibility, and dispose', () => {
    let hidden = false;
    let pauses = 0;
    let resumes = 0;
    const listeners = new Map();
    const visibilityTarget = {
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type, fn) {
        if (listeners.get(type) === fn) {
          listeners.delete(type);
        }
      },
    };

    const loop = createSseReconnectLoop({
      baseMs: 1000,
      maxMs: 15000,
      isHidden: () => hidden,
      visibilityTarget,
      onConnect: () => {},
      onPause: () => {
        pauses += 1;
      },
      onResume: () => {
        resumes += 1;
      },
    });

    loop.start();
    assert.equal(listeners.has('visibilitychange'), true);

    const first = loop.beginAttempt();
    assert.ok(first instanceof AbortController);
    assert.equal(loop.isCurrent(first), true);
    assert.equal(loop.isActive(), true);

    // Starting a second attempt aborts the first.
    const second = loop.beginAttempt();
    assert.equal(first.signal.aborted, true);
    assert.equal(loop.isCurrent(first), false);
    assert.equal(loop.isCurrent(second), true);

    // Visibility transition to hidden aborts current attempt and calls onPause.
    hidden = true;
    listeners.get('visibilitychange')();
    assert.equal(second.signal.aborted, true);
    assert.equal(loop.isActive(), false);
    assert.equal(loop.isPaused(), true);
    assert.equal(pauses, 1);

    // syncVisibility while still hidden does not double-pause.
    loop.syncVisibility();
    assert.equal(pauses, 1);

    // syncVisibility when becoming visible resumes once.
    hidden = false;
    loop.syncVisibility();
    assert.equal(loop.isPaused(), false);
    assert.equal(resumes, 1);

    // dispose removes visibility listener and aborts active controller.
    const third = loop.beginAttempt();
    loop.dispose();
    assert.equal(third.signal.aborted, true);
    assert.equal(listeners.has('visibilitychange'), false);
    assert.equal(loop.isCurrent(third), false);
  });
});
