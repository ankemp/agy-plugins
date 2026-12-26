import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createKeyedQueue,
  defaultDataDir,
  quarantineCorruptFile,
  resolveDataDir,
} from '../store-utils.mjs';

function makeTempDir(prefix = 'agy-todo-store-utils-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('1. defaultDataDir returns expected agy-todo panel data path under homedir', () => {
  assert.equal(
    defaultDataDir(),
    join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-todo', 'panel', 'data'),
  );
});

test('2. resolveDataDir follows precedence: options.dataDir > AGY_TODO_DATA_DIR > ANTIGRAVITY_EXECUTABLE_DATA_DIR > defaultDataDir', (t) => {
  const prevAgy = process.env.AGY_TODO_DATA_DIR;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  t.after(() => {
    if (prevAgy === undefined) {
      delete process.env.AGY_TODO_DATA_DIR;
    } else {
      process.env.AGY_TODO_DATA_DIR = prevAgy;
    }
    if (prevExec === undefined) {
      delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    } else {
      process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
    }
  });

  process.env.AGY_TODO_DATA_DIR = '/env/agy-todo';
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = '/env/executable';

  assert.equal(resolveDataDir({ dataDir: '/explicit/dir' }), '/explicit/dir');
  assert.equal(resolveDataDir({}), '/env/agy-todo');
  assert.equal(resolveDataDir(), '/env/agy-todo');
  assert.equal(resolveDataDir(null), '/env/agy-todo');

  delete process.env.AGY_TODO_DATA_DIR;
  assert.equal(resolveDataDir({}), '/env/executable');

  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  assert.equal(resolveDataDir({}), defaultDataDir());
  assert.equal(resolveDataDir({ dataDir: '' }), defaultDataDir());
});

test('3. quarantineCorruptFile renames corrupt file and appends UUID suffix on timestamp collision', async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fixedNow = 1700000000000;
  const originalNow = Date.now;
  Date.now = () => fixedNow;
  t.after(() => {
    Date.now = originalNow;
  });

  const filePath = join(dir, 'settings.json');
  writeFileSync(filePath, '{corrupt-1', 'utf8');
  await quarantineCorruptFile(filePath, 'settings');

  assert.equal(existsSync(filePath), false);
  const firstTarget = join(dir, `settings.corrupt.${fixedNow}.json`);
  assert.equal(existsSync(firstTarget), true);
  assert.equal(readFileSync(firstTarget, 'utf8'), '{corrupt-1');

  // Second quarantine at the same millisecond collides with firstTarget and uses UUID fallback
  writeFileSync(filePath, '{corrupt-2', 'utf8');
  await quarantineCorruptFile(filePath, 'settings');

  assert.equal(existsSync(filePath), false);
  assert.equal(readFileSync(firstTarget, 'utf8'), '{corrupt-1');

  const entries = readdirSync(dir);
  const collisionMatches = entries.filter((name) =>
    new RegExp(`^settings\\.corrupt\\.${fixedNow}\\.[0-9a-f]{8}\\.json$`).test(name),
  );
  assert.equal(collisionMatches.length, 1);
  assert.equal(readFileSync(join(dir, collisionMatches[0]), 'utf8'), '{corrupt-2');
});

test('4. createKeyedQueue serializes same-key tasks, runs distinct keys concurrently, recovers from rejections, and cleans up Map entries', async () => {
  const enqueue = createKeyedQueue();
  assert.equal(enqueue.size, 0);

  // Serialize tasks on the same key while allowing another key to run concurrently
  const gateA1 = deferred();
  const gateA2 = deferred();
  const gateB1 = deferred();
  const events = [];

  const pA1 = enqueue('key-a', async () => {
    events.push('a1:start');
    await gateA1.promise;
    events.push('a1:end');
    return 'res-a1';
  });
  const pA2 = enqueue('key-a', async () => {
    events.push('a2:start');
    await gateA2.promise;
    events.push('a2:end');
    return 'res-a2';
  });
  const pB1 = enqueue('key-b', async () => {
    events.push('b1:start');
    await gateB1.promise;
    events.push('b1:end');
    return 'res-b1';
  });

  assert.equal(enqueue.size, 2);

  // Let a1 and b1 start; a2 must not start yet
  await Promise.resolve();
  assert.ok(events.includes('a1:start'));
  assert.ok(events.includes('b1:start'));
  assert.equal(events.includes('a2:start'), false);

  // Finish b1 -> key-b entry is cleaned up, key-a remains
  gateB1.resolve();
  assert.equal(await pB1, 'res-b1');
  await Promise.resolve();
  assert.equal(enqueue.size, 1);

  // Finish a1 -> its finally must NOT delete key-a because a2 is now the stored tail
  gateA1.resolve();
  assert.equal(await pA1, 'res-a1');
  await Promise.resolve();
  assert.equal(enqueue.size, 1);

  // Finish a2 -> key-a entry is now cleaned up
  gateA2.resolve();
  assert.equal(await pA2, 'res-a2');
  await Promise.resolve();
  assert.equal(enqueue.size, 0);

  assert.deepEqual(
    events.filter((e) => e.startsWith('a')),
    ['a1:start', 'a1:end', 'a2:start', 'a2:end'],
  );

  // Rejection recovery (both async rejection and sync throw) and cleanup
  const pErrAsync = enqueue('key-err', async () => {
    throw new Error('async boom');
  });
  const pErrSync = enqueue('key-err', () => {
    throw new Error('sync boom');
  });
  const pRecovered = enqueue('key-err', async () => 'recovered');

  await assert.rejects(() => pErrAsync, /async boom/);
  await assert.rejects(() => pErrSync, /sync boom/);
  assert.equal(await pRecovered, 'recovered');
  await Promise.resolve();
  assert.equal(enqueue.size, 0);
});
