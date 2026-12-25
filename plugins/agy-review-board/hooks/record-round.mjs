import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const GIT_TIMEOUT_MS = 5_000;
const STDIN_TIMEOUT_MS = 2_000;
const MAX_STDIN_BYTES = 256 * 1024;
const MAX_STDIN_TOTAL_MS = 2_000;
const MAX_REV_LIST_COMMITS = 500;
const REV_LIST_MAX_BUFFER = 512 * 1024;
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };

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

function hasError(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  return Boolean(value);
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
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  return path.basename(pluginRoot);
}

function atomicWriteJson(dest, value) {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `${path.basename(dest)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors after write/rename failure.
    }
    throw err;
  }
}

async function main() {
  try {
    const raw = await readStdinUtf8();
    if (!raw || raw.trim().length === 0) return;

    const input = JSON.parse(raw);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    if (hasError(input.error)) return;
    if (input.fullyIdle !== true) return;
    if (input.terminationReason !== 'NO_TOOL_CALL') return;
    if (typeof input.conversationId !== 'string' || input.conversationId.length === 0) return;

    const appDataDir = resolveAppDataDir(input.artifactDirectoryPath);
    if (!appDataDir) return;

    const pluginDir = derivePluginDirName();
    if (!pluginDir) return;

    const openRoundsPath = path.join(appDataDir, 'sidecar_data', pluginDir, 'review', 'data', 'open-rounds.json');
    if (!fs.existsSync(openRoundsPath)) return;

    const openRounds = JSON.parse(fs.readFileSync(openRoundsPath, 'utf8'));
    if (!openRounds || typeof openRounds !== 'object' || Array.isArray(openRounds)) return;
    if (!Object.prototype.hasOwnProperty.call(openRounds, input.conversationId)) return;

    const openRound = openRounds[input.conversationId];
    if (
      !openRound ||
      typeof openRound !== 'object' ||
      typeof openRound.roundId !== 'string' ||
      openRound.roundId.length === 0 ||
      typeof openRound.repoRoot !== 'string' ||
      openRound.repoRoot.length === 0 ||
      typeof openRound.resultPath !== 'string' ||
      openRound.resultPath.length === 0
    ) {
      return;
    }

    let existingResult = null;
    if (fs.existsSync(openRound.resultPath)) {
      try {
        existingResult = JSON.parse(fs.readFileSync(openRound.resultPath, 'utf8'));
      } catch {
        existingResult = null;
      }
      if (
        existingResult &&
        typeof existingResult === 'object' &&
        Array.isArray(existingResult.reportedShas) &&
        existingResult.reportedShas.length > 0
      ) {
        return;
      }
    }

    if (!fs.existsSync(openRound.repoRoot)) {
      return;
    }

    if (
      typeof openRound.branch === 'string' &&
      openRound.branch.length > 0 &&
      openRound.branch !== 'HEAD'
    ) {
      let currentBranch;
      try {
        currentBranch = execFileSync(
          'git',
          ['-C', openRound.repoRoot, 'symbolic-ref', '--short', 'HEAD'],
          {
            encoding: 'utf8',
            timeout: GIT_TIMEOUT_MS,
            env: GIT_ENV,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        ).trim();
      } catch {
        return;
      }
      if (currentBranch !== openRound.branch) {
        return;
      }
    }

    const rawPreSha =
      typeof openRound.preReviewSha === 'string' ? openRound.preReviewSha.trim().toLowerCase() : '';
    let revRange;
    let preReviewSha = null;
    if (rawPreSha.length > 0) {
      if (!SHA_RE.test(rawPreSha)) return;
      preReviewSha = rawPreSha;
      revRange = `${preReviewSha}..HEAD`;
    } else if (openRound.preReviewSha === null || openRound.preReviewSha === undefined || openRound.preReviewSha === '') {
      if (openRound.unbornHead === false) return;
      revRange = 'HEAD';
    } else {
      return;
    }

    const stdout = execFileSync(
      'git',
      [
        '-C',
        openRound.repoRoot,
        'rev-list',
        '--reverse',
        '--max-count',
        String(MAX_REV_LIST_COMMITS),
        revRange,
      ],
      {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: REV_LIST_MAX_BUFFER,
        env: GIT_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const shas = stdout
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => SHA_RE.test(line));

    if (shas.length === 0) {
      if (openRound.status === 'awaiting_reply') {
        return;
      }
      if (
        existingResult &&
        typeof existingResult === 'object' &&
        Array.isArray(existingResult.reportedShas) &&
        existingResult.reportedShas.length === 0
      ) {
        return;
      }
      const awaitingPayload = {
        roundId: openRound.roundId,
        conversationId: input.conversationId,
        repoRoot: openRound.repoRoot,
        branch: typeof openRound.branch === 'string' ? openRound.branch : null,
        preReviewSha,
        postReviewSha: preReviewSha,
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: new Date().toISOString(),
      };
      atomicWriteJson(openRound.resultPath, awaitingPayload);
      return;
    }

    const resultPayload = {
      roundId: openRound.roundId,
      conversationId: input.conversationId,
      repoRoot: openRound.repoRoot,
      branch: typeof openRound.branch === 'string' ? openRound.branch : '',
      preReviewSha,
      postReviewSha: shas.at(-1),
      reportedShas: shas,
      recordedAt: new Date().toISOString(),
    };

    atomicWriteJson(openRound.resultPath, resultPayload);
  } catch {
    // Fail open on any error so agent execution is never blocked.
  } finally {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

await main();
