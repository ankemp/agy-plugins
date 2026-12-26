import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lruGet, lruSet } from '../sidecars/review/lib/lru.mjs';

describe('lru.mjs', () => {
  describe('lruGet', () => {
    it('returns undefined on cache miss without mutating the map', () => {
      const cache = new Map([
        ['a', 1],
        ['b', 2],
      ]);

      assert.equal(lruGet(cache, 'missing'), undefined);
      assert.deepEqual([...cache.keys()], ['a', 'b']);
    });

    it('promotes hit entry to most-recently-used and returns its value', () => {
      const cache = new Map([
        ['a', 1],
        ['b', 2],
        ['c', 3],
      ]);

      assert.equal(lruGet(cache, 'a'), 1);
      assert.deepEqual([...cache.keys()], ['b', 'c', 'a']);

      assert.equal(lruGet(cache, 'c'), 3);
      assert.deepEqual([...cache.keys()], ['b', 'a', 'c']);
    });

    it('preserves falsy cached values on hit', () => {
      const cache = new Map([
        ['zero', 0],
        ['empty', ''],
        ['nil', null],
        ['undef', undefined],
      ]);

      assert.equal(lruGet(cache, 'zero'), 0);
      assert.equal(lruGet(cache, 'empty'), '');
      assert.equal(lruGet(cache, 'nil'), null);
      assert.equal(lruGet(cache, 'undef'), undefined);
      assert.deepEqual([...cache.keys()], ['zero', 'empty', 'nil', 'undef']);
    });
  });

  describe('lruSet', () => {
    it('updates an existing key in place and refreshes recency without evicting', () => {
      const cache = new Map([
        ['a', 1],
        ['b', 2],
        ['c', 3],
      ]);

      lruSet(cache, 'a', 10, 3);

      assert.equal(cache.size, 3);
      assert.equal(cache.get('a'), 10);
      assert.deepEqual([...cache.keys()], ['b', 'c', 'a']);
    });

    it('evicts the least-recently-used entry when capacity is exceeded', () => {
      const cache = new Map();

      lruSet(cache, 'a', 1, 2);
      lruSet(cache, 'b', 2, 2);
      assert.equal(lruGet(cache, 'a'), 1);

      lruSet(cache, 'c', 3, 2);

      assert.equal(cache.size, 2);
      assert.equal(cache.has('b'), false);
      assert.deepEqual(
        [...cache.entries()],
        [
          ['a', 1],
          ['c', 3],
        ],
      );
    });

    it('evicts multiple oldest entries when map exceeds maxSize', () => {
      const cache = new Map([
        ['a', 1],
        ['b', 2],
        ['c', 3],
        ['d', 4],
      ]);

      lruSet(cache, 'e', 5, 2);

      assert.equal(cache.size, 2);
      assert.deepEqual(
        [...cache.entries()],
        [
          ['d', 4],
          ['e', 5],
        ],
      );
    });
  });
});
