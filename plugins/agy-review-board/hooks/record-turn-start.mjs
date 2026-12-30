import fs from 'node:fs';
import path from 'node:path';
import {
  captureRepoState,
  createTurnStore,
  discoverHookGitRoots,
} from '../sidecars/review/lib/turns.mjs';

const STDIN_TIMEOUT_MS = 2_000;
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_STDIN_TOTAL_MS = 2_000;

function readStdinUtf8() {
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

function resolveAppDataDir(artifactDirectoryPath) {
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

function derivePluginDirName() {
  const pluginRoot =
    process.env.PLUGIN_ROOT && process.env.PLUGIN_ROOT.trim().length > 0
      ? process.env.PLUGIN_ROOT.trim()
      : path.resolve(import.meta.dirname, '..');
  return path.basename(pluginRoot);
}

function resolveDataDir(artifactDirectoryPath) {
  const override = process.env.AGY_REVIEW_BOARD_DATA_DIR;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  const appDataDir = resolveAppDataDir(artifactDirectoryPath);
  if (!appDataDir) return null;
  const pluginDir = derivePluginDirName();
  if (!pluginDir) return null;
  return path.join(appDataDir, 'sidecar_data', pluginDir, 'review', 'data');
}

async function main() {
  try {
    const raw = await readStdinUtf8();
    if (!raw || raw.trim().length === 0) return;

    const input = JSON.parse(raw);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    if (input.invocationNum !== 0) return;
    if (typeof input.conversationId !== 'string' || input.conversationId.length === 0) return;

    const dataDir = resolveDataDir(input.artifactDirectoryPath);
    if (!dataDir) return;

    const roots = await discoverHookGitRoots(
      Array.isArray(input.workspacePaths) ? input.workspacePaths : [],
      typeof input.cwd === 'string' ? input.cwd : null,
    );
    if (roots.length === 0) return;

    const repos = [];
    for (const root of roots) {
      try {
        const captured = await captureRepoState(root.repoRoot, dataDir);
        repos.push({
          repoRoot: captured.repoRoot,
          branch: captured.branch,
          beforeState: captured.state,
        });
      } catch {
        // Skip a single failing repo without blocking turn capture or the agent loop.
      }
    }
    if (repos.length === 0) return;

    const store = createTurnStore(dataDir);
    store.writePendingTurn({
      version: 1,
      conversationId: input.conversationId,
      prompt: typeof input.lastUserInput === 'string' ? input.lastUserInput : '',
      startedAt: new Date().toISOString(),
      repos,
    });
  } catch {
    // Fail open on any error so agent execution is never blocked.
  } finally {
    process.stdout.write('{}\n');
  }
}

await main();
