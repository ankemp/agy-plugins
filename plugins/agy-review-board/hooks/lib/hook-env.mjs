import fs from 'node:fs';
import path from 'node:path';

export const STDIN_TIMEOUT_MS = 2_000;
export const MAX_STDIN_BYTES = 256 * 1024;
export const MAX_STDIN_TOTAL_MS = 2_000;

export function readStdinUtf8() {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer = null;
    let totalTimer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
    };

    const onTimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      process.stdin.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const armTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(onTimeout, STDIN_TIMEOUT_MS);
    };

    const onData = (chunk) => {
      totalBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      if (totalBytes > MAX_STDIN_BYTES) {
        if (settled) return;
        settled = true;
        cleanup();
        process.stdin.destroy();
        resolve('');
        return;
      }
      chunks.push(chunk);
      armTimer();
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    totalTimer = setTimeout(onTimeout, MAX_STDIN_TOTAL_MS);
    armTimer();
  });
}

export function resolveAppDataDir(artifactDirectoryPath) {
  if (typeof artifactDirectoryPath !== 'string' || artifactDirectoryPath.trim().length === 0) {
    return null;
  }
  let dir = path.resolve(artifactDirectoryPath);
  for (;;) {
    if (path.basename(dir) === 'brain') {
      return path.dirname(dir);
    }
    if (fs.existsSync(path.join(dir, 'sidecar_data'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

export function derivePluginDirName(callerDir) {
  const pluginRoot =
    process.env.PLUGIN_ROOT && process.env.PLUGIN_ROOT.trim().length > 0
      ? process.env.PLUGIN_ROOT.trim()
      : path.resolve(callerDir, '..');
  return path.basename(pluginRoot);
}

export function resolveDataDir(artifactDirectoryPath, { callerDir }) {
  const override = process.env.AGY_REVIEW_BOARD_DATA_DIR;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  const appDataDir = resolveAppDataDir(artifactDirectoryPath);
  if (!appDataDir) return null;
  const pluginDir = derivePluginDirName(callerDir);
  if (!pluginDir) return null;
  return path.join(appDataDir, 'sidecar_data', pluginDir, 'review', 'data');
}
