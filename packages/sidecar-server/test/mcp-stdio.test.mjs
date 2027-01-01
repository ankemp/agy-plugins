import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import {
  MCP_PROTOCOL_VERSION,
  createJsonRpcMcpHandler,
  makeJsonRpcError,
  makeToolResult,
  parseDataDirArg,
  runStdioMcpServer,
} from '../src/index.mjs';

function createMockStdio() {
  const stdin = new PassThrough();
  const stdoutChunks = [];
  const stderrChunks = [];
  const stdout = {
    write(chunk) {
      stdoutChunks.push(String(chunk));
      return true;
    },
  };
  const stderr = {
    write(chunk) {
      stderrChunks.push(String(chunk));
      return true;
    },
  };
  const exitCalls = [];
  const proc = {
    exitCode: undefined,
    exit(code) {
      exitCalls.push(code);
    },
  };
  return {
    stdin,
    stdout,
    stderr,
    proc,
    stdoutChunks,
    stderrChunks,
    exitCalls,
    readStdoutLines() {
      return stdoutChunks
        .join('')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line));
    },
  };
}

describe('makeToolResult and makeJsonRpcError', () => {
  it('formats success and error tool results', () => {
    const ok = makeToolResult({ count: 2 });
    assert.deepEqual(ok, {
      content: [{ type: 'text', text: JSON.stringify({ count: 2 }, null, 2) }],
    });
    assert.equal('isError' in ok, false);

    const err = makeToolResult({ error: 'boom', code: 'EINVAL' }, true);
    assert.deepEqual(err, {
      content: [{ type: 'text', text: JSON.stringify({ error: 'boom', code: 'EINVAL' }, null, 2) }],
      isError: true,
    });
  });

  it('formats JSON-RPC 2.0 error responses', () => {
    assert.deepEqual(makeJsonRpcError(7, -32601, 'Method not found: foo'), {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32601, message: 'Method not found: foo' },
    });
  });
});

describe('parseDataDirArg', () => {
  it('parses --data-dir and --data-dir= arguments', () => {
    assert.deepEqual(parseDataDirArg([]), { dataDir: undefined });
    assert.deepEqual(parseDataDirArg(['--data-dir', '/tmp/a']), { dataDir: '/tmp/a' });
    assert.deepEqual(parseDataDirArg(['--data-dir=/tmp/b']), { dataDir: '/tmp/b' });
    assert.deepEqual(parseDataDirArg(['--data-dir']), { dataDir: undefined });
    assert.deepEqual(parseDataDirArg(['--data-dir', '/tmp/first', '--data-dir=/tmp/second']), {
      dataDir: '/tmp/second',
    });
  });
});

describe('createJsonRpcMcpHandler', () => {
  const serverInfo = { name: 'test-mcp', version: '1.2.3' };
  const tools = [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } }];

  function makeHandler(overrides = {}) {
    return createJsonRpcMcpHandler({
      serverInfo,
      tools,
      toolHandlers: {
        async echo(args) {
          return { echoed: args.text ?? '' };
        },
        async failCoded() {
          const err = new Error('bad input');
          err.code = 'EINVAL';
          throw err;
        },
        async failGeneric() {
          throw new Error('');
        },
      },
      ...overrides,
    });
  }

  it('rejects invalid JSON-RPC requests with -32600', async () => {
    const handle = makeHandler();
    assert.deepEqual(await handle(null), makeJsonRpcError(null, -32600, 'Invalid Request'));
    assert.deepEqual(await handle([]), makeJsonRpcError(null, -32600, 'Invalid Request'));
    assert.deepEqual(
      await handle({ jsonrpc: '1.0', id: 5, method: 'ping' }),
      makeJsonRpcError(5, -32600, 'Invalid Request'),
    );
    assert.deepEqual(
      await handle({ jsonrpc: '2.0', id: 6, method: '' }),
      makeJsonRpcError(6, -32600, 'Invalid Request'),
    );
  });

  it('suppresses responses for notifications', async () => {
    const handle = makeHandler();
    const res = await handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(res, null);
  });

  it('handles initialize, ping, tools/list, and unknown methods', async () => {
    const handle = makeHandler();

    assert.deepEqual(await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' }), {
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo,
      },
    });

    assert.deepEqual(await handle({ jsonrpc: '2.0', id: 2, method: 'ping' }), {
      jsonrpc: '2.0',
      id: 2,
      result: {},
    });

    assert.deepEqual(await handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), {
      jsonrpc: '2.0',
      id: 3,
      result: { tools },
    });

    assert.deepEqual(
      await handle({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }),
      makeJsonRpcError(4, -32601, 'Method not found: unknown/method'),
    );
  });

  it('dispatches tools/call and formats tool validation and execution errors', async () => {
    const handle = makeHandler();

    const ok = await handle({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'hello' } },
    });
    assert.equal(ok.result.isError, undefined);
    assert.deepEqual(JSON.parse(ok.result.content[0].text), { echoed: 'hello' });

    const defaultArgs = await handle({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'echo' },
    });
    assert.deepEqual(JSON.parse(defaultArgs.result.content[0].text), { echoed: '' });

    const badParams = await handle({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: ['not-an-object'],
    });
    assert.equal(badParams.result.isError, true);
    assert.deepEqual(JSON.parse(badParams.result.content[0].text), {
      error: 'tools/call params must be an object',
    });

    const unknownTool = await handle({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'toString', arguments: {} },
    });
    assert.equal(unknownTool.result.isError, true);
    assert.deepEqual(JSON.parse(unknownTool.result.content[0].text), {
      error: 'Unknown tool: toString',
    });

    const badArgs = await handle({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'echo', arguments: ['bad'] },
    });
    assert.equal(badArgs.result.isError, true);
    assert.deepEqual(JSON.parse(badArgs.result.content[0].text), {
      error: 'Tool arguments must be an object',
    });

    const codedErr = await handle({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'failCoded', arguments: {} },
    });
    assert.equal(codedErr.result.isError, true);
    assert.deepEqual(JSON.parse(codedErr.result.content[0].text), {
      error: 'bad input',
      code: 'EINVAL',
    });

    const genericErr = await handle({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'failGeneric', arguments: {} },
    });
    assert.equal(genericErr.result.isError, true);
    assert.deepEqual(JSON.parse(genericErr.result.content[0].text), {
      error: 'Tool execution failed',
      code: 'INTERNAL_ERROR',
    });
  });
});

describe('runStdioMcpServer', () => {
  it('validates required serverName and handleJsonRpcMessage options', () => {
    assert.throws(
      () => runStdioMcpServer({ serverName: '', handleJsonRpcMessage: async () => null }),
      /serverName/,
    );
    assert.throws(
      () => runStdioMcpServer({ serverName: 'demo', handleJsonRpcMessage: null }),
      /handleJsonRpcMessage/,
    );
  });

  it('frames newline-delimited messages, handles parse errors, and processes trailing EOF buffer', async () => {
    const io = createMockStdio();
    const handle = createJsonRpcMcpHandler({
      serverInfo: { name: 'demo-plugin', version: '0.1.0' },
      tools: [],
      toolHandlers: {},
    });

    runStdioMcpServer({
      serverName: 'demo-plugin',
      handleJsonRpcMessage: handle,
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      proc: io.proc,
    });

    io.stdin.write('   \r\n');
    io.stdin.write('{invalid json\n');
    io.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\r\n');
    io.stdin.write('{"jsonrpc":"2.0","id":1,"method":"pi');
    io.stdin.write('ng"}\n');
    // Trailing line without newline should still be processed on EOF.
    io.stdin.end('{"jsonrpc":"2.0","id":2,"method":"ping"}');

    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(io.readStdoutLines(), [
      makeJsonRpcError(null, -32700, 'Parse error'),
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: {} },
    ]);
    assert.equal(io.proc.exitCode, 0);
    assert.deepEqual(io.exitCalls, []);
    assert.deepEqual(io.stderrChunks, []);
  });

  it('waits for in-flight promises on stdin EOF before setting proc.exitCode = 0', async () => {
    const io = createMockStdio();
    let releaseTask;
    const gate = new Promise((resolve) => {
      releaseTask = resolve;
    });

    runStdioMcpServer({
      serverName: 'slow-plugin',
      handleJsonRpcMessage: async (msg) => {
        await gate;
        return { jsonrpc: '2.0', id: msg.id, result: { ok: true } };
      },
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      proc: io.proc,
    });

    io.stdin.end('{"jsonrpc":"2.0","id":9,"method":"ping"}\n');
    await new Promise((resolve) => setImmediate(resolve));

    // Stdin ended, but in-flight request has not settled yet.
    assert.equal(io.proc.exitCode, undefined);
    assert.deepEqual(io.exitCalls, []);

    releaseTask();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(io.readStdoutLines(), [{ jsonrpc: '2.0', id: 9, result: { ok: true } }]);
    assert.equal(io.proc.exitCode, 0);
    assert.deepEqual(io.exitCalls, []);
  });

  it('prefixes request and stdin errors with serverName', async () => {
    const io = createMockStdio();
    const fakeStdin = new EventEmitter();

    runStdioMcpServer({
      serverName: 'custom-plugin',
      handleJsonRpcMessage: async () => {
        throw new Error('handler exploded');
      },
      stdin: fakeStdin,
      stdout: io.stdout,
      stderr: io.stderr,
      proc: io.proc,
    });

    fakeStdin.emit('data', '{"jsonrpc":"2.0","id":42,"method":"ping"}\n');
    fakeStdin.emit('data', '{"jsonrpc":"2.0","method":"notifications/boom"}\n');
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(io.readStdoutLines(), [makeJsonRpcError(42, -32603, 'Internal error')]);
    assert.equal(io.stderrChunks.length, 2);
    assert.match(io.stderrChunks[0], /^custom-plugin MCP request error: /);
    assert.match(io.stderrChunks[1], /^custom-plugin MCP request error: /);

    fakeStdin.emit('error', new Error('broken pipe'));
    assert.match(io.stderrChunks[2], /^custom-plugin MCP stdin error: /);
    assert.deepEqual(io.exitCalls, [1]);
  });
});
