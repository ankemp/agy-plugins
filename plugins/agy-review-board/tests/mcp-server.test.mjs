import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createStateStore } from '../sidecars/review/lib/state.mjs';
import { normalizeRepoKey } from '../sidecars/review/lib/env.mjs';

const SERVER_PATH = path.resolve(import.meta.dirname, '..', 'mcp', 'server.mjs');

function initGitRepo(repoDir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
}

function commitAll(repoDir, message) {
  execFileSync('git', ['add', '-A'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function spawnMcpClient(dataDir) {
  const proc = spawn(process.execPath, [SERVER_PATH, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: proc.stdout });
  const stderrChunks = [];
  const rawLines = [];
  const pending = new Map();
  let nextId = 1;

  proc.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  function rejectAllPending(err) {
    for (const [key, entry] of pending.entries()) {
      pending.delete(key);
      entry.reject(err);
    }
  }

  proc.once('exit', (code, signal) => {
    if (pending.size > 0) {
      rejectAllPending(
        new Error(
          `MCP server exited early (code=${code}, signal=${signal}): ${stderrChunks.join('')}`,
        ),
      );
    }
  });

  proc.once('error', (err) => {
    rejectAllPending(err);
  });

  rl.on('line', (line) => {
    rawLines.push(line);
    const parsed = JSON.parse(line);
    if (parsed.id !== undefined && parsed.id !== null && pending.has(parsed.id)) {
      const entry = pending.get(parsed.id);
      pending.delete(parsed.id);
      entry.resolve(parsed);
    } else if (pending.has('__null__')) {
      const entry = pending.get('__null__');
      pending.delete('__null__');
      entry.resolve(parsed);
    }
  });

  function sendRaw(text) {
    proc.stdin.write(`${text}\n`);
  }

  function notify(method, params) {
    sendRaw(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }));
  }

  function request(method, params) {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method} (id=${id})`));
      }, 10_000);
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
      sendRaw(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    });
  }

  function sendMalformedAndWait(rawLine) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete('__null__');
        reject(new Error('Timed out waiting for parse error response'));
      }, 10_000);
      pending.set('__null__', {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      sendRaw(rawLine);
    });
  }

  async function callTool(name, args) {
    const res = await request('tools/call', { name, arguments: args });
    const text = res.result?.content?.[0]?.text ?? '{}';
    return {
      raw: res,
      isError: Boolean(res.result?.isError),
      data: JSON.parse(text),
    };
  }

  async function close() {
    if (proc.exitCode === null) {
      proc.stdin.end();
      await new Promise((resolve) => proc.once('exit', resolve));
    }
    rl.close();
    return {
      rawLines,
      stderr: stderrChunks.join(''),
      exitCode: proc.exitCode,
    };
  }

  return { proc, request, notify, callTool, sendMalformedAndWait, close };
}

describe('agy-review-board MCP server', () => {
  let tmpRoot;
  let dataDir;
  let repoRoot;
  let branch;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-board-mcp-test-'));
    dataDir = path.join(tmpRoot, 'data');
    repoRoot = path.join(tmpRoot, 'repo');
    branch = 'feature/mcp-test';

    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    initGitRepo(repoRoot);
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'app.js'),
      `${['export function run() {', '  const a = 1;', '  return a;', '}'].join('\n')}\n`,
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'outside.js'),
      `${['// caller module', 'export function callRun() {', '  return 42;', '}'].join('\n')}\n`,
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'blob.bin'),
      Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00, 0xff]),
    );
    commitAll(repoRoot, 'initial');

    execFileSync('git', ['checkout', '-b', branch], { cwd: repoRoot });
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'app.js'),
      `${['export function run() {', '  const a = 2;', '  const b = 3;', '  return a + b;', '}'].join('\n')}\n`,
    );
    commitAll(repoRoot, 'update app');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('speaks JSON-RPC 2.0 over stdio and handles all 4 tools with guardrails', async () => {
    const store = createStateStore(dataDir);
    const humanComment = await store.addComment(repoRoot, branch, {
      filePath: 'src/app.js',
      lineNumber: 2,
      side: 'additions',
      quote: '  const a = 2;',
      body: 'Rename `a` to something descriptive.',
    });

    const client = spawnMcpClient(dataDir);
    try {
      const initRes = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      assert.equal(initRes.result.protocolVersion, '2024-11-05');
      assert.equal(initRes.result.serverInfo.name, 'agy-review-board');
      assert.ok(initRes.result.capabilities.tools);

      client.notify('notifications/initialized');

      const pingRes = await client.request('ping');
      assert.deepEqual(pingRes.result, {});

      const listToolsRes = await client.request('tools/list');
      const toolNames = listToolsRes.result.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'import_findings',
        'list_comments',
        'reply_to_comment',
        'resolve_comment',
      ]);

      const toolsByName = new Map(listToolsRes.result.tools.map((t) => [t.name, t]));
      assert.deepEqual(toolsByName.get('import_findings').inputSchema.required, [
        'repoPath',
        'source',
        'findings',
      ]);
      assert.deepEqual(toolsByName.get('list_comments').inputSchema.required, ['repoPath']);
      assert.deepEqual(toolsByName.get('reply_to_comment').inputSchema.required, [
        'repoPath',
        'commentId',
        'body',
      ]);
      assert.deepEqual(toolsByName.get('resolve_comment').inputSchema.required, [
        'repoPath',
        'commentId',
      ]);

      // Batch import via file:// URI covering diff, outside-diff, missing, and binary files.
      const importRes = await client.callTool('import_findings', {
        repoPath: pathToFileURL(repoRoot).href,
        source: 'software-review',
        findings: [
          {
            filePath: 'src/app.js',
            lineNumber: 2,
            side: 'additions',
            severity: 'warning',
            category: 'Standards',
            body: 'Magic number 2 in run()',
          },
          {
            filePath: 'src/outside.js',
            lineNumber: 3,
            side: 'deletions',
            severity: 'critical',
            category: 'Nearby Bug',
            body: 'Caller ignores updated return contract',
          },
          {
            filePath: 'src/missing.js',
            lineNumber: 1,
            severity: 'note',
            body: 'Stale reference to removed file',
          },
          {
            filePath: 'src/blob.bin',
            lineNumber: 1,
            severity: 'suggestion',
            body: 'Binary fixture should be verified',
          },
        ],
      });
      assert.equal(importRes.isError, false);
      assert.equal(importRes.data.imported, 4);
      assert.equal(importRes.data.skippedDuplicate, 0);
      assert.equal(importRes.data.skippedDismissed, 0);
      assert.equal(importRes.data.replaced, 0);
      assert.equal(importRes.data.commentIds.length, 4);
      assert.equal(importRes.data.branch, branch);
      assert.equal(fs.realpathSync(importRes.data.repoRoot), fs.realpathSync(repoRoot));
      assert.ok(
        importRes.data.warnings.some((w) => /normalized|deletions/i.test(w)),
        `expected deletions normalization warning, got: ${JSON.stringify(importRes.data.warnings)}`,
      );
      assert.ok(
        importRes.data.warnings.some((w) => /not found|missing/i.test(w)),
        `expected missing file warning, got: ${JSON.stringify(importRes.data.warnings)}`,
      );
      assert.ok(
        importRes.data.warnings.some((w) => /binary/i.test(w)),
        `expected binary warning, got: ${JSON.stringify(importRes.data.warnings)}`,
      );

      // Repeat call skips duplicates.
      const dupRes = await client.callTool('import_findings', {
        repoPath: repoRoot,
        source: 'software-review',
        findings: [
          {
            filePath: 'src/app.js',
            lineNumber: 2,
            side: 'additions',
            severity: 'warning',
            category: 'Standards',
            body: 'Magic number 2 in run()',
          },
        ],
      });
      assert.equal(dupRes.isError, false);
      assert.equal(dupRes.data.imported, 0);
      assert.equal(dupRes.data.skippedDuplicate, 1);

      const [diffFindingId, outsideFindingId] = importRes.data.commentIds;

      // Guardrail: MCP cannot reply to or resolve proposed findings.
      const replyProposed = await client.callTool('reply_to_comment', {
        repoPath: repoRoot,
        commentId: diffFindingId,
        body: 'Trying to reply to proposed finding',
      });
      assert.equal(replyProposed.isError, true);
      assert.equal(replyProposed.data.code, 'FORBIDDEN_TRIAGE_MUTATION');

      const resolveProposed = await client.callTool('resolve_comment', {
        repoPath: repoRoot,
        commentId: diffFindingId,
        resolutionNote: 'Trying to resolve proposed finding',
      });
      assert.equal(resolveProposed.isError, true);
      assert.equal(resolveProposed.data.code, 'FORBIDDEN_TRIAGE_MUTATION');

      // Human triages one to approved and one to dismissed in sidecar store.
      await store.triageComment(repoRoot, branch, diffFindingId, { action: 'approve' });
      await store.triageComment(repoRoot, branch, outsideFindingId, { action: 'dismiss' });

      // Guardrail: MCP cannot reply to or resolve dismissed findings.
      const replyDismissed = await client.callTool('reply_to_comment', {
        repoPath: repoRoot,
        commentId: outsideFindingId,
        body: 'Trying to reply to dismissed finding',
      });
      assert.equal(replyDismissed.isError, true);
      assert.equal(replyDismissed.data.code, 'FORBIDDEN_TRIAGE_MUTATION');

      // Reply to approved finding succeeds.
      const replyApproved = await client.callTool('reply_to_comment', {
        repoPath: repoRoot,
        commentId: diffFindingId,
        body: 'Extracted named constant.',
      });
      assert.equal(replyApproved.isError, false);
      assert.equal(replyApproved.data.reply.parentId, diffFindingId);
      assert.equal(replyApproved.data.reply.author, 'agent');

      // Guardrail: cannot reply to or resolve a child reply.
      const replyToChild = await client.callTool('reply_to_comment', {
        repoPath: repoRoot,
        commentId: replyApproved.data.reply.id,
        body: 'Nested child reply',
      });
      assert.equal(replyToChild.isError, true);
      assert.equal(replyToChild.data.code, 'INVALID_COMMENT_TARGET');

      const resolveChild = await client.callTool('resolve_comment', {
        repoPath: repoRoot,
        commentId: replyApproved.data.reply.id,
      });
      assert.equal(resolveChild.isError, true);
      assert.equal(resolveChild.data.code, 'INVALID_COMMENT_TARGET');

      // Resolve human comment with resolutionNote.
      const resolveHuman = await client.callTool('resolve_comment', {
        repoPath: repoRoot,
        commentId: humanComment.id,
        resolutionNote: 'Renamed `a` to `baseCount`.',
      });
      assert.equal(resolveHuman.isError, false);
      assert.equal(resolveHuman.data.comment.resolved, true);
      assert.equal(resolveHuman.data.comment.resolvedBy, 'agent');
      assert.equal(resolveHuman.data.reply.parentId, humanComment.id);
      assert.equal(resolveHuman.data.reply.author, 'agent');

      // Parent-first list_comments with triageStatus='approved' and includeReplies=true.
      const listApprovedWithReplies = await client.callTool('list_comments', {
        repoPath: repoRoot,
        triageStatus: 'approved',
        includeReplies: true,
      });
      assert.equal(listApprovedWithReplies.isError, false);
      assert.equal(listApprovedWithReplies.data.comments.length, 1);
      assert.equal(listApprovedWithReplies.data.comments[0].id, diffFindingId);
      assert.equal(listApprovedWithReplies.data.comments[0].replies.length, 1);
      assert.equal(
        listApprovedWithReplies.data.comments[0].replies[0].body,
        'Extracted named constant.',
      );

      // includeReplies=false omits replies property.
      const listApprovedNoReplies = await client.callTool('list_comments', {
        repoPath: repoRoot,
        triageStatus: 'approved',
        includeReplies: false,
      });
      assert.equal(listApprovedNoReplies.isError, false);
      assert.equal(listApprovedNoReplies.data.comments.length, 1);
      assert.equal('replies' in listApprovedNoReplies.data.comments[0], false);

      // triageStatus='human' matches only top-level human comments.
      const listHuman = await client.callTool('list_comments', {
        repoPath: repoRoot,
        triageStatus: 'human',
        resolved: true,
      });
      assert.equal(listHuman.isError, false);
      assert.equal(listHuman.data.comments.length, 1);
      assert.equal(listHuman.data.comments[0].id, humanComment.id);
      assert.equal(listHuman.data.comments[0].replies.length, 1);

      // Malformed JSON returns -32700.
      const parseErr = await client.sendMalformedAndWait('{not valid json');
      assert.equal(parseErr.error.code, -32700);

      // Unknown method returns -32601.
      const unknownMethod = await client.request('unknown/method');
      assert.equal(unknownMethod.error.code, -32601);
    } finally {
      const result = await client.close();
      assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
      assert.ok(result.rawLines.length > 0);
      for (const line of result.rawLines) {
        assert.doesNotThrow(() => JSON.parse(line), `non-JSON stdout line: ${line}`);
      }
    }
  });

  it('never touches open-rounds.json or unlinks staged round-1-result.json', async () => {
    const store = createStateStore(dataDir);
    const humanComment = await store.addComment(repoRoot, branch, {
      filePath: 'src/app.js',
      lineNumber: 2,
      body: 'Check this line',
    });

    const { repoHash, branchSlug } = normalizeRepoKey(repoRoot, branch);
    const reviewsDir = path.join(dataDir, 'reviews', repoHash, branchSlug);
    fs.mkdirSync(reviewsDir, { recursive: true });
    const openRoundsPath = path.join(dataDir, 'open-rounds.json');
    const resultPath = path.join(reviewsDir, 'round-1-result.json');
    const openRoundsRaw = `${JSON.stringify({ 'conv-123': { roundId: 'round-1', repoHash, branchSlug } }, null, 2)}\n`;
    const resultRaw = `${JSON.stringify({ roundId: 'round-1', status: 'completed', shas: [] }, null, 2)}\n`;
    fs.writeFileSync(openRoundsPath, openRoundsRaw);
    fs.writeFileSync(resultPath, resultRaw);

    const { createMcpServer } = await import(SERVER_PATH);
    const server = createMcpServer({ dataDir });

    await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'import_findings',
        arguments: {
          repoPath: repoRoot,
          source: 'blast-radius',
          findings: [
            {
              filePath: 'src/outside.js',
              lineNumber: 2,
              severity: 'warning',
              body: 'Check caller',
            },
          ],
        },
      },
    });
    await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'list_comments',
        arguments: { repoPath: repoRoot },
      },
    });
    await server.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'resolve_comment',
        arguments: {
          repoPath: repoRoot,
          commentId: humanComment.id,
          resolutionNote: 'Fixed',
        },
      },
    });

    assert.equal(fs.existsSync(openRoundsPath), true);
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), openRoundsRaw);
    assert.equal(fs.existsSync(resultPath), true);
    assert.equal(fs.readFileSync(resultPath, 'utf8'), resultRaw);
  });

  it('preserves all comments under concurrent MCP and sidecar-store writes', async () => {
    const { createMcpServer } = await import(SERVER_PATH);
    const mcpServer = createMcpServer({ dataDir });
    const sidecarStore = createStateStore(dataDir);

    const writes = [];
    for (let i = 0; i < 6; i += 1) {
      writes.push(
        mcpServer.handleJsonRpcMessage({
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: {
            name: 'import_findings',
            arguments: {
              repoPath: repoRoot,
              source: 'code-review',
              findings: [
                {
                  filePath: 'src/app.js',
                  lineNumber: 2,
                  severity: 'suggestion',
                  body: `MCP finding ${i}`,
                },
              ],
            },
          },
        }),
      );
      writes.push(
        sidecarStore.addComment(repoRoot, branch, {
          filePath: 'src/app.js',
          lineNumber: 3,
          body: `Sidecar comment ${i}`,
        }),
      );
    }

    await Promise.all(writes);

    const finalState = sidecarStore.loadBranchState(repoRoot, branch);
    assert.equal(finalState.comments.length, 12);
    for (let i = 0; i < 6; i += 1) {
      assert.ok(finalState.comments.some((c) => c.body === `MCP finding ${i}`));
      assert.ok(finalState.comments.some((c) => c.body === `Sidecar comment ${i}`));
    }
  });

  it('resolves linked git worktree repoRoot consistently and extracts quotes from the worktree', async () => {
    const wtRootRaw = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-wt-'));
    fs.rmdirSync(wtRootRaw);
    try {
      execFileSync('git', ['worktree', 'add', '-b', 'feat/wt', wtRootRaw], { cwd: repoRoot });
      const wtRoot = fs.realpathSync(wtRootRaw);
      const wtAppPath = path.join(wtRoot, 'src', 'app.js');
      fs.writeFileSync(wtAppPath, 'export const a = 1;\nexport const b = 999;\n', 'utf8');

      const { createMcpServer } = await import(SERVER_PATH);
      const mcpServer = createMcpServer({ dataDir });
      const importRes = await mcpServer.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'import_findings',
          arguments: {
            repoPath: path.join(wtRoot, 'src'),
            source: 'code-review',
            findings: [
              {
                filePath: 'src/app.js',
                lineNumber: 2,
                severity: 'warning',
                body: 'Worktree finding',
              },
            ],
          },
        },
      });
      assert.equal(importRes.result.isError, undefined);
      const importPayload = JSON.parse(importRes.result.content[0].text);
      assert.equal(importPayload.repoRoot, wtRoot);
      assert.equal(importPayload.branch, 'feat/wt');

      const { repoHash, branchSlug } = normalizeRepoKey(wtRoot, 'feat/wt');
      const stateFile = path.join(dataDir, 'state', repoHash, branchSlug, 'branch-state.json');
      assert.equal(fs.existsSync(stateFile), true);

      const listRes = await mcpServer.handleJsonRpcMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_comments',
          arguments: { repoPath: path.join(wtRoot, 'src') },
        },
      });
      const listPayload = JSON.parse(listRes.result.content[0].text);
      assert.equal(listPayload.repoRoot, wtRoot);
      assert.equal(listPayload.comments.length, 1);
      assert.match(listPayload.comments[0].quote || '', /999/);
    } finally {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', wtRootRaw], { cwd: repoRoot });
      } catch {
        // Ignore cleanup failure if worktree wasn't created.
      }
      fs.rmSync(wtRootRaw, { recursive: true, force: true });
    }
  });

  it('strips extra fields in import_findings to the 7 schema allowlist properties', async () => {
    const { createMcpServer } = await import(SERVER_PATH);
    const mcpServer = createMcpServer({ dataDir });
    const store = createStateStore(dataDir);
    const existing = await store.addComment(repoRoot, branch, {
      filePath: 'src/app.js',
      lineNumber: 1,
      body: 'Existing human comment',
    });

    const res = await mcpServer.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'import_findings',
        arguments: {
          repoPath: repoRoot,
          source: 'code-review',
          findings: [
            {
              filePath: 'src/app.js',
              lineNumber: 2,
              severity: 'warning',
              body: 'Sanitized finding',
              id: existing.id,
              fingerprint: 'forged-fingerprint',
              createdAt: '1999-01-01T00:00:00.000Z',
              quote: 'forged-quote',
            },
          ],
        },
      },
    });
    assert.equal(res.result.isError, undefined);
    const finalState = store.loadBranchState(repoRoot, branch);
    assert.equal(finalState.comments.length, 2);
    const imported = finalState.comments.find((c) => c.body === 'Sanitized finding');
    assert.ok(imported);
    assert.notEqual(imported.id, existing.id);
    assert.notEqual(imported.fingerprint, 'forged-fingerprint');
    assert.notEqual(imported.createdAt, '1999-01-01T00:00:00.000Z');
    assert.notEqual(imported.quote, 'forged-quote');
  });

  it('flushes >128 KiB list_comments stdout response cleanly when piped stdin ends immediately', async () => {
    const store = createStateStore(dataDir);
    const bigBody = `L-${'x'.repeat(2500)}`;
    for (let i = 0; i < 65; i += 1) {
      await store.addComment(repoRoot, branch, {
        filePath: 'src/app.js',
        lineNumber: 1,
        body: `${i}:${bigBody}`,
      });
    }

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
      params: { name: 'list_comments', arguments: { repoPath: repoRoot } },
    })}\n`;
    proc.stdin.end(requestLine);

    const exitCode = await new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', resolve);
    });

    assert.equal(exitCode, 0, stderrChunks.join(''));
    const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
    assert.ok(Buffer.byteLength(rawStdout, 'utf8') > 128 * 1024);
    const parsed = JSON.parse(rawStdout.trim());
    assert.equal(parsed.id, 42);
    const payload = JSON.parse(parsed.result.content[0].text);
    assert.equal(payload.comments.length, 65);
  });
});
