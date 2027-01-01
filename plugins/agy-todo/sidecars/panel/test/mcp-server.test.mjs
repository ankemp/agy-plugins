import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createMcpServer } from '../../../mcp/server.mjs';

const SERVER_PATH = resolve(import.meta.dirname, '../../../mcp/server.mjs');

function makeTempDir(prefix = 'agy-todo-mcp-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createMcpClient(t, { dataDir, extraArgs = [], env = {} } = {}) {
  const spawnEnv = { ...process.env };
  if (dataDir !== undefined) {
    spawnEnv.AGY_TODO_DATA_DIR = dataDir;
  }
  Object.assign(spawnEnv, env);

  const child = spawn(process.execPath, [SERVER_PATH, ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: spawnEnv,
  });

  const stdoutLines = [];
  const stderrChunks = [];
  const pending = new Map();
  const anyResponses = [];
  let stdoutBuffer = '';
  let nextId = 1;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    let idx = stdoutBuffer.indexOf('\n');
    while (idx !== -1) {
      const rawLine = stdoutBuffer.slice(0, idx).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (rawLine.length > 0) {
        stdoutLines.push(rawLine);
        const msg = JSON.parse(rawLine);
        if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        } else {
          anyResponses.push(msg);
        }
      }
      idx = stdoutBuffer.indexOf('\n');
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk);
  });

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  t.after(async () => {
    for (const { reject } of pending.values()) {
      reject(new Error('MCP client closed before response arrived'));
    }
    pending.clear();
    if (!child.killed && child.exitCode === null) {
      child.stdin.end();
      const settled = await Promise.race([
        exitPromise.then(() => true),
        new Promise((r) => setTimeout(() => r(false), 1000)),
      ]);
      if (!settled) {
        child.kill('SIGTERM');
        await exitPromise;
      }
    }
  });

  function sendRaw(line) {
    child.stdin.write(`${line}\n`);
  }

  function request(method, params) {
    const id = nextId;
    nextId += 1;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `Timed out waiting for response to ${method} (id=${id}). stderr=${stderrChunks.join('')}`,
          ),
        );
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      sendRaw(JSON.stringify(payload));
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) {
      payload.params = params;
    }
    sendRaw(JSON.stringify(payload));
  }

  async function waitForNullIdResponse() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const idx = anyResponses.findIndex((m) => m.id === null);
      if (idx !== -1) {
        return anyResponses.splice(idx, 1)[0];
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(
      `Timed out waiting for null-id parse error response. stderr=${stderrChunks.join('')}`,
    );
  }

  function assertAllStdoutLinesValidJson() {
    assert.ok(stdoutLines.length > 0, 'Expected at least one stdout JSON-RPC line');
    for (const line of stdoutLines) {
      assert.doesNotThrow(() => JSON.parse(line), `Invalid JSON on stdout: ${line}`);
    }
  }

  return {
    request,
    notify,
    sendRaw,
    waitForNullIdResponse,
    assertAllStdoutLinesValidJson,
    stdoutLines,
    stderrChunks,
  };
}

function parseToolResult(rpcResponse) {
  assert.equal(
    rpcResponse.error,
    undefined,
    `Unexpected JSON-RPC error: ${JSON.stringify(rpcResponse.error)}`,
  );
  assert.ok(rpcResponse.result, 'Expected JSON-RPC result');
  assert.ok(Array.isArray(rpcResponse.result.content), 'Expected result.content array');
  assert.equal(rpcResponse.result.content[0]?.type, 'text');
  return {
    isError: Boolean(rpcResponse.result.isError),
    text: rpcResponse.result.content[0].text,
    data: JSON.parse(rpcResponse.result.content[0].text),
  };
}

test('MCP server handles initialize, ping, tools/list, files, scratchpad, and error cases over stdio', async (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'project-repo');
  mkdirSync(projectDir, { recursive: true });
  const workspaceUri = pathToFileURL(projectDir).href;

  const client = createMcpClient(t, { dataDir });

  // 1. initialize + notifications/initialized + ping
  const initResp = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  assert.equal(initResp.jsonrpc, '2.0');
  assert.equal(initResp.result.protocolVersion, '2024-11-05');
  assert.equal(initResp.result.serverInfo.name, 'agy-todo');
  assert.ok(initResp.result.capabilities?.tools);

  client.notify('notifications/initialized');

  const pingResp = await client.request('ping');
  assert.deepEqual(pingResp.result, {});

  // 2. tools/list returns all 13 tools with schemas
  const listToolsResp = await client.request('tools/list');
  const toolNames = listToolsResp.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, [
    'save_file',
    'edit_file',
    'list_files',
    'read_file',
    'get_scratchpad',
    'add_todo',
    'toggle_todo',
    'update_todo',
    'move_todo',
    'delete_todo',
    'configure_board',
    'append_notes',
    'add_link',
  ]);
  for (const tool of listToolsResp.result.tools) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema?.type, 'object');
  }
  const toolsByName = new Map(listToolsResp.result.tools.map((tool) => [tool.name, tool]));
  const expectedWriteScope = {
    type: 'string',
    enum: ['project', 'global'],
    default: 'project',
    description:
      'Storage scope ("project" requires workspaceUri; "global" is shared across projects).',
  };
  const expectedReadScope = {
    type: 'string',
    enum: ['project', 'global'],
    default: 'project',
    description: 'Storage scope.',
  };
  const expectedScopedWorkspaceUri = {
    type: 'string',
    description: 'Workspace filesystem path or file:// URI (required when scope is "project").',
  };
  const expectedWorkspaceUri = {
    type: 'string',
    description: 'Workspace filesystem path or file:// URI.',
  };
  const expectedTodoId = {
    type: 'string',
    description: 'Todo item ID (e.g., tod_...).',
  };

  for (const name of ['save_file', 'edit_file']) {
    const props = toolsByName.get(name).inputSchema.properties;
    assert.deepEqual(props.scope, expectedWriteScope);
    assert.deepEqual(props.workspaceUri, expectedScopedWorkspaceUri);
  }
  for (const name of ['list_files', 'read_file']) {
    const props = toolsByName.get(name).inputSchema.properties;
    assert.deepEqual(props.scope, expectedReadScope);
    assert.deepEqual(props.workspaceUri, expectedScopedWorkspaceUri);
  }
  for (const [name, description] of [
    ['save_file', 'Content encoding.'],
    ['read_file', 'Output content encoding.'],
  ]) {
    const encoding = toolsByName.get(name).inputSchema.properties.encoding;
    assert.deepEqual(encoding, {
      type: 'string',
      enum: ['utf8', 'base64'],
      default: 'utf8',
      description,
    });
    assert.deepEqual(Object.keys(encoding), ['type', 'enum', 'default', 'description']);
  }
  for (const name of [
    'get_scratchpad',
    'add_todo',
    'toggle_todo',
    'update_todo',
    'move_todo',
    'delete_todo',
    'configure_board',
    'append_notes',
    'add_link',
  ]) {
    const props = toolsByName.get(name).inputSchema.properties;
    assert.deepEqual(props.workspaceUri, expectedWorkspaceUri);
  }
  for (const name of ['toggle_todo', 'update_todo', 'move_todo', 'delete_todo']) {
    const props = toolsByName.get(name).inputSchema.properties;
    assert.deepEqual(props.id, expectedTodoId);
  }

  // Shared schema property constants are frozen against runtime mutation
  const inProcessTools = new Map(
    createMcpServer({ dataDir }).tools.map((tool) => [tool.name, tool]),
  );
  for (const prop of [
    inProcessTools.get('save_file').inputSchema.properties.scope,
    inProcessTools.get('save_file').inputSchema.properties.scope.enum,
    inProcessTools.get('list_files').inputSchema.properties.scope,
    inProcessTools.get('save_file').inputSchema.properties.workspaceUri,
    inProcessTools.get('save_file').inputSchema.properties.encoding,
    inProcessTools.get('save_file').inputSchema.properties.encoding.enum,
    inProcessTools.get('read_file').inputSchema.properties.encoding,
    inProcessTools.get('get_scratchpad').inputSchema.properties.workspaceUri,
    inProcessTools.get('toggle_todo').inputSchema.properties.id,
  ]) {
    assert.equal(Object.isFrozen(prop), true);
  }

  // 3. save_file defaults extensionless non-dotfiles to .md, auto-renames, supports overwrite, keeps projectDir clean
  const save1 = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'architecture-notes',
        content: '# Architecture\nInitial draft\n',
        workspaceUri,
      },
    }),
  );
  assert.equal(save1.isError, false);
  assert.equal(save1.data.scope, 'project');
  assert.equal(save1.data.savedFile.name, 'architecture-notes.md');
  assert.equal(save1.data.renamed, false);
  assert.equal(save1.data.overwritten, false);
  assert.equal(save1.data.appended, false);
  assert.deepEqual(readdirSync(projectDir), []);
  assert.equal(existsSync(save1.data.savedFile.path), true);

  const save2 = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'architecture-notes',
        content: '# Architecture\nSecond file\n',
        workspaceUri,
      },
    }),
  );
  assert.equal(save2.isError, false);
  assert.equal(save2.data.savedFile.name, 'architecture-notes-2.md');
  assert.equal(save2.data.renamed, true);
  assert.equal(save2.data.overwritten, false);
  assert.equal(save2.data.appended, false);

  const save3 = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'architecture-notes',
        content: '# Architecture\nOverwritten v3\n',
        workspaceUri,
        overwrite: true,
      },
    }),
  );
  assert.equal(save3.isError, false);
  assert.equal(save3.data.savedFile.name, 'architecture-notes.md');
  assert.equal(save3.data.renamed, false);
  assert.equal(save3.data.overwritten, true);
  assert.equal(save3.data.appended, false);

  // 4. list_files & read_file in project and global scopes
  const listedProject = parseToolResult(
    await client.request('tools/call', {
      name: 'list_files',
      arguments: { scope: 'project', workspaceUri },
    }),
  );
  assert.equal(listedProject.isError, false);
  assert.deepEqual(listedProject.data.files.map((f) => f.name).sort(), [
    'architecture-notes-2.md',
    'architecture-notes.md',
  ]);

  const readProject = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: { filename: 'architecture-notes.md', scope: 'project', workspaceUri },
    }),
  );
  assert.equal(readProject.isError, false);
  assert.equal(readProject.data.content, '# Architecture\nOverwritten v3\n');
  assert.equal(readProject.data.encoding, 'utf8');

  // global scope works without workspaceUri
  const saveGlobal = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'global-memo',
        content: 'Shared across workspaces',
        scope: 'global',
      },
    }),
  );
  assert.equal(saveGlobal.isError, false);
  assert.equal(saveGlobal.data.scope, 'global');
  assert.equal(saveGlobal.data.savedFile.name, 'global-memo.md');

  const listedGlobal = parseToolResult(
    await client.request('tools/call', {
      name: 'list_files',
      arguments: { scope: 'global' },
    }),
  );
  assert.equal(listedGlobal.data.files.length, 1);
  assert.equal(listedGlobal.data.files[0].name, 'global-memo.md');

  const readGlobal = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: { filename: 'global-memo.md', scope: 'global' },
    }),
  );
  assert.equal(readGlobal.data.content, 'Shared across workspaces');

  // Dotfile and explicit extension are not given an extra .md suffix, and base64 round-trips
  const rawBytes = Buffer.from([0x00, 0x7f, 0xff, 0x42]);
  const dotSave = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: '.env',
        content: 'KEY=VALUE\n',
        scope: 'global',
      },
    }),
  );
  assert.equal(dotSave.data.savedFile.name, '.env');

  const binSave = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'blob.bin',
        content: rawBytes.toString('base64'),
        encoding: 'base64',
        scope: 'global',
      },
    }),
  );
  assert.equal(binSave.data.savedFile.name, 'blob.bin');

  const binRead = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: {
        filename: 'blob.bin',
        encoding: 'base64',
        scope: 'global',
      },
    }),
  );
  assert.equal(binRead.data.encoding, 'base64');
  assert.equal(binRead.data.content, rawBytes.toString('base64'));

  // 4b. save_file(append), edit_file, and read_file line/byte slicing
  const appendCreate = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'append-log',
        content: 'entry-1\n',
        workspaceUri,
        append: true,
      },
    }),
  );
  assert.equal(appendCreate.isError, false);
  assert.equal(appendCreate.data.savedFile.name, 'append-log.md');
  assert.equal(appendCreate.data.renamed, false);
  assert.equal(appendCreate.data.overwritten, false);
  assert.equal(appendCreate.data.appended, false);

  const appendSecond = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'append-log',
        content: 'entry-2\n',
        workspaceUri,
        append: true,
      },
    }),
  );
  assert.equal(appendSecond.isError, false);
  assert.equal(appendSecond.data.savedFile.name, 'append-log.md');
  assert.equal(appendSecond.data.renamed, false);
  assert.equal(appendSecond.data.overwritten, false);
  assert.equal(appendSecond.data.appended, true);

  const readAppended = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: {
        filename: 'append-log.md',
        workspaceUri,
      },
    }),
  );
  assert.equal(readAppended.isError, false);
  assert.equal(readAppended.data.content, 'entry-1\nentry-2\n');

  const saveForEdit = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: {
        filename: 'edit-target',
        content: 'alpha\n- [ ] task\n- [ ] task\nomega\n',
        workspaceUri,
      },
    }),
  );
  assert.equal(saveForEdit.isError, false);
  assert.equal(saveForEdit.data.savedFile.name, 'edit-target.md');

  const editProjectMulti = parseToolResult(
    await client.request('tools/call', {
      name: 'edit_file',
      arguments: {
        filename: 'edit-target.md',
        target: '- [ ] task',
        replacement: '- [x] task',
        workspaceUri,
      },
    }),
  );
  assert.equal(editProjectMulti.isError, false);
  assert.equal(editProjectMulti.data.scope, 'project');
  assert.equal(editProjectMulti.data.file.name, 'edit-target.md');
  assert.equal(editProjectMulti.data.replacements, 2);

  const readEditedProject = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: {
        filename: 'edit-target.md',
        workspaceUri,
      },
    }),
  );
  assert.equal(readEditedProject.isError, false);
  assert.equal(readEditedProject.data.content, 'alpha\n- [x] task\n- [x] task\nomega\n');
  assert.equal(readEditedProject.data.totalLines, 4);
  assert.equal(readEditedProject.data.startLine, 1);
  assert.equal(readEditedProject.data.endLine, 4);
  assert.equal(readEditedProject.data.truncated, false);

  const editGlobalSingle = parseToolResult(
    await client.request('tools/call', {
      name: 'edit_file',
      arguments: {
        filename: 'global-memo.md',
        target: 'Shared across',
        replacement: 'Available in',
        scope: 'global',
      },
    }),
  );
  assert.equal(editGlobalSingle.isError, false);
  assert.equal(editGlobalSingle.data.scope, 'global');
  assert.equal(editGlobalSingle.data.file.name, 'global-memo.md');
  assert.equal(editGlobalSingle.data.replacements, 1);

  const readEditedGlobal = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: {
        filename: 'global-memo.md',
        scope: 'global',
      },
    }),
  );
  assert.equal(readEditedGlobal.isError, false);
  assert.equal(readEditedGlobal.data.content, 'Available in workspaces');

  const readSliced = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: {
        filename: 'edit-target.md',
        scope: 'project',
        workspaceUri,
        startLine: 2,
        endLine: 3,
      },
    }),
  );
  assert.equal(readSliced.isError, false);
  assert.equal(readSliced.data.content, '- [x] task\n- [x] task\n');
  assert.equal(readSliced.data.totalLines, 4);
  assert.equal(readSliced.data.startLine, 2);
  assert.equal(readSliced.data.endLine, 3);
  assert.equal(readSliced.data.truncated, false);

  const readByteOffset = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: {
        filename: 'edit-target.md',
        scope: 'project',
        workspaceUri,
        startLine: 1,
        endLine: 1,
        byteOffset: 2,
      },
    }),
  );
  assert.equal(readByteOffset.isError, false);
  assert.equal(readByteOffset.data.content, 'pha\n');
  assert.equal(readByteOffset.data.startLine, 1);
  assert.equal(readByteOffset.data.endLine, 1);

  // 5. scratchpad tools: add_todo, toggle_todo, append_notes, add_link, get_scratchpad
  const addedTodo = parseToolResult(
    await client.request('tools/call', {
      name: 'add_todo',
      arguments: { workspaceUri, text: 'Ship MCP server' },
    }),
  );
  assert.equal(addedTodo.isError, false);
  assert.equal(addedTodo.data.todos.length, 1);
  const todoId = addedTodo.data.todos[0].id;
  assert.equal(addedTodo.data.todos[0].done, false);

  const toggledTodo = parseToolResult(
    await client.request('tools/call', {
      name: 'toggle_todo',
      arguments: { workspaceUri, id: todoId, done: true },
    }),
  );
  assert.equal(toggledTodo.isError, false);
  assert.equal(toggledTodo.data.todos[0].done, true);

  const notes1 = parseToolResult(
    await client.request('tools/call', {
      name: 'append_notes',
      arguments: { workspaceUri, text: 'First paragraph' },
    }),
  );
  assert.equal(notes1.data.notes, 'First paragraph');

  const notes2 = parseToolResult(
    await client.request('tools/call', {
      name: 'append_notes',
      arguments: { workspaceUri, text: 'Second paragraph', mode: 'append' },
    }),
  );
  assert.equal(notes2.data.notes, 'First paragraph\n\nSecond paragraph');

  const notes3 = parseToolResult(
    await client.request('tools/call', {
      name: 'append_notes',
      arguments: { workspaceUri, text: 'Replaced notes', mode: 'replace' },
    }),
  );
  assert.equal(notes3.data.notes, 'Replaced notes');

  const linked = parseToolResult(
    await client.request('tools/call', {
      name: 'add_link',
      arguments: { workspaceUri, label: 'Docs', url: 'https://example.com/docs' },
    }),
  );
  assert.equal(linked.data.links.length, 1);
  assert.equal(linked.data.links[0].label, 'Docs');
  assert.equal(linked.data.links[0].url, 'https://example.com/docs');

  const linkedDefaultLabel = parseToolResult(
    await client.request('tools/call', {
      name: 'add_link',
      arguments: { workspaceUri, url: 'https://docs.example.org/guide' },
    }),
  );
  assert.equal(linkedDefaultLabel.data.links.length, 2);
  assert.equal(linkedDefaultLabel.data.links[1].label, 'docs.example.org');

  const pad = parseToolResult(
    await client.request('tools/call', {
      name: 'get_scratchpad',
      arguments: { workspaceUri },
    }),
  );
  assert.equal(pad.data.todos.length, 1);
  assert.equal(pad.data.todos[0].done, true);
  assert.equal(pad.data.notes, 'Replaced notes');
  assert.equal(pad.data.links.length, 2);

  // 6. Error handling: missing workspaceUri on project scope, invalid append_notes args, missing file, unknown tool, invalid JSON -32700 + survival
  const missingWsResp = await client.request('tools/call', {
    name: 'save_file',
    arguments: { filename: 'orphan.md', content: 'oops', scope: 'project' },
  });
  assert.equal(missingWsResp.result.isError, true);

  const badModeResp = await client.request('tools/call', {
    name: 'append_notes',
    arguments: { workspaceUri, text: 'hello', mode: 'prepend' },
  });
  assert.equal(badModeResp.result.isError, true);

  const badTextResp = await client.request('tools/call', {
    name: 'append_notes',
    arguments: { workspaceUri, text: 42 },
  });
  assert.equal(badTextResp.result.isError, true);

  const missingFileResp = await client.request('tools/call', {
    name: 'read_file',
    arguments: { filename: 'does-not-exist.md', scope: 'global' },
  });
  assert.equal(missingFileResp.result.isError, true);

  const overwriteAndAppendResp = await client.request('tools/call', {
    name: 'save_file',
    arguments: {
      filename: 'append-log',
      content: 'conflict',
      workspaceUri,
      overwrite: true,
      append: true,
    },
  });
  assert.equal(overwriteAndAppendResp.result.isError, true);

  const editMissingTargetResp = await client.request('tools/call', {
    name: 'edit_file',
    arguments: {
      filename: 'edit-target.md',
      target: 'does-not-exist-in-file',
      replacement: 'x',
      workspaceUri,
    },
  });
  assert.equal(editMissingTargetResp.result.isError, true);

  const editMissingFileResp = await client.request('tools/call', {
    name: 'edit_file',
    arguments: {
      filename: 'does-not-exist.md',
      target: 'a',
      replacement: 'b',
      scope: 'global',
    },
  });
  assert.equal(editMissingFileResp.result.isError, true);

  const editBinaryFileResp = await client.request('tools/call', {
    name: 'edit_file',
    arguments: {
      filename: 'blob.bin',
      target: 'B',
      replacement: 'C',
      scope: 'global',
    },
  });
  assert.equal(editBinaryFileResp.result.isError, true);

  const verifyUntouchedAfterErr = parseToolResult(
    await client.request('tools/call', {
      name: 'read_file',
      arguments: { filename: 'edit-target.md', workspaceUri },
    }),
  );
  assert.equal(verifyUntouchedAfterErr.data.content, 'alpha\n- [x] task\n- [x] task\nomega\n');

  const readInvalidStartResp = await client.request('tools/call', {
    name: 'read_file',
    arguments: { filename: 'edit-target.md', workspaceUri, startLine: 0 },
  });
  assert.equal(readInvalidStartResp.result.isError, true);

  const readInvalidRangeResp = await client.request('tools/call', {
    name: 'read_file',
    arguments: { filename: 'edit-target.md', workspaceUri, startLine: 3, endLine: 2 },
  });
  assert.equal(readInvalidRangeResp.result.isError, true);

  const readOutOfBoundsStartResp = await client.request('tools/call', {
    name: 'read_file',
    arguments: { filename: 'edit-target.md', workspaceUri, startLine: 99 },
  });
  assert.equal(readOutOfBoundsStartResp.result.isError, true);

  const readBase64SliceResp = await client.request('tools/call', {
    name: 'read_file',
    arguments: { filename: 'blob.bin', scope: 'global', encoding: 'base64', startLine: 1 },
  });
  assert.equal(readBase64SliceResp.result.isError, true);

  const unknownToolResp = await client.request('tools/call', {
    name: 'nonexistent_tool',
    arguments: {},
  });
  assert.equal(unknownToolResp.result.isError, true);

  client.sendRaw('{not valid json');
  const parseErrResp = await client.waitForNullIdResponse();
  assert.equal(parseErrResp.jsonrpc, '2.0');
  assert.equal(parseErrResp.id, null);
  assert.equal(parseErrResp.error?.code, -32700);

  // Server remains alive after parse error
  const pingAfterErr = await client.request('ping');
  assert.deepEqual(pingAfterErr.result, {});

  client.assertAllStdoutLinesValidJson();
});

test('MCP server supports --data-dir CLI argument', async (t) => {
  const root = makeTempDir('agy-todo-mcp-cli-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cliDataDir = join(root, 'cli-data');

  const client = createMcpClient(t, {
    extraArgs: ['--data-dir', cliDataDir],
    env: { AGY_TODO_DATA_DIR: '' },
  });

  await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });

  const saved = parseToolResult(
    await client.request('tools/call', {
      name: 'save_file',
      arguments: { filename: 'cli-flag.md', content: 'from --data-dir', scope: 'global' },
    }),
  );
  assert.equal(saved.isError, false);
  assert.ok(saved.data.savedFile.path.startsWith(cliDataDir));
  assert.equal(existsSync(saved.data.savedFile.path), true);
  client.assertAllStdoutLinesValidJson();
});

test('kanban card and board MCP tools', async (t) => {
  const root = makeTempDir('agy-todo-mcp-kanban-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'kanban-repo');
  mkdirSync(projectDir, { recursive: true });
  const workspaceUri = pathToFileURL(projectDir).href;

  const client = createMcpClient(t, { dataDir });

  await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });

  // 1. add_todo with description and lane materializes board in 'list' mode (never auto-flips to 'kanban')
  const added1 = parseToolResult(
    await client.request('tools/call', {
      name: 'add_todo',
      arguments: {
        workspaceUri,
        text: 'Design schema',
        description: 'Document additive v1 board keys',
        lane: 'Review',
      },
    }),
  );
  assert.equal(added1.isError, false);
  assert.equal(added1.data.board.mode, 'list');
  assert.equal(added1.data.todos.length, 1);
  const card1 = added1.data.todos[0];
  assert.equal(card1.text, 'Design schema');
  assert.equal(card1.description, 'Document additive v1 board keys');
  assert.equal(card1.laneId, 'lane_review');
  assert.equal(card1.done, false);

  const added2 = parseToolResult(
    await client.request('tools/call', {
      name: 'add_todo',
      arguments: {
        workspaceUri,
        text: 'Write tests',
        lane: 'in progress',
      },
    }),
  );
  assert.equal(added2.isError, false);
  const card2 = added2.data.todos.find((item) => item.text === 'Write tests');
  assert.ok(card2);
  assert.equal(card2.laneId, 'lane_in_progress');
  assert.equal(card2.description, undefined);

  // 2. update_todo updates text, description, and lane while omitting undefined keys preserves fields
  const updatedDescOnly = parseToolResult(
    await client.request('tools/call', {
      name: 'update_todo',
      arguments: {
        workspaceUri,
        id: card1.id,
        description: 'Updated description text',
      },
    }),
  );
  assert.equal(updatedDescOnly.isError, false);
  const card1AfterDesc = updatedDescOnly.data.todos.find((item) => item.id === card1.id);
  assert.equal(card1AfterDesc.text, 'Design schema');
  assert.equal(card1AfterDesc.description, 'Updated description text');
  assert.equal(card1AfterDesc.laneId, 'lane_review');

  const updatedAll = parseToolResult(
    await client.request('tools/call', {
      name: 'update_todo',
      arguments: {
        workspaceUri,
        id: card1.id,
        text: 'Finalize schema',
        description: 'Ready for merge',
        lane: 'In Progress',
      },
    }),
  );
  assert.equal(updatedAll.isError, false);
  const card1AfterAll = updatedAll.data.todos.find((item) => item.id === card1.id);
  assert.equal(card1AfterAll.text, 'Finalize schema');
  assert.equal(card1AfterAll.description, 'Ready for merge');
  assert.equal(card1AfterAll.laneId, 'lane_in_progress');

  // 3. move_todo intra-lane reorder & cross-lane done sync
  const reorderedInLane = parseToolResult(
    await client.request('tools/call', {
      name: 'move_todo',
      arguments: {
        workspaceUri,
        id: card1.id,
        lane: 'lane_in_progress',
        index: 0,
      },
    }),
  );
  assert.equal(reorderedInLane.isError, false);
  const inProgAfterReorder = reorderedInLane.data.todos
    .filter((item) => item.laneId === 'lane_in_progress')
    .sort((a, b) => a.order - b.order);
  assert.deepEqual(
    inProgAfterReorder.map((item) => item.id),
    [card1.id, card2.id],
  );

  const movedToDone = parseToolResult(
    await client.request('tools/call', {
      name: 'move_todo',
      arguments: {
        workspaceUri,
        id: card2.id,
        lane: 'Done',
      },
    }),
  );
  assert.equal(movedToDone.isError, false);
  const card2Done = movedToDone.data.todos.find((item) => item.id === card2.id);
  assert.equal(card2Done.laneId, 'lane_done');
  assert.equal(card2Done.done, true);
  assert.equal(typeof card2Done.doneAt, 'string');

  const movedOutOfDone = parseToolResult(
    await client.request('tools/call', {
      name: 'move_todo',
      arguments: {
        workspaceUri,
        id: card2.id,
        lane: 'Review',
      },
    }),
  );
  assert.equal(movedOutOfDone.isError, false);
  const card2Reopened = movedOutOfDone.data.todos.find((item) => item.id === card2.id);
  assert.equal(card2Reopened.laneId, 'lane_review');
  assert.equal(card2Reopened.done, false);
  assert.equal(card2Reopened.doneAt, null);

  // 4. configure_board: switch to kanban, add/rename/reorder/setDoneLane/delete (with migratedCount)
  const switchedKanban = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: { workspaceUri, mode: 'kanban' },
    }),
  );
  assert.equal(switchedKanban.isError, false);
  assert.equal(switchedKanban.data.board.mode, 'kanban');
  assert.equal(switchedKanban.data.migratedCount, undefined);

  const addedLane = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: { workspaceUri, addLane: 'QA' },
    }),
  );
  assert.equal(addedLane.isError, false);
  const qaLane = addedLane.data.board.lanes.find((lane) => lane.title === 'QA');
  assert.ok(qaLane);
  assert.equal(addedLane.data.board.lanes.at(-1).id, 'lane_done');
  assert.equal(addedLane.data.board.lanes.at(-2).id, qaLane.id);

  const renamedLane = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: { workspaceUri, renameLane: { lane: 'QA', title: 'Verification' } },
    }),
  );
  assert.equal(renamedLane.isError, false);
  assert.equal(
    renamedLane.data.board.lanes.find((lane) => lane.id === qaLane.id).title,
    'Verification',
  );

  const reorderedLanes = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: {
        workspaceUri,
        reorderLanes: ['lane_todo', 'Verification', 'lane_in_progress', 'lane_review', 'lane_done'],
      },
    }),
  );
  assert.equal(reorderedLanes.isError, false);
  assert.deepEqual(
    reorderedLanes.data.board.lanes.map((lane) => lane.id),
    ['lane_todo', qaLane.id, 'lane_in_progress', 'lane_review', 'lane_done'],
  );

  const changedDoneLane = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: { workspaceUri, setDoneLane: 'Review' },
    }),
  );
  assert.equal(changedDoneLane.isError, false);
  assert.equal(
    changedDoneLane.data.board.lanes.find((lane) => lane.id === 'lane_review').role,
    'done',
  );
  assert.equal(
    changedDoneLane.data.board.lanes.find((lane) => lane.id === 'lane_done').role,
    'active',
  );
  assert.equal(changedDoneLane.data.todos.find((item) => item.id === card2.id).done, true);

  const clearedDoneLane = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: { workspaceUri, setDoneLane: null },
    }),
  );
  assert.equal(clearedDoneLane.isError, false);
  assert.equal(
    clearedDoneLane.data.board.lanes.some((lane) => lane.role === 'done'),
    false,
  );
  // Preserves existing done flag when clearing to 0 done lanes
  assert.equal(clearedDoneLane.data.todos.find((item) => item.id === card2.id).done, true);

  const deletedLane = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: { workspaceUri, deleteLane: 'In Progress' },
    }),
  );
  assert.equal(deletedLane.isError, false);
  assert.equal(deletedLane.data.migratedCount, 1);
  assert.equal(
    deletedLane.data.board.lanes.some((lane) => lane.id === 'lane_in_progress'),
    false,
  );
  assert.equal(deletedLane.data.todos.find((item) => item.id === card1.id).laneId, 'lane_todo');

  // Invalid combinations and deleting the final lane return isError + VALIDATION_ERROR
  const conflictConfig = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: {
        workspaceUri,
        addLane: 'Extra',
        lanes: [{ title: 'Only' }],
      },
    }),
  );
  assert.equal(conflictConfig.isError, true);
  assert.equal(conflictConfig.data.code, 'VALIDATION_ERROR');

  const singleLane = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: {
        workspaceUri,
        lanes: [{ id: 'lane_only', title: 'Only', role: 'default' }],
      },
    }),
  );
  assert.equal(singleLane.isError, false);
  assert.equal(singleLane.data.migratedCount, 2);

  const deleteLastLane = parseToolResult(
    await client.request('tools/call', {
      name: 'configure_board',
      arguments: {
        workspaceUri,
        deleteLane: 'lane_only',
      },
    }),
  );
  assert.equal(deleteLastLane.isError, true);
  assert.equal(deleteLastLane.data.code, 'VALIDATION_ERROR');

  // 5. delete_todo removes a card and returns NOT_FOUND on missing ID
  const deletedCard = parseToolResult(
    await client.request('tools/call', {
      name: 'delete_todo',
      arguments: { workspaceUri, id: card1.id },
    }),
  );
  assert.equal(deletedCard.isError, false);
  assert.equal(deletedCard.data.todos.length, 1);
  assert.equal(deletedCard.data.todos[0].id, card2.id);

  const deleteMissing = parseToolResult(
    await client.request('tools/call', {
      name: 'delete_todo',
      arguments: { workspaceUri, id: 'tod_missing' },
    }),
  );
  assert.equal(deleteMissing.isError, true);
  assert.equal(deleteMissing.data.code, 'NOT_FOUND');

  client.assertAllStdoutLinesValidJson();
});

test('MCP append_notes in append mode calls store.appendNotes once and preserves concurrent appends', async (t) => {
  const root = makeTempDir('agy-todo-mcp-append-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'repo');
  mkdirSync(projectDir, { recursive: true });
  const workspaceUri = pathToFileURL(projectDir).href;

  // 1. Verify append_notes delegates to store.appendNotes() without calling getScratchpad() or saveNotes()
  const calls = [];
  const spyServer = createMcpServer({
    store: {
      async getScratchpad() {
        calls.push('getScratchpad');
        return { notes: 'stale' };
      },
      async saveNotes() {
        calls.push('saveNotes');
        return { notes: 'replaced' };
      },
      async appendNotes(uri, text) {
        calls.push(`appendNotes:${uri}:${text}`);
        return { notes: text };
      },
    },
  });

  const spyResp = parseToolResult(
    await spyServer.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'append_notes',
        arguments: { workspaceUri, text: 'atomic note' },
      },
    }),
  );
  assert.equal(spyResp.isError, false);
  assert.deepEqual(calls, [`appendNotes:${workspaceUri}:atomic note`]);

  // 2. Verify two simultaneous MCP append_notes calls preserve both strings
  const serverA = createMcpServer({ dataDir });
  const serverB = createMcpServer({ dataDir });
  const [r1, r2] = await Promise.all([
    serverA.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'append_notes',
        arguments: { workspaceUri, text: 'Alpha note' },
      },
    }),
    serverB.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'append_notes',
        arguments: { workspaceUri, text: 'Beta note' },
      },
    }),
  ]);
  assert.equal(parseToolResult(r1).isError, false);
  assert.equal(parseToolResult(r2).isError, false);

  const finalResp = parseToolResult(
    await serverA.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'get_scratchpad',
        arguments: { workspaceUri },
      },
    }),
  );
  const segments = finalResp.data.notes.split('\n\n');
  assert.equal(segments.length, 2);
  assert.equal(segments.includes('Alpha note'), true);
  assert.equal(segments.includes('Beta note'), true);
});

test('MCP server flushes >128 KiB stdout response cleanly when piped stdin ends immediately', async (t) => {
  const root = makeTempDir('agy-todo-mcp-large-flush-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'project');
  mkdirSync(projectDir, { recursive: true });
  const workspaceUri = pathToFileURL(projectDir).href;

  const largeNotes = `START-${'x'.repeat(160 * 1024)}-END`;
  const seedServer = createMcpServer({ dataDir });
  const seedResp = parseToolResult(
    await seedServer.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'append_notes',
        arguments: { workspaceUri, text: largeNotes, mode: 'replace' },
      },
    }),
  );
  assert.equal(seedResp.isError, false);

  const proc = spawn(process.execPath, [SERVER_PATH, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdoutChunks = [];
  const stderrChunks = [];
  proc.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  proc.stderr.on('data', (chunk) => stderrChunks.push(chunk));

  const requestLine = `${JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'get_scratchpad', arguments: { workspaceUri } },
  })}\n`;
  proc.stdin.end(requestLine);

  const exitCode = await new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', resolve);
  });

  assert.equal(exitCode, 0, Buffer.concat(stderrChunks).toString('utf8'));
  const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
  assert.ok(Buffer.byteLength(rawStdout, 'utf8') > 128 * 1024);
  const parsed = JSON.parse(rawStdout.trim());
  assert.equal(parsed.id, 42);
  const payload = JSON.parse(parsed.result.content[0].text);
  assert.equal(payload.notes, largeNotes);
});
