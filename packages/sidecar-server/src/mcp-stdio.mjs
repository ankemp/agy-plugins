export const MCP_PROTOCOL_VERSION = '2024-11-05';

/**
 * Format a JSON-serializable MCP tool result payload.
 * @param {unknown} payload
 * @param {boolean} [isError=false]
 */
export function makeToolResult(payload, isError = false) {
  const result = {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
  if (isError) {
    result.isError = true;
  }
  return result;
}

/**
 * Format a JSON-RPC 2.0 error response object.
 * @param {string | number | null} id
 * @param {number} code
 * @param {string} message
 */
export function makeJsonRpcError(id, code, message) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

/**
 * Create a JSON-RPC 2.0 MCP message handler supporting `initialize`, `ping`,
 * `tools/list`, and `tools/call`.
 * @param {{
 *   serverInfo: { name: string, version: string },
 *   tools: Array<Record<string, unknown>>,
 *   toolHandlers: Record<string, (args: Record<string, unknown>) => Promise<unknown> | unknown>,
 *   protocolVersion?: string,
 * }} options
 */
export function createJsonRpcMcpHandler({
  serverInfo,
  tools,
  toolHandlers,
  protocolVersion = MCP_PROTOCOL_VERSION,
}) {
  async function handleToolCall(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return makeToolResult({ error: 'tools/call params must be an object' }, true);
    }
    const toolName = params.name;
    if (typeof toolName !== 'string' || !Object.hasOwn(toolHandlers, toolName)) {
      return makeToolResult({ error: `Unknown tool: ${String(toolName)}` }, true);
    }
    if (
      params.arguments !== undefined &&
      (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
    ) {
      return makeToolResult({ error: 'Tool arguments must be an object' }, true);
    }

    const args = params.arguments || {};
    try {
      const output = await toolHandlers[toolName](args);
      return makeToolResult(output, false);
    } catch (error) {
      return makeToolResult(
        {
          error: error?.message || 'Tool execution failed',
          code: error?.code || 'INTERNAL_ERROR',
        },
        true,
      );
    }
  }

  return async function handleJsonRpcMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      const errId = msg && typeof msg === 'object' && msg.id !== undefined ? msg.id : null;
      return makeJsonRpcError(errId, -32600, 'Invalid Request');
    }

    if (typeof msg.method !== 'string' || msg.method.length === 0) {
      const errId = msg.id !== undefined ? msg.id : null;
      return makeJsonRpcError(errId, -32600, 'Invalid Request');
    }

    // Notifications carry no id and must not receive a JSON-RPC response.
    if (msg.id === undefined) {
      return null;
    }

    switch (msg.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: {
              tools: {},
            },
            serverInfo,
          },
        };

      case 'ping':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        };

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools,
          },
        };

      case 'tools/call':
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: await handleToolCall(msg.params),
        };

      default:
        return makeJsonRpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  };
}

/**
 * Parse `--data-dir <path>` or `--data-dir=<path>` from CLI arguments.
 * @param {string[]} [argv=process.argv.slice(2)]
 * @returns {{ dataDir: string | undefined }}
 */
export function parseDataDirArg(argv = process.argv.slice(2)) {
  let dataDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && i + 1 < argv.length) {
      dataDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    }
  }
  return { dataDir };
}

/**
 * Run a newline-delimited JSON-RPC 2.0 MCP server over stdio.
 * Tracks in-flight request promises and sets `proc.exitCode = 0` on stdin EOF
 * so large stdout responses flush cleanly without truncation.
 * @param {{
 *   serverName: string,
 *   handleJsonRpcMessage: (msg: unknown) => Promise<unknown> | unknown,
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: Pick<NodeJS.WritableStream, 'write'>,
 *   stderr?: Pick<NodeJS.WritableStream, 'write'>,
 *   proc?: Pick<NodeJS.Process, 'exit' | 'exitCode'>,
 * }} options
 */
export function runStdioMcpServer({
  serverName,
  handleJsonRpcMessage,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  proc = process,
}) {
  if (typeof serverName !== 'string' || serverName.trim().length === 0) {
    throw new Error('runStdioMcpServer requires a non-empty serverName');
  }
  if (typeof handleJsonRpcMessage !== 'function') {
    throw new Error('runStdioMcpServer requires a handleJsonRpcMessage function');
  }

  const inFlight = new Set();
  let stdinBuffer = '';
  let stdinEnded = false;

  function writeResponse(payload) {
    stdout.write(`${JSON.stringify(payload)}\n`);
  }

  function processLine(rawLine) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) {
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeResponse(makeJsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    const task = Promise.resolve()
      .then(() => handleJsonRpcMessage(parsed))
      .then((response) => {
        if (response !== null) {
          writeResponse(response);
        }
      })
      .catch((error) => {
        stderr.write(`${serverName} MCP request error: ${error?.stack || error}\n`);
        const errId =
          parsed && typeof parsed === 'object' && parsed.id !== undefined ? parsed.id : null;
        if (errId !== null) {
          writeResponse(makeJsonRpcError(errId, -32603, 'Internal error'));
        }
      })
      .finally(() => {
        inFlight.delete(task);
        if (stdinEnded && inFlight.size === 0) {
          proc.exitCode = 0;
        }
      });

    inFlight.add(task);
  }

  stdin.setEncoding?.('utf8');
  stdin.on('data', (chunk) => {
    stdinBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIdx = stdinBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = stdinBuffer.slice(0, newlineIdx);
      stdinBuffer = stdinBuffer.slice(newlineIdx + 1);
      processLine(line);
      newlineIdx = stdinBuffer.indexOf('\n');
    }
  });

  stdin.on('end', () => {
    stdinEnded = true;
    if (stdinBuffer.trim().length > 0) {
      const trailing = stdinBuffer;
      stdinBuffer = '';
      processLine(trailing);
    }
    if (inFlight.size === 0) {
      proc.exitCode = 0;
    }
  });

  stdin.on('error', (error) => {
    stderr.write(`${serverName} MCP stdin error: ${error?.stack || error}\n`);
    proc.exit(1);
  });
}
