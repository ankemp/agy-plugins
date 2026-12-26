import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Default persistent data directory for the agy-todo panel sidecar.
 */
export function defaultDataDir() {
  return join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-todo', 'panel', 'data');
}

/**
 * Resolve the agy-todo data directory from explicit options, environment overrides, or default path.
 */
export function resolveDataDir(options) {
  return (
    options?.dataDir ||
    process.env.AGY_TODO_DATA_DIR ||
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    defaultDataDir()
  );
}

/**
 * Quarantine a corrupt JSON file by renaming it alongside the original with a timestamp suffix
 * (and a short random UUID suffix if a collision occurs within the same millisecond).
 */
export async function quarantineCorruptFile(filePath, baseName) {
  const dir = dirname(filePath);
  const ts = Date.now();
  let target = join(dir, `${baseName}.corrupt.${ts}.json`);
  try {
    await fsp.access(target);
    target = join(dir, `${baseName}.corrupt.${ts}.${randomUUID().slice(0, 8)}.json`);
  } catch {
    // target does not exist
  }
  await fsp.rename(filePath, target);
}

/**
 * Create a per-key serialized async task queue backed by a Map that cleans up idle keys.
 */
export function createKeyedQueue() {
  const queues = new Map();

  function enqueue(key, task) {
    const prev = queues.get(key) ?? Promise.resolve();
    const next = prev.then(task);
    const tail = next
      .catch(() => {})
      .finally(() => {
        if (queues.get(key) === tail) {
          queues.delete(key);
        }
      });
    queues.set(key, tail);
    return next;
  }

  Object.defineProperty(enqueue, 'size', {
    get: () => queues.size,
  });

  return enqueue;
}
