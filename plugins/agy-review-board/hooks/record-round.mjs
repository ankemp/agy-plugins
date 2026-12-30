import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tryRealpath, writeJsonAtomic } from '@agy/plugin-utils';
import {
  captureRepoState,
  createTurnStore,
  discoverHookGitRoots,
  reconcileSnapshotDiff,
} from '../sidecars/review/lib/turns.mjs';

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

function readOpenRound(dataDir, conversationId) {
  const openRoundsPath = path.join(dataDir, 'open-rounds.json');
  if (!fs.existsSync(openRoundsPath)) return null;
  let openRounds;
  try {
    openRounds = JSON.parse(fs.readFileSync(openRoundsPath, 'utf8'));
  } catch {
    return null;
  }
  if (!openRounds || typeof openRounds !== 'object' || Array.isArray(openRounds)) return null;
  if (!Object.hasOwn(openRounds, conversationId)) return null;

  const openRound = openRounds[conversationId];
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
    return null;
  }

  let existingResult = null;
  if (fs.existsSync(openRound.resultPath)) {
    try {
      existingResult = JSON.parse(fs.readFileSync(openRound.resultPath, 'utf8'));
    } catch {
      existingResult = null;
    }
  }

  const isCompleted = Boolean(
    existingResult &&
      typeof existingResult === 'object' &&
      (existingResult.outcome === 'completed' ||
        (Array.isArray(existingResult.reportedShas) && existingResult.reportedShas.length > 0)),
  );

  return {
    openRound,
    realRepoRoot: tryRealpath(openRound.repoRoot) ?? path.resolve(openRound.repoRoot),
    existingResult,
    isCompleted,
  };
}

function computeRoundCommits(openRound) {
  if (!fs.existsSync(openRound.repoRoot)) {
    return { valid: false, shas: [], preReviewSha: null };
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
      return { valid: false, shas: [], preReviewSha: null };
    }
    if (currentBranch !== openRound.branch) {
      return { valid: false, shas: [], preReviewSha: null };
    }
  }

  const rawPreSha =
    typeof openRound.preReviewSha === 'string' ? openRound.preReviewSha.trim().toLowerCase() : '';
  let revRange;
  let preReviewSha = null;
  if (rawPreSha.length > 0) {
    if (!SHA_RE.test(rawPreSha)) return { valid: false, shas: [], preReviewSha: null };
    preReviewSha = rawPreSha;
    revRange = `${preReviewSha}..HEAD`;
  } else if (
    openRound.preReviewSha === null ||
    openRound.preReviewSha === undefined ||
    openRound.preReviewSha === ''
  ) {
    if (openRound.unbornHead === false) return { valid: false, shas: [], preReviewSha: null };
    revRange = 'HEAD';
  } else {
    return { valid: false, shas: [], preReviewSha: null };
  }

  let stdout = '';
  try {
    stdout = execFileSync(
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
  } catch {
    if (revRange === 'HEAD') {
      // Unborn HEAD with 0 commits exits 128 ("fatal: ambiguous argument 'HEAD'").
      // Treat as 0 commits so uncommitted review fixes still complete the round.
      return { valid: true, shas: [], preReviewSha };
    }
    return { valid: false, shas: [], preReviewSha };
  }

  const shas = stdout
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => SHA_RE.test(line));

  return { valid: true, shas, preReviewSha };
}

async function main() {
  try {
    const raw = await readStdinUtf8();
    if (!raw || raw.trim().length === 0) return;

    const input = JSON.parse(raw);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    if (input.fullyIdle !== true) return;
    if (typeof input.conversationId !== 'string' || input.conversationId.length === 0) return;

    const dataDir = resolveDataDir(input.artifactDirectoryPath);
    if (!dataDir) return;

    const canCompleteRound = input.terminationReason === 'NO_TOOL_CALL' && !hasError(input.error);
    const roundContext = canCompleteRound ? readOpenRound(dataDir, input.conversationId) : null;
    const roundCommitInfo =
      roundContext && !roundContext.isCompleted
        ? computeRoundCommits(roundContext.openRound)
        : { valid: false, shas: [], preReviewSha: null };
    const roundEligible = Boolean(
      roundContext && !roundContext.isCompleted && roundCommitInfo.valid,
    );

    const turnStore = createTurnStore(dataDir);
    const pending = turnStore.readPendingTurn(input.conversationId);
    let matchedTurnId = null;
    let matchedTurnChangedCount = 0;

    if (pending && typeof pending === 'object') {
      try {
        const beforeByRoot = new Map();
        if (Array.isArray(pending.repos)) {
          for (const entry of pending.repos) {
            if (!entry || typeof entry.repoRoot !== 'string' || entry.repoRoot.length === 0) {
              continue;
            }
            const realRoot = tryRealpath(entry.repoRoot) ?? path.resolve(entry.repoRoot);
            beforeByRoot.set(realRoot, entry);
          }
        }

        const discoveredRoots = await discoverHookGitRoots(
          Array.isArray(input.workspacePaths) ? input.workspacePaths : [],
          typeof input.cwd === 'string' ? input.cwd : null,
        );
        const targetRoots = new Set(beforeByRoot.keys());
        for (const root of discoveredRoots) {
          targetRoots.add(root.repoRoot);
        }

        for (const rootPath of targetRoots) {
          if (!fs.existsSync(rootPath)) continue;
          try {
            const after = await captureRepoState(rootPath, dataDir);
            const prior = beforeByRoot.get(after.repoRoot) ?? beforeByRoot.get(rootPath);
            const beforeState = prior?.beforeState ?? { headSha: null, overlays: {} };
            const { files } = await reconcileSnapshotDiff(after.repoRoot, beforeState, after.state);

            const matchesRound = Boolean(
              roundEligible &&
                roundContext.realRepoRoot === after.repoRoot &&
                (!roundContext.openRound.branch ||
                  roundContext.openRound.branch === 'HEAD' ||
                  roundContext.openRound.branch === after.branch),
            );
            const shouldStampRound =
              matchesRound && (files.length > 0 || roundCommitInfo.shas.length > 0);

            const { turn } = await turnStore.appendTurn(after.repoRoot, after.branch, {
              conversationId: input.conversationId,
              prompt: typeof pending.prompt === 'string' ? pending.prompt : '',
              startedAt:
                typeof pending.startedAt === 'string'
                  ? pending.startedAt
                  : new Date().toISOString(),
              endedAt: new Date().toISOString(),
              terminationReason:
                typeof input.terminationReason === 'string' ? input.terminationReason : null,
              roundId: shouldStampRound ? roundContext.openRound.roundId : null,
              beforeState,
              afterState: after.state,
              files,
            });

            if (matchesRound) {
              matchedTurnId = turn.turnId;
              matchedTurnChangedCount = files.length;
            }
          } catch {
            // Skip a single failing repo without blocking other repos or round completion.
          }
        }
      } finally {
        turnStore.clearPendingTurn(input.conversationId);
      }
    }

    if (!roundEligible) return;

    const { openRound, existingResult } = roundContext;
    const { shas, preReviewSha } = roundCommitInfo;

    if (shas.length === 0 && matchedTurnChangedCount === 0) {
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
        changedFileCount: 0,
        turnId: matchedTurnId,
        recordedAt: new Date().toISOString(),
      };
      writeJsonAtomic(openRound.resultPath, awaitingPayload);
      return;
    }

    const resultPayload = {
      roundId: openRound.roundId,
      conversationId: input.conversationId,
      repoRoot: openRound.repoRoot,
      branch: typeof openRound.branch === 'string' ? openRound.branch : '',
      preReviewSha,
      postReviewSha: shas.length > 0 ? shas.at(-1) : preReviewSha,
      reportedShas: shas,
      outcome: 'completed',
      changedFileCount: matchedTurnChangedCount,
      turnId: matchedTurnId,
      recordedAt: new Date().toISOString(),
    };

    writeJsonAtomic(openRound.resultPath, resultPayload);
  } catch {
    // Fail open on any error so agent execution is never blocked.
  } finally {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

await main();
