import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import { parsePreviewPort, runPreviewCli } from '../src/index.mjs';

function createMockProc() {
  const proc = new EventEmitter();
  const exitCalls = [];
  proc.exit = (code) => {
    exitCalls.push(code);
  };
  return { proc, exitCalls };
}

function createMockLogger() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    log: (...args) => logs.push(args.join(' ')),
    error: (...args) => errors.push(args.join(' ')),
  };
}

describe('parsePreviewPort', () => {
  it('returns defaultPort when argv is empty and env.PORT is unset', () => {
    assert.equal(parsePreviewPort([], 4810, {}), 4810);
  });

  it('reads env.PORT when no --port flag is passed', () => {
    assert.equal(parsePreviewPort([], 4810, { PORT: '4900' }), 4900);
  });

  it('prefers --port and --port= over env.PORT', () => {
    assert.equal(parsePreviewPort(['--port', '4901'], 4810, { PORT: '4900' }), 4901);
    assert.equal(parsePreviewPort(['--port=4902'], 4810, { PORT: '4900' }), 4902);
  });

  it('accepts port 0 via --port and --port=', () => {
    assert.equal(parsePreviewPort(['--port', '0'], 4810, {}), 0);
    assert.equal(parsePreviewPort(['--port=0'], 4810, {}), 0);
  });

  it('throws on missing value, non-numeric, negative, and out-of-range ports', () => {
    assert.throws(() => parsePreviewPort(['--port'], 4810, {}), /--port|port/i);
    assert.throws(() => parsePreviewPort(['--port', '--other'], 4810, {}), /--port|port/i);
    assert.throws(() => parsePreviewPort(['--port', 'abc'], 4810, {}), /port/i);
    assert.throws(() => parsePreviewPort(['--port', '-1'], 4810, {}), /port/i);
    assert.throws(() => parsePreviewPort(['--port', '70000'], 4810, {}), /port/i);
  });
});

describe('runPreviewCli', () => {
  it('starts preview, prints URLs, and handles duplicate SIGINT idempotently', async () => {
    const { proc, exitCalls } = createMockProc();
    const logger = createMockLogger();
    const startedPorts = [];
    const printed = [];
    let closeCount = 0;
    let resolveClose;
    const closePromise = new Promise((resolve) => {
      resolveClose = resolve;
    });

    const preview = {
      url: 'http://127.0.0.1:4901',
      close: () => {
        closeCount += 1;
        return closePromise;
      },
    };

    await runPreviewCli({
      label: 'test-preview',
      defaultPort: 4810,
      argv: ['--port', '4901'],
      env: {},
      proc,
      logger,
      startPreview: async ({ port }) => {
        startedPorts.push(port);
        return preview;
      },
      printUrls: (p, log) => {
        printed.push({ preview: p, logger: log });
      },
    });

    assert.deepEqual(startedPorts, [4901]);
    assert.equal(printed.length, 1);
    assert.equal(printed[0].preview, preview);
    assert.equal(printed[0].logger, logger);
    assert.deepEqual(exitCalls, []);

    proc.emit('SIGINT');
    proc.emit('SIGINT');

    assert.equal(closeCount, 1);
    assert.deepEqual(exitCalls, []);

    resolveClose();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(closeCount, 1);
    assert.deepEqual(exitCalls, [0]);
    assert.deepEqual(logger.errors, []);
  });

  it('logs prefixed error and exits 1 without starting preview on invalid port', async () => {
    const { proc, exitCalls } = createMockProc();
    const logger = createMockLogger();
    let startCalled = false;

    await runPreviewCli({
      label: 'test-preview',
      defaultPort: 4810,
      argv: ['--port', 'abc'],
      env: {},
      proc,
      logger,
      startPreview: async () => {
        startCalled = true;
        return { close: async () => {} };
      },
      printUrls: () => {},
    });

    assert.equal(startCalled, false);
    assert.deepEqual(exitCalls, [1]);
    assert.equal(logger.errors.length, 1);
    assert.match(logger.errors[0], /^\[test-preview\] /);
  });
});
