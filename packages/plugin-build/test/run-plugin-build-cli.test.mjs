import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runPluginBuildCli } from '../src/index.mjs';

function makeTempDir(prefix = 'agy-build-cli-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  if (predicate()) return;
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function writeAndWait(
  filePath,
  makeContent,
  predicate,
  { timeoutMs = 4000, intervalMs = 15, retryMs = 300 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 1;
  let nextWriteAt = Date.now() + retryMs;
  fs.writeFileSync(filePath, makeContent(attempt), 'utf8');
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
    if (predicate()) return;
    if (Date.now() >= nextWriteAt) {
      attempt += 1;
      nextWriteAt = Date.now() + retryMs;
      fs.writeFileSync(filePath, makeContent(attempt), 'utf8');
    }
  }
  if (predicate()) return;
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

test('runPluginBuildCli executes build() once in one-shot mode and resolves', async () => {
  let calls = 0;
  const logged = [];
  const origLog = console.log;
  console.log = (...args) => logged.push(args.join(' '));
  try {
    const result = await runPluginBuildCli({
      name: 'demo-plugin',
      build: async () => {
        calls += 1;
      },
      pluginRoot: '/nonexistent-not-used-in-one-shot',
      watchPaths: ['src'],
      argv: ['node', 'scripts/build.mjs'],
    });
    assert.equal(calls, 1);
    assert.equal(result, undefined);
    assert.deepEqual(logged, []);
  } finally {
    console.log = origLog;
  }
});

test('runPluginBuildCli propagates build() errors in one-shot mode', async () => {
  await assert.rejects(
    () =>
      runPluginBuildCli({
        name: 'demo-plugin',
        build: async () => {
          throw new Error('one-shot boom');
        },
        pluginRoot: '/nonexistent-not-used-in-one-shot',
        watchPaths: ['src'],
        argv: ['node', 'scripts/build.mjs'],
      }),
    /one-shot boom/,
  );
});

test('runPluginBuildCli watches paths, debounces rebuilds, logs startup, and closes cleanly', async (t) => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, 'src/nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), '{"name":"demo"}', 'utf8');
  // Let macOS FSEvents drain fixture-creation events before attaching watchers.
  await delay(150);

  let calls = 0;
  const logged = [];
  const origLog = console.log;
  console.log = (...args) => logged.push(args.join(' '));

  let handle;
  t.after(() => {
    handle?.close();
    console.log = origLog;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  handle = await runPluginBuildCli({
    name: 'demo-plugin',
    build: async () => {
      calls += 1;
    },
    pluginRoot: dir,
    watchPaths: ['src', 'plugin.json'],
    debounceMs: 120,
    argv: ['node', 'scripts/build.mjs', '--watch'],
  });
  // Allow watchers (FSEvents/kqueue) to finish registering before asserting or writing.
  await delay(100);

  assert.equal(calls, 1);
  assert.ok(handle);
  assert.equal(typeof handle.close, 'function');
  assert.equal(handle.watchers.length, 2);
  assert.deepEqual(logged, ['Watching demo-plugin for changes...']);

  // Trigger rapid writes across watched paths; debounce should coalesce into a single rebuild.
  fs.writeFileSync(path.join(dir, 'src/nested/a.mjs'), 'export const a = 1;\n', 'utf8');
  await delay(15);
  fs.writeFileSync(path.join(dir, 'src/nested/a.mjs'), 'export const a = 2;\n', 'utf8');
  await delay(15);
  fs.writeFileSync(path.join(dir, 'plugin.json'), '{"name":"demo","v":2}', 'utf8');

  await waitFor(() => calls >= 2);
  await delay(200);
  assert.equal(calls, 2);

  // Closing the handle stops future rebuilds.
  handle.close();
  fs.writeFileSync(path.join(dir, 'src/nested/a.mjs'), 'export const a = 3;\n', 'utf8');
  await delay(200);
  assert.equal(calls, 2);
});

test('runPluginBuildCli logs rebuild errors without terminating the watcher', async (t) => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  // Let macOS FSEvents drain the pre-watch mkdirSync event before attaching the watcher.
  await delay(150);

  let calls = 0;
  const errors = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...args) => errors.push(args);
  console.log = () => {};

  let handle;
  t.after(() => {
    handle?.close();
    console.error = origError;
    console.log = origLog;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  handle = await runPluginBuildCli({
    name: 'resilient-plugin',
    build: async () => {
      calls += 1;
      if (calls === 2) {
        throw new Error('transient build error');
      }
    },
    pluginRoot: dir,
    watchPaths: ['src'],
    debounceMs: 40,
    argv: ['node', 'scripts/build.mjs', '--watch'],
  });
  // Allow watcher registration to settle before asserting or writing.
  await delay(100);

  assert.equal(calls, 1);

  // First change triggers a failing rebuild.
  await writeAndWait(
    path.join(dir, 'src/file.mjs'),
    (n) => `export const x = ${n};\n`,
    () => errors.length >= 1,
  );
  assert.equal(calls, 2);
  assert.match(String(errors[0][0]), /transient build error/);

  // Watcher stays alive and handles a subsequent edit.
  await writeAndWait(
    path.join(dir, 'src/file.mjs'),
    (n) => `export const y = ${n};\n`,
    () => calls >= 3,
  );
  assert.equal(calls, 3);
});

test('runPluginBuildCli closes already-opened watchers when a watchPath fails', async (t) => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await assert.rejects(
    () =>
      runPluginBuildCli({
        name: 'broken-watch-plugin',
        build: async () => {},
        pluginRoot: dir,
        watchPaths: ['src', 'does-not-exist'],
        argv: ['node', 'scripts/build.mjs', '--watch'],
      }),
    { code: 'ENOENT' },
  );
});
