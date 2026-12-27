/**
 * Execute an async worker across items with a pre-normalized positive integer concurrency limit.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<void>} worker
 * @returns {Promise<void>}
 */
async function runWorkerPool(items, limit, worker) {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.min(limit, items.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await worker(items[idx], idx);
      }
    }),
  );
}

/**
 * Normalize a concurrency value by flooring finite numbers >= 1, falling back to defaultLimit.
 * @param {unknown} value
 * @param {number} [defaultLimit=1]
 * @returns {number}
 */
export function normalizeConcurrency(value, defaultLimit = 1) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return defaultLimit;
}

/**
 * Run an async worker function over items with bounded concurrency.
 * Non-integer or non-positive limits fall back to 1.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<void>} fn
 * @returns {Promise<void>}
 */
export async function mapPool(items, limit, fn) {
  const normalizedLimit = Number.isInteger(limit) && limit > 0 ? limit : 1;
  await runWorkerPool(items, normalizedLimit, fn);
}

/**
 * Map an async worker over items with bounded concurrency, preserving input order.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {number} [defaultLimit=1]
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, worker, defaultLimit = 1) {
  if (items.length === 0) {
    return [];
  }
  const normalizedLimit = normalizeConcurrency(concurrency, defaultLimit);
  const results = new Array(items.length);
  await runWorkerPool(items, normalizedLimit, async (item, idx) => {
    results[idx] = await worker(item, idx);
  });
  return results;
}
