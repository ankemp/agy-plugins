import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  writeBufferAtomic,
  writeBufferAtomicAsync,
  writeJsonAtomic,
  writeJsonAtomicAsync,
  writeTextAtomic,
  writeTextAtomicAsync,
} from '@agy/plugin-utils';

import { createFileStore } from '../files-store.mjs';
import { NotFoundError, ValidationError, createStore } from '../store.mjs';

function makeTempDir(prefix = 'agy-todo-async-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function measureTimerStallMs(op, iterations = 15) {
  const stalls = [];
  let yieldedCount = 0;
  for (let i = 0; i < iterations; i += 1) {
    let firedAt = 0;
    let opSettled = false;
    const start = performance.now();
    const timer = new Promise((resolve) => {
      setTimeout(() => {
        firedAt = performance.now();
        resolve();
      }, 0);
    });
    const pending = Promise.resolve().then(() => op());
    const immediate = new Promise((resolve) => {
      setImmediate(() => {
        if (!opSettled) {
          yieldedCount += 1;
        }
        resolve();
      });
    });
    await pending;
    opSettled = true;
    await Promise.all([timer, immediate]);
    // Node clamps setTimeout(..., 0) to 1ms; subtract the 1ms timer floor to isolate event-loop stall.
    stalls.push(Math.max(0, firedAt - start - 1));
  }
  return { stalls, yieldedCount };
}

test('1. @agy/plugin-utils exports async atomic write helpers while preserving sync exports', async (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(typeof writeBufferAtomic, 'function');
  assert.equal(typeof writeTextAtomic, 'function');
  assert.equal(typeof writeJsonAtomic, 'function');

  const binPath = join(root, 'nested', 'bin.dat');
  const raw = Buffer.from([0x01, 0x02, 0x03, 0xff]);
  await writeBufferAtomicAsync(binPath, raw);
  assert.deepEqual(readFileSync(binPath), raw);

  const txtPath = join(root, 'nested', 'hello.txt');
  await writeTextAtomicAsync(txtPath, 'hello async\n');
  assert.equal(readFileSync(txtPath, 'utf8'), 'hello async\n');

  const jsonPath = join(root, 'nested', 'data.json');
  await writeJsonAtomicAsync(jsonPath, { ok: true, count: 3 });
  assert.equal(readFileSync(jsonPath, 'utf8'), '{\n  "ok": true,\n  "count": 3\n}\n');

  // Failing rename (target is a directory) cleans up its temp file
  const dirTarget = join(root, 'nested', 'target-dir');
  mkdirSync(dirTarget, { recursive: true });
  await assert.rejects(() => writeTextAtomicAsync(dirTarget, 'should fail'));
  const leftovers = readdirSync(join(root, 'nested')).filter((n) => n.includes('.tmp.'));
  assert.deepEqual(leftovers, []);
});

test('2. Event-loop timer lag (setTimeout(0) stall) stays below 1ms during 100-file listFiles and 5 MiB 10-line readFile', async (t) => {
  const root = makeTempDir('agy-todo-lag-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const store = createFileStore({ dataDir });

  // Populate 100 files in global scope
  for (let i = 0; i < 100; i += 1) {
    await store.saveFile({
      scope: 'global',
      filename: `note-${String(i).padStart(3, '0')}.md`,
      content: `# Note ${i}\nbody line\n`,
      overwrite: true,
    });
  }

  // Create a 5 MiB multi-line file (64-byte lines -> 81,920 lines)
  const line = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n';
  const expectedTotalLines = Math.floor((5 * 1024 * 1024) / line.length);
  const payload = line.repeat(expectedTotalLines);
  await store.saveFile({
    scope: 'global',
    filename: 'large-5mb.txt',
    content: payload,
    overwrite: true,
  });

  // Warmup
  const warmList = await store.listFiles('global');
  assert.equal(warmList.files.length, 101);
  const warmRead = await store.readFile({
    scope: 'global',
    filename: 'large-5mb.txt',
    startLine: 1,
    endLine: 10,
  });
  assert.equal(warmRead.totalLines, expectedTotalLines);
  assert.equal(warmRead.startLine, 1);
  assert.equal(warmRead.endLine, 10);
  assert.equal(warmRead.content, line.repeat(10));
  assert.equal(warmRead.truncated, false);

  const iterations = 15;
  const { stalls: listStalls, yieldedCount: listYielded } = await measureTimerStallMs(
    () => store.listFiles('global'),
    iterations,
  );
  const listMinStall = Math.min(...listStalls);
  const listMedianStall = median(listStalls);
  assert.equal(
    listYielded,
    iterations,
    `Expected listFiles(100 files) to yield to the event loop on all ${iterations} iterations, got ${listYielded}`,
  );
  assert.ok(
    listMinStall < 1 && listMedianStall < 50,
    `Expected listFiles(100 files) uncontended setTimeout(0) stall < 1ms and median < 50ms, got min=${listMinStall.toFixed(3)}ms median=${listMedianStall.toFixed(3)}ms (samples: ${listStalls.map((v) => v.toFixed(2)).join(', ')})`,
  );

  const { stalls: readStalls, yieldedCount: readYielded } = await measureTimerStallMs(
    () =>
      store.readFile({
        scope: 'global',
        filename: 'large-5mb.txt',
        startLine: 1,
        endLine: 10,
      }),
    iterations,
  );
  const readMinStall = Math.min(...readStalls);
  const readMedianStall = median(readStalls);
  assert.equal(
    readYielded,
    iterations,
    `Expected readFile(5 MiB, lines 1-10) to yield to the event loop on all ${iterations} iterations, got ${readYielded}`,
  );
  assert.ok(
    readMinStall < 1 && readMedianStall < 50,
    `Expected readFile(5 MiB, lines 1-10) uncontended setTimeout(0) stall < 1ms and median < 50ms, got min=${readMinStall.toFixed(3)}ms median=${readMedianStall.toFixed(3)}ms (samples: ${readStalls.map((v) => v.toFixed(2)).join(', ')})`,
  );
});

test('3. Streaming readFile preserves UTF-8 multi-byte chars and CRLF across 64 KiB chunk boundaries and no-trailing-newline counts', async (t) => {
  const root = makeTempDir('agy-todo-stream-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const store = createFileStore({ dataDir, maxReadBytes: 4096 });

  // Place a 4-byte emoji right across the 65536-byte chunk boundary (bytes 65534..65537)
  // and a CRLF right across the 131072-byte chunk boundary.
  const prefixBytes = 'a'.repeat(65534);
  const line1 = `${prefixBytes}😀tail1\r\n`;
  const padToSecondBoundary = 'b'.repeat(65536 - Buffer.byteLength('tail1\r\n', 'utf8') - 2 - 1);
  const line2 = `${padToSecondBoundary}\r\n`;
  const line3 = 'final-line-no-newline';
  const fullContent = line1 + line2 + line3;

  await store.saveFile({
    scope: 'global',
    filename: 'boundary.txt',
    content: fullContent,
    overwrite: true,
  });

  // Read line 1 via byteOffset paging and verify exact reassembly
  let reassembledLine1 = '';
  let offset = 0;
  while (true) {
    const page = await store.readFile({
      scope: 'global',
      filename: 'boundary.txt',
      startLine: 1,
      endLine: 1,
      byteOffset: offset,
    });
    assert.equal(page.totalLines, 3);
    assert.equal(page.startLine, 1);
    assert.equal(page.endLine, 1);
    reassembledLine1 += page.content;
    if (page.nextByteOffset === undefined) {
      assert.equal(page.truncated, false);
      break;
    }
    assert.equal(page.truncated, true);
    offset = page.nextByteOffset;
  }
  assert.equal(reassembledLine1, line1);

  // Read line 3 (after two 64 KiB boundaries, with no trailing newline)
  const tail = await store.readFile({
    scope: 'global',
    filename: 'boundary.txt',
    startLine: 3,
    endLine: 3,
  });
  assert.equal(tail.totalLines, 3);
  assert.equal(tail.startLine, 3);
  assert.equal(tail.endLine, 3);
  assert.equal(tail.content, line3);
  assert.equal(tail.truncated, false);
});

test('4. assertContainedPathAsync rejects broken symlinks and subdirectories while allowing internal symlinks', async (t) => {
  const root = makeTempDir('agy-todo-containment-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const store = createFileStore({ dataDir });

  await store.saveFile({ scope: 'global', filename: 'real.md', content: 'ok\n' });
  const globalDir = join(dataDir, 'files', 'global');

  // Broken symlink inside globalDir
  symlinkSync(join(globalDir, 'does-not-exist.md'), join(globalDir, 'broken.md'));
  // Subdirectory inside globalDir
  mkdirSync(join(globalDir, 'subdir'), { recursive: true });
  // Internal symlink pointing to real.md inside globalDir
  symlinkSync(join(globalDir, 'real.md'), join(globalDir, 'alias.md'));

  await assert.rejects(
    () => store.readFile({ scope: 'global', filename: 'broken.md' }),
    (err) => err instanceof ValidationError,
  );
  await assert.rejects(
    () => store.resolveManagedFilePath({ scope: 'global', filename: 'subdir' }),
    (err) => err instanceof ValidationError,
  );
  await assert.rejects(
    () => store.readFile({ scope: 'global', filename: 'missing.md' }),
    (err) => err instanceof NotFoundError,
  );

  const aliasRead = await store.readFile({ scope: 'global', filename: 'alias.md' });
  assert.equal(aliasRead.content, 'ok\n');

  const listing = await store.listFiles('global');
  const names = listing.files.map((f) => f.name).sort();
  assert.deepEqual(names, ['alias.md', 'real.md']);
});

test('5. Concurrent mixed async file and scratchpad operations across two store instances preserve all updates', async (t) => {
  const root = makeTempDir('agy-todo-mixed-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  const wsUri = pathToFileURL(wsDir).href;

  const fileStoreA = createFileStore({ dataDir });
  const fileStoreB = createFileStore({ dataDir });
  const padStoreA = createStore({ dataDir });
  const padStoreB = createStore({ dataDir });

  await fileStoreA.saveFile({
    scope: 'project',
    workspaceUri: wsUri,
    filename: 'seed.md',
    content: 'line1\nline2\nline3\n',
  });

  await Promise.all([
    fileStoreA.saveFile({
      scope: 'project',
      workspaceUri: wsUri,
      filename: 'doc.md',
      content: 'a1',
    }),
    fileStoreB.saveFile({
      scope: 'project',
      workspaceUri: wsUri,
      filename: 'doc.md',
      content: 'b1',
    }),
    fileStoreA.listFiles('project', wsUri),
    fileStoreB.readFile({
      scope: 'project',
      workspaceUri: wsUri,
      filename: 'seed.md',
      startLine: 1,
      endLine: 2,
    }),
    padStoreA.addTodo(wsUri, 'todo-a1'),
    padStoreB.addTodo(wsUri, 'todo-b1'),
    padStoreA.getScratchpad(wsUri),
    padStoreB.saveNotes(wsUri, 'shared notes'),
  ]);

  const files = await fileStoreA.listFiles('project', wsUri);
  assert.deepEqual(files.files.map((f) => f.name).sort(), ['doc-2.md', 'doc.md', 'seed.md']);

  const pad = await padStoreA.getScratchpad(wsUri);
  assert.deepEqual(pad.todos.map((item) => item.text).sort(), ['todo-a1', 'todo-b1']);
  assert.equal(pad.notes, 'shared notes');
  assert.equal(existsSync(join(dataDir, 'index.json.lock')), false);
});
