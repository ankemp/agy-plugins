import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const GIT_TIMEOUT_MS = 5_000;

function readStdinUtf8() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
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

    const rawPreSha =
      typeof openRound.preReviewSha === 'string' ? openRound.preReviewSha.trim().toLowerCase() : '';
    let revRange;
    let preReviewSha = null;
    if (rawPreSha.length > 0) {
      if (!SHA_RE.test(rawPreSha)) return;
      preReviewSha = rawPreSha;
      revRange = `${preReviewSha}..HEAD`;
    } else if (openRound.preReviewSha === null || openRound.preReviewSha === undefined || openRound.preReviewSha === '') {
      revRange = 'HEAD';
    } else {
      return;
    }

    const stdout = execFileSync(
      'git',
      ['-C', openRound.repoRoot, 'rev-list', '--reverse', revRange],
      {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const shas = stdout
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => SHA_RE.test(line));

    if (shas.length === 0) return;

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
