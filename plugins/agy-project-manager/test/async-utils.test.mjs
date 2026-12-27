import test from 'node:test';
import assert from 'node:assert/strict';
import { mapPool, mapWithConcurrency, normalizeConcurrency } from '../src/core/async-utils.mjs';
import { mapPool as reExportedMapPool } from '../src/core/conversations-store.mjs';

test('conversations-store re-exports the shared mapPool implementation', () => {
  assert.equal(reExportedMapPool, mapPool);
});

test('normalizeConcurrency floors finite values >= 1 and falls back to defaultLimit', () => {
  assert.equal(normalizeConcurrency(4, 8), 4);
  assert.equal(normalizeConcurrency(3.9, 8), 3);
  assert.equal(normalizeConcurrency(1, 8), 1);
  assert.equal(normalizeConcurrency(0.9, 8), 8);
  assert.equal(normalizeConcurrency(0, 8), 8);
  assert.equal(normalizeConcurrency(-2, 8), 8);
  assert.equal(normalizeConcurrency(Number.NaN, 8), 8);
  assert.equal(normalizeConcurrency(Number.POSITIVE_INFINITY, 8), 8);
  assert.equal(normalizeConcurrency('4', 8), 8);
  assert.equal(normalizeConcurrency(undefined), 1);
});

test('mapPool enforces bounded concurrency, normalizes non-integer/non-positive limits to 1, and returns void', async () => {
  const emptyRes = await mapPool([], 4, async () => {
    throw new Error('should not be called');
  });
  assert.equal(emptyRes, undefined);

  let active = 0;
  let maxActive = 0;
  const visited = [];
  const res = await mapPool([10, 20, 30, 40, 50], 2, async (item, idx) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    visited.push([idx, item]);
    active -= 1;
  });
  assert.equal(res, undefined);
  assert.equal(maxActive, 2);
  assert.equal(visited.length, 5);

  // Non-integer or <= 0 limits fall back to 1 (serial execution)
  for (const badLimit of [0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
    let cur = 0;
    let peak = 0;
    await mapPool([1, 2, 3], badLimit, async () => {
      cur += 1;
      peak = Math.max(peak, cur);
      await new Promise((resolve) => setTimeout(resolve, 5));
      cur -= 1;
    });
    assert.equal(peak, 1, `expected serial execution for limit=${String(badLimit)}`);
  }

  // Error propagation
  await assert.rejects(
    () =>
      mapPool([1, 2, 3], 2, async (item) => {
        if (item === 2) {
          throw new Error('boom');
        }
      }),
    { message: 'boom' },
  );
});

test('mapWithConcurrency preserves output order, enforces concurrency, and respects defaultLimit', async () => {
  assert.deepEqual(await mapWithConcurrency([], 4, async () => 1, 8), []);

  // Out-of-order completion still yields input-ordered results
  const delays = [30, 5, 20, 10];
  let active = 0;
  let maxActive = 0;
  const results = await mapWithConcurrency(
    delays,
    2.8,
    async (ms, idx) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, ms));
      active -= 1;
      return `${idx}:${ms}`;
    },
    8,
  );
  assert.deepEqual(results, ['0:30', '1:5', '2:20', '3:10']);
  assert.equal(maxActive, 2);

  // Invalid concurrency falls back to defaultLimit
  let cur = 0;
  let peak = 0;
  const fallbackResults = await mapWithConcurrency(
    [1, 2, 3, 4],
    0,
    async (x) => {
      cur += 1;
      peak = Math.max(peak, cur);
      await new Promise((resolve) => setTimeout(resolve, 10));
      cur -= 1;
      return x * 2;
    },
    3,
  );
  assert.deepEqual(fallbackResults, [2, 4, 6, 8]);
  assert.equal(peak, 3);

  // Error propagation
  await assert.rejects(
    () =>
      mapWithConcurrency(
        [1, 2, 3],
        2,
        async (item) => {
          if (item === 3) {
            throw new Error('worker failed');
          }
          return item;
        },
        2,
      ),
    { message: 'worker failed' },
  );
});
