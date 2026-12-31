import fs from 'node:fs';
import path from 'node:path';
import { withFileLock, writeJsonAtomicAsync, writeTextAtomicAsync } from '@agy/plugin-utils';
import {
  VALID_AUTHORS,
  isDismissedComment,
  isProposedComment,
  isRoundEligibleComment,
  isSendableComment,
  isTopLevelComment,
  normalizeCommentMetadata,
} from '../shared/comment-rules.mjs';
import { compareStrings, renderRoundMarkdown } from '../shared/round-markdown.mjs';
import { computeFindingFingerprint } from './anchor-extract.mjs';
import { normalizeRepoKey } from './env.mjs';
import { lruSet } from './lru.mjs';

export { renderRoundMarkdown };

const RESULT_FILE_RE = /^round-(\d+)-result\.json$/;
const OPEN_MODES = new Set(['quick-fix', 'plan']);
const TRIAGE_ACTIONS = new Set(['approve', 'dismiss', 'reopen_proposed']);
const BULK_TRIAGE_ACTIONS = new Set(['approve', 'dismiss']);
const MAX_STATE_CACHE = 64;
const OPEN_ROUND_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function fileStatKey(filePath) {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return stat.isFile() ? `${stat.mtimeNs}:${stat.size}:${stat.ino}` : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 'missing';
    }
    return null;
  }
}

function dirStatKey(dirPath) {
  try {
    const stat = fs.statSync(dirPath, { bigint: true });
    return stat.isDirectory() ? `${stat.mtimeNs}:${stat.ino}` : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 'missing';
    }
    return null;
  }
}

function pruneStaleOpenRounds(openRounds, nowMs = Date.now()) {
  const cutoff = nowMs - OPEN_ROUND_MAX_AGE_MS;
  const pruned = {};
  for (const [convId, entry] of Object.entries(openRounds)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const createdMs =
      typeof entry.createdAt === 'string' ? Date.parse(entry.createdAt) : Number.NaN;
    if (Number.isFinite(createdMs) && createdMs < cutoff) {
      continue;
    }
    pruned[convId] = entry;
  }
  return pruned;
}

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function readJsonOrNullAsync(filePath) {
  try {
    return JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function statSignature(filePath) {
  const key = fileStatKey(filePath);
  return key && key !== 'missing' ? key : 'none';
}

function normalizeSha(sha) {
  if (typeof sha !== 'string') return null;
  const trimmed = sha.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeShaList(shas) {
  if (!Array.isArray(shas)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of shas) {
    const sha = normalizeSha(raw);
    if (sha && !seen.has(sha)) {
      seen.add(sha);
      out.push(sha);
    }
  }
  return out;
}

function createCodedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function createNotFoundError(message) {
  return createCodedError('ENOENT', message);
}

function createInvalidArgumentError(message) {
  return createCodedError('EINVAL', message);
}

function formatIneligibleRoundCommentsMessage(invalid) {
  const { proposed, dismissed, reply, missing } = invalid;
  if (proposed.length > 0 && dismissed.length === 0 && reply.length === 0 && missing.length === 0) {
    return proposed.length === 1
      ? '1 selected comment is still proposed and must be approved before sending.'
      : `${proposed.length} selected comments are still proposed and must be approved before sending.`;
  }

  const parts = [];
  if (proposed.length > 0) {
    parts.push(`${proposed.length} proposed (must be approved before sending)`);
  }
  if (dismissed.length > 0) {
    parts.push(`${dismissed.length} dismissed`);
  }
  if (reply.length > 0) {
    parts.push(`${reply.length} ${reply.length === 1 ? 'reply' : 'replies'}`);
  }
  if (missing.length > 0) {
    const listed = missing.slice(0, 3).join(', ');
    const suffix = missing.length > 3 ? ', ...' : '';
    parts.push(`${missing.length} not found (${listed}${suffix})`);
  }
  return `Cannot start review round: ${parts.join('; ')}.`;
}

function assertAgentMutableTopLevelComment(state, id, verb) {
  const comment = state.comments.find((c) => c.id === id);
  if (!comment) {
    throw createNotFoundError(`Comment not found: ${id}`);
  }
  if (!isTopLevelComment(comment)) {
    throw createCodedError('INVALID_COMMENT_TARGET', `Cannot ${verb} child reply comment: ${id}`);
  }
  if (isProposedComment(comment) || isDismissedComment(comment)) {
    throw createCodedError(
      'FORBIDDEN_TRIAGE_MUTATION',
      `Cannot ${verb} ${comment.triageStatus} finding: ${id}`,
    );
  }
  return comment;
}

function defaultBranchState(repoRoot, branch) {
  return {
    version: 1,
    repoRoot,
    branch,
    baseRefOverride: null,
    recordedBaseSha: null,
    provenance: {},
    rounds: [],
    comments: [],
    viewed: {},
  };
}

function normalizeBranchState(raw, repoRoot, branch) {
  if (!raw || typeof raw !== 'object') {
    return defaultBranchState(repoRoot, branch);
  }
  return {
    version: 1,
    repoRoot: typeof raw.repoRoot === 'string' ? raw.repoRoot : repoRoot,
    branch: typeof raw.branch === 'string' ? raw.branch : branch,
    baseRefOverride:
      typeof raw.baseRefOverride === 'string' && raw.baseRefOverride.length > 0
        ? raw.baseRefOverride
        : null,
    recordedBaseSha:
      typeof raw.recordedBaseSha === 'string' && raw.recordedBaseSha.length > 0
        ? raw.recordedBaseSha
        : null,
    provenance:
      raw.provenance && typeof raw.provenance === 'object' && !Array.isArray(raw.provenance)
        ? { ...raw.provenance }
        : {},
    rounds: Array.isArray(raw.rounds)
      ? raw.rounds.map((r) =>
          r && typeof r === 'object'
            ? {
                ...r,
                turnId: typeof r.turnId === 'string' && r.turnId.length > 0 ? r.turnId : null,
              }
            : r,
        )
      : [],
    comments: Array.isArray(raw.comments) ? [...raw.comments] : [],
    viewed:
      raw.viewed && typeof raw.viewed === 'object' && !Array.isArray(raw.viewed)
        ? { ...raw.viewed }
        : {},
  };
}

function buildLinkedReply(parent, { body, author = 'agent' }) {
  const reply = {
    id: `c-${crypto.randomUUID()}`,
    filePath: typeof parent.filePath === 'string' ? parent.filePath : '',
    side: parent.side === 'deletions' ? 'deletions' : 'additions',
    lineNumber: Number.isInteger(parent.lineNumber) ? parent.lineNumber : 0,
    ...(typeof parent.endLineNumber === 'number' && Number.isFinite(parent.endLineNumber)
      ? { endLineNumber: parent.endLineNumber }
      : {}),
    quote: typeof parent.quote === 'string' ? parent.quote : '',
    anchor: {
      before: Array.isArray(parent.anchor?.before) ? [...parent.anchor.before] : [],
      after: Array.isArray(parent.anchor?.after) ? [...parent.anchor.after] : [],
    },
    body: typeof body === 'string' ? body : '',
    createdAt: new Date().toISOString(),
    resolved: false,
    resolvedBy: null,
    roundId: null,
    author: VALID_AUTHORS.includes(author) ? author : 'agent',
    parentId: parent.id,
  };
  return reply;
}

/**
 * Creates an external JSON state store rooted strictly under `dataDir`.
 *
 * Reads (`loadBranchState`, `hasPendingRoundResults`, `getOpenRoundForConversation`)
 * are lock-free and atomic-rename-safe. All mutations acquire `<stateDir>/.branch-state.lock`,
 * re-read fresh from disk inside the lock, and persist via `writeJsonAtomicAsync`.
 *
 * @param {string} dataDir
 */
export function createStateStore(dataDir) {
  const openRoundsPath = path.join(dataDir, 'open-rounds.json');
  const openRoundsLockPath = path.join(dataDir, '.open-rounds.lock');
  const branchStateCache = new Map();
  const reviewsDirCache = new Map();
  let openRoundsCache = null;

  function invalidateWrite(dest) {
    if (dest === openRoundsPath) {
      openRoundsCache = null;
    }
    branchStateCache.delete(dest);
    reviewsDirCache.delete(path.dirname(dest));
  }

  async function writeJsonCachedAsync(dest, value) {
    await writeJsonAtomicAsync(dest, value);
    invalidateWrite(dest);
  }

  function getBranchPaths(repoRoot, branch) {
    const { repoHash, branchSlug } = normalizeRepoKey(repoRoot, branch);
    const stateDir = path.join(dataDir, 'state', repoHash, branchSlug);
    const reviewsDir = path.join(dataDir, 'reviews', repoHash, branchSlug);
    return {
      repoHash,
      branchSlug,
      stateDir,
      statePath: path.join(stateDir, 'branch-state.json'),
      lockPath: path.join(stateDir, '.branch-state.lock'),
      reviewsDir,
    };
  }

  function readOpenRounds() {
    const statKey = fileStatKey(openRoundsPath);
    if (statKey === 'missing' || !statKey) {
      openRoundsCache = null;
      return {};
    }
    if (openRoundsCache && openRoundsCache.statKey === statKey) {
      return structuredClone(openRoundsCache.value);
    }
    const parsed = readJsonOrNull(openRoundsPath);
    const value =
      !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ? {} : { ...parsed };
    openRoundsCache = { statKey, value };
    return structuredClone(value);
  }

  async function readOpenRoundsFresh() {
    const parsed = await readJsonOrNullAsync(openRoundsPath);
    return !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ? {} : { ...parsed };
  }

  async function withLockedOpenRounds(fn) {
    return withFileLock(openRoundsLockPath, async () => fn(await readOpenRoundsFresh()));
  }

  async function writeOpenRoundsAsync(openRounds) {
    const pruned = pruneStaleOpenRounds(openRounds);
    await writeJsonCachedAsync(openRoundsPath, pruned);
  }

  function readBranchStateRaw(repoRoot, branch) {
    const paths = getBranchPaths(repoRoot, branch);
    const statKey = fileStatKey(paths.statePath);
    if (statKey === 'missing') {
      branchStateCache.delete(paths.statePath);
      return {
        paths,
        state: defaultBranchState(repoRoot, branch),
      };
    }
    if (statKey) {
      const cached = branchStateCache.get(paths.statePath);
      if (cached && cached.statKey === statKey) {
        lruSet(branchStateCache, paths.statePath, cached, MAX_STATE_CACHE);
        return {
          paths,
          state: structuredClone(cached.value),
        };
      }
    }
    const normalized = normalizeBranchState(readJsonOrNull(paths.statePath), repoRoot, branch);
    if (statKey) {
      lruSet(branchStateCache, paths.statePath, { statKey, value: normalized }, MAX_STATE_CACHE);
    }
    return {
      paths,
      state: structuredClone(normalized),
    };
  }

  async function withLockedBranchState(repoRoot, branch, fn) {
    const paths = getBranchPaths(repoRoot, branch);
    return withFileLock(paths.lockPath, async () => {
      const state = normalizeBranchState(
        await readJsonOrNullAsync(paths.statePath),
        repoRoot,
        branch,
      );
      return fn({ paths, state });
    });
  }

  function listPendingResultFiles(reviewsDir, { fresh = false } = {}) {
    if (fresh) {
      reviewsDirCache.delete(reviewsDir);
    } else {
      const statKey = dirStatKey(reviewsDir);
      if (statKey === 'missing') {
        reviewsDirCache.delete(reviewsDir);
        return [];
      }
      if (statKey) {
        const cached = reviewsDirCache.get(reviewsDir);
        if (cached && cached.statKey === statKey) {
          lruSet(reviewsDirCache, reviewsDir, cached, MAX_STATE_CACHE);
          return structuredClone(cached.value);
        }
      }
    }
    let entries;
    try {
      entries = fs.readdirSync(reviewsDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        reviewsDirCache.delete(reviewsDir);
        return [];
      }
      throw err;
    }
    const list = entries
      .filter((entry) => entry.isFile() && RESULT_FILE_RE.test(entry.name))
      .map((entry) => {
        const match = RESULT_FILE_RE.exec(entry.name);
        return {
          name: entry.name,
          index: Number.parseInt(match[1], 10),
          fullPath: path.join(reviewsDir, entry.name),
        };
      })
      .sort((a, b) => a.index - b.index || compareStrings(a.name, b.name));
    if (!fresh) {
      const statKey = dirStatKey(reviewsDir);
      if (statKey && statKey !== 'missing') {
        lruSet(reviewsDirCache, reviewsDir, { statKey, value: list }, MAX_STATE_CACHE);
      }
    }
    return structuredClone(list);
  }

  function isMatchingOpenRound(entry, { repoHash, branchSlug, roundId }) {
    return Boolean(
      entry &&
        entry.repoHash === repoHash &&
        entry.branchSlug === branchSlug &&
        entry.roundId === roundId,
    );
  }

  function forEachMatchingOpenRound(
    openRounds,
    { conversationId, repoHash, branchSlug, roundId },
    visitor,
    { stopAfterDirectMatch = false } = {},
  ) {
    const criteria = { repoHash, branchSlug, roundId };
    if (typeof conversationId === 'string' && conversationId.length > 0) {
      const entry = openRounds[conversationId];
      if (isMatchingOpenRound(entry, criteria)) {
        visitor(conversationId, entry);
        if (stopAfterDirectMatch) {
          return;
        }
      }
    }

    for (const [key, entry] of Object.entries(openRounds)) {
      if (isMatchingOpenRound(entry, criteria)) {
        visitor(key, entry);
      }
    }
  }

  function markMatchingOpenRoundAwaitingReply(openRounds, match) {
    let changed = false;

    forEachMatchingOpenRound(
      openRounds,
      match,
      (_key, entry) => {
        if (entry.status !== 'awaiting_reply') {
          entry.status = 'awaiting_reply';
          changed = true;
        }
      },
      { stopAfterDirectMatch: true },
    );

    return changed;
  }

  function removeMatchingOpenRounds(openRounds, match) {
    let changed = false;
    let matchedConversationId = null;

    forEachMatchingOpenRound(openRounds, match, (key) => {
      delete openRounds[key];
      changed = true;
      if (!matchedConversationId) {
        matchedConversationId = key;
      }
    });

    return { changed, matchedConversationId };
  }

  /**
   * Lock-free synchronous check for pending `round-N-result.json` files.
   *
   * @param {string} repoRoot
   * @param {string} branch
   * @returns {boolean}
   */
  function hasPendingRoundResults(repoRoot, branch) {
    const paths = getBranchPaths(repoRoot, branch);
    return listPendingResultFiles(paths.reviewsDir).length > 0;
  }

  /**
   * Lock-free synchronous read of `branch-state.json`.
   * Never ingests pending round results or touches `open-rounds.json`.
   *
   * @param {string} repoRoot
   * @param {string} branch
   */
  function loadBranchState(repoRoot, branch) {
    return readBranchStateRaw(repoRoot, branch).state;
  }

  /**
   * Sidecar-exclusive locked ingestion of pending `round-N-result.json` files.
   *
   * @param {string} repoRoot
   * @param {string} branch
   * @returns {Promise<{ state: object, ingestedCount: number }>}
   */
  async function ingestPendingRoundResults(repoRoot, branch) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const pendingFiles = listPendingResultFiles(paths.reviewsDir, { fresh: true });
      if (pendingFiles.length === 0) {
        return { state, ingestedCount: 0 };
      }

      return withLockedOpenRounds(async (openRounds) => {
        let stateChanged = false;
        let openRoundsChanged = false;
        const filesToRemove = [];

        for (const file of pendingFiles) {
          let result;
          try {
            result = JSON.parse(await fs.promises.readFile(file.fullPath, 'utf8'));
          } catch {
            continue;
          }
          if (
            !result ||
            typeof result !== 'object' ||
            typeof result.roundId !== 'string' ||
            result.roundId.length === 0 ||
            !Array.isArray(result.reportedShas)
          ) {
            continue;
          }

          const round = state.rounds.find((r) => r.roundId === result.roundId);
          if (!round) {
            continue;
          }

          // Never overwrite terminal rounds (completed/exported/failed); unlink stale result files.
          if (round.status !== 'open' && round.status !== 'awaiting_reply') {
            const removed = removeMatchingOpenRounds(openRounds, {
              conversationId: null,
              repoHash: paths.repoHash,
              branchSlug: paths.branchSlug,
              roundId: round.roundId,
            });
            if (removed.changed) {
              openRoundsChanged = true;
            }
            filesToRemove.push(file.fullPath);
            continue;
          }

          const reportedShas = normalizeShaList(result.reportedShas);
          const shouldComplete =
            result.outcome === 'completed' ||
            (result.outcome !== 'awaiting_reply' && reportedShas.length > 0);
          if (!shouldComplete) {
            if (round.status !== 'awaiting_reply') {
              round.status = 'awaiting_reply';
              stateChanged = true;
            }
            if (
              markMatchingOpenRoundAwaitingReply(openRounds, {
                conversationId:
                  typeof result.conversationId === 'string' ? result.conversationId : null,
                repoHash: paths.repoHash,
                branchSlug: paths.branchSlug,
                roundId: round.roundId,
              })
            ) {
              openRoundsChanged = true;
            }
            filesToRemove.push(file.fullPath);
            continue;
          }

          const postReviewSha =
            normalizeSha(result.postReviewSha) ??
            reportedShas.at(-1) ??
            normalizeSha(round.preReviewSha) ??
            null;

          round.reportedShas = reportedShas;
          round.postReviewSha = postReviewSha;
          round.status = 'completed';
          round.turnId =
            typeof result.turnId === 'string' && result.turnId.length > 0
              ? result.turnId
              : (round.turnId ?? null);

          const removed = removeMatchingOpenRounds(openRounds, {
            conversationId:
              typeof result.conversationId === 'string' ? result.conversationId : null,
            repoHash: paths.repoHash,
            branchSlug: paths.branchSlug,
            roundId: round.roundId,
          });
          if (removed.changed) {
            openRoundsChanged = true;
          }

          const convId =
            (typeof result.conversationId === 'string' && result.conversationId.length > 0
              ? result.conversationId
              : null) ??
            removed.matchedConversationId ??
            null;
          const recordedAt =
            typeof result.recordedAt === 'string' && result.recordedAt.length > 0
              ? result.recordedAt
              : new Date().toISOString();
          const baseSha =
            normalizeSha(result.preReviewSha) ?? normalizeSha(round.preReviewSha) ?? null;

          for (const sha of reportedShas) {
            state.provenance[sha] = {
              conversationId: convId,
              task: null,
              wave: null,
              kind: 'review-followup',
              roundId: round.roundId,
              baseSha,
              recordedAt,
            };
          }

          stateChanged = true;
          filesToRemove.push(file.fullPath);
        }

        if (stateChanged) {
          await writeJsonCachedAsync(paths.statePath, state);
        }
        if (openRoundsChanged) {
          await writeOpenRoundsAsync(openRounds);
        }
        for (const filePath of filesToRemove) {
          try {
            await fs.promises.unlink(filePath);
            reviewsDirCache.delete(path.dirname(filePath));
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              throw err;
            }
          }
        }

        return { state, ingestedCount: filesToRemove.length };
      });
    });
  }

  function getStateSignature(repoRoot, branch) {
    const paths = getBranchPaths(repoRoot, branch);
    const pendingFiles = listPendingResultFiles(paths.reviewsDir);
    const pendingSig =
      pendingFiles.length > 0
        ? pendingFiles.map((f) => `${f.name}:${statSignature(f.fullPath)}`).join(',')
        : 'none';
    return `state:${statSignature(paths.statePath)}|open:${statSignature(openRoundsPath)}|results:${pendingSig}|turns:${statSignature(path.join(paths.stateDir, 'turns.json'))}`;
  }

  async function saveBaseRefOverride(repoRoot, branch, baseRef) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const normalized =
        typeof baseRef === 'string' && baseRef.trim().length > 0 ? baseRef.trim() : null;
      state.baseRefOverride = normalized;
      await writeJsonCachedAsync(paths.statePath, state);
      return state;
    });
  }

  async function mergeSwarmProvenance(repoRoot, branch, conversationId, parsed) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      let changed = false;

      const baseSha = normalizeSha(parsed?.baseSha);
      if (baseSha && !state.recordedBaseSha) {
        state.recordedBaseSha = baseSha;
        changed = true;
      }

      const landed = Array.isArray(parsed?.landed) ? parsed.landed : [];
      const collapsed = new Map();
      for (const item of landed) {
        const sha = normalizeSha(item?.sha);
        if (!sha) continue;
        const prev = collapsed.get(sha);
        const task = typeof item.task === 'string' && item.task.length > 0 ? item.task : null;
        const wave = typeof item.wave === 'string' && item.wave.length > 0 ? item.wave : null;
        const time = typeof item.time === 'string' && item.time.length > 0 ? item.time : null;
        collapsed.set(sha, {
          task: task ?? prev?.task ?? null,
          wave: wave ?? prev?.wave ?? null,
          time: time ?? prev?.time ?? null,
        });
      }

      const entryBaseSha = baseSha ?? state.recordedBaseSha ?? null;
      const convId =
        typeof conversationId === 'string' && conversationId.length > 0 ? conversationId : null;

      for (const [sha, item] of collapsed.entries()) {
        const existing = state.provenance[sha];
        if (existing && existing.kind !== 'plan') {
          continue;
        }

        if (existing) {
          const nextTask = item.task ?? existing.task ?? null;
          const nextWave = item.wave ?? existing.wave ?? null;
          const nextBaseSha = existing.baseSha ?? entryBaseSha;
          const nextConvId = existing.conversationId ?? convId;
          if (
            nextTask !== existing.task ||
            nextWave !== existing.wave ||
            nextBaseSha !== existing.baseSha ||
            nextConvId !== existing.conversationId
          ) {
            state.provenance[sha] = {
              ...existing,
              conversationId: nextConvId,
              task: nextTask,
              wave: nextWave,
              baseSha: nextBaseSha,
            };
            changed = true;
          }
          continue;
        }

        state.provenance[sha] = {
          conversationId: convId,
          task: item.task,
          wave: item.wave,
          kind: 'plan',
          roundId: null,
          baseSha: entryBaseSha,
          recordedAt: item.time ?? new Date().toISOString(),
        };
        changed = true;
      }

      if (changed) {
        await writeJsonCachedAsync(paths.statePath, state);
      }
      return state;
    });
  }

  async function addComment(repoRoot, branch, input) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const meta = normalizeCommentMetadata(input);
      const resolved = Boolean(input?.resolved);
      const comment = {
        id:
          typeof input?.id === 'string' && input.id.length > 0
            ? input.id
            : `c-${crypto.randomUUID()}`,
        filePath: typeof input?.filePath === 'string' ? input.filePath : '',
        side: input?.side === 'deletions' ? 'deletions' : 'additions',
        lineNumber: Number.isInteger(input?.lineNumber) ? input.lineNumber : 0,
        ...(typeof input?.endLineNumber === 'number' && Number.isFinite(input.endLineNumber)
          ? { endLineNumber: input.endLineNumber }
          : {}),
        quote: typeof input?.quote === 'string' ? input.quote : '',
        anchor: {
          before: Array.isArray(input?.anchor?.before) ? input.anchor.before : [],
          after: Array.isArray(input?.anchor?.after) ? input.anchor.after : [],
        },
        body: typeof input?.body === 'string' ? input.body : '',
        createdAt:
          typeof input?.createdAt === 'string' && input.createdAt.length > 0
            ? input.createdAt
            : new Date().toISOString(),
        resolved,
        resolvedBy: meta.resolvedBy !== undefined ? meta.resolvedBy : resolved ? 'human' : null,
        roundId:
          typeof input?.roundId === 'string' && input.roundId.length > 0 ? input.roundId : null,
        author: meta.author ?? 'human',
        parentId: meta.parentId ?? null,
        ...(meta.triageStatus !== undefined ? { triageStatus: meta.triageStatus } : {}),
        ...(meta.source !== undefined ? { source: meta.source } : {}),
        ...(meta.severity !== undefined ? { severity: meta.severity } : {}),
        ...(meta.category !== undefined ? { category: meta.category } : {}),
        ...(meta.fingerprint !== undefined ? { fingerprint: meta.fingerprint } : {}),
      };
      state.comments.push(comment);
      await writeJsonCachedAsync(paths.statePath, state);
      return comment;
    });
  }

  async function updateComment(repoRoot, branch, id, patch) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const comment = state.comments.find((c) => c.id === id);
      if (!comment) {
        throw createNotFoundError(`Comment not found: ${id}`);
      }
      if (typeof patch?.body === 'string') {
        comment.body = patch.body;
      }
      if (typeof patch?.resolved === 'boolean') {
        comment.resolved = patch.resolved;
        comment.resolvedBy = patch.resolved ? 'human' : null;
      }
      await writeJsonCachedAsync(paths.statePath, state);
      return comment;
    });
  }

  async function deleteComment(repoRoot, branch, id) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const hasTarget = state.comments.some((c) => c.id === id);
      if (!hasTarget) {
        return false;
      }
      state.comments = state.comments.filter((c) => c.id !== id && c.parentId !== id);
      await writeJsonCachedAsync(paths.statePath, state);
      return true;
    });
  }

  async function triageComment(repoRoot, branch, id, { action, body } = {}) {
    if (!TRIAGE_ACTIONS.has(action)) {
      throw createCodedError('INVALID_TRIAGE_ACTION', `Invalid triage action: ${String(action)}`);
    }
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const comment = state.comments.find((c) => c.id === id);
      if (!comment) {
        throw createNotFoundError(`Comment not found: ${id}`);
      }
      if (!isTopLevelComment(comment)) {
        throw createCodedError('INVALID_TRIAGE_ACTION', 'Cannot triage a child reply comment');
      }
      if (comment.author !== 'agent' && !comment.triageStatus) {
        throw createCodedError('INVALID_TRIAGE_ACTION', 'Cannot triage a human review comment');
      }
      if (
        action === 'reopen_proposed' &&
        ((comment.roundId ?? null) !== null || comment.resolved === true)
      ) {
        throw createCodedError(
          'FORBIDDEN_TRIAGE_MUTATION',
          'Cannot reopen a finding that has already been sent or resolved',
        );
      }
      comment.triageStatus =
        action === 'approve' ? 'approved' : action === 'dismiss' ? 'dismissed' : 'proposed';
      if (typeof body === 'string') {
        comment.body = body;
      }
      await writeJsonCachedAsync(paths.statePath, state);
      return comment;
    });
  }

  async function bulkTriageComments(repoRoot, branch, { action, source, severity } = {}) {
    if (!BULK_TRIAGE_ACTIONS.has(action)) {
      throw createCodedError(
        'INVALID_TRIAGE_ACTION',
        `Invalid bulk triage action: ${String(action)}`,
      );
    }
    const sourceFilter =
      typeof source === 'string' && source.trim().length > 0 ? source.trim() : null;
    const severityFilter =
      typeof severity === 'string' && severity.trim().length > 0 ? severity.trim() : null;
    const nextStatus = action === 'approve' ? 'approved' : 'dismissed';

    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const updated = [];
      for (const comment of state.comments) {
        if (!isProposedComment(comment)) continue;
        if (sourceFilter && comment.source !== sourceFilter) continue;
        if (severityFilter && comment.severity !== severityFilter) continue;
        comment.triageStatus = nextStatus;
        updated.push(comment);
      }
      if (updated.length > 0) {
        await writeJsonCachedAsync(paths.statePath, state);
      }
      return { updatedCount: updated.length, comments: updated };
    });
  }

  async function importFindings(
    repoRoot,
    branch,
    { source, findings, replaceProposedForSource = false, forceReopenDismissed = false } = {},
  ) {
    const normalizedSource = typeof source === 'string' ? source.trim() : '';
    if (!normalizedSource) {
      throw createInvalidArgumentError('source is required for importFindings');
    }
    if (!Array.isArray(findings)) {
      throw createInvalidArgumentError('findings must be an array');
    }

    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      let replaced = 0;
      if (replaceProposedForSource) {
        const removedIds = new Set();
        for (const c of state.comments) {
          if (
            isProposedComment(c) &&
            (c.roundId ?? null) === null &&
            c.source === normalizedSource
          ) {
            removedIds.add(c.id);
          }
        }
        if (removedIds.size > 0) {
          state.comments = state.comments.filter(
            (c) => !removedIds.has(c.id) && !(c.parentId && removedIds.has(c.parentId)),
          );
          replaced = removedIds.size;
        }
      }

      const unsentByFingerprint = new Map();
      for (const existing of state.comments) {
        if (
          isTopLevelComment(existing) &&
          (existing.roundId ?? null) === null &&
          typeof existing.fingerprint === 'string' &&
          existing.fingerprint.length > 0
        ) {
          unsentByFingerprint.set(existing.fingerprint, existing);
        }
      }

      let imported = 0;
      let skippedDuplicate = 0;
      let skippedDismissed = 0;
      const commentIds = [];
      const comments = [];
      let changed = replaced > 0;

      for (const raw of findings) {
        const meta = normalizeCommentMetadata(raw);
        const filePath = typeof raw?.filePath === 'string' ? raw.filePath : '';
        const side = raw?.side === 'deletions' ? 'deletions' : 'additions';
        const lineNumber = Number.isInteger(raw?.lineNumber) ? raw.lineNumber : 0;
        const endLineNumber =
          typeof raw?.endLineNumber === 'number' &&
          Number.isFinite(raw.endLineNumber) &&
          raw.endLineNumber > lineNumber
            ? raw.endLineNumber
            : undefined;
        const quote = typeof raw?.quote === 'string' ? raw.quote : '';
        const anchor = {
          before: Array.isArray(raw?.anchor?.before) ? [...raw.anchor.before] : [],
          after: Array.isArray(raw?.anchor?.after) ? [...raw.anchor.after] : [],
        };
        const body = typeof raw?.body === 'string' ? raw.body : '';
        const fingerprint =
          meta.fingerprint ||
          computeFindingFingerprint({
            source: normalizedSource,
            filePath,
            side,
            lineNumber,
            endLineNumber,
            body,
          });

        const existing = unsentByFingerprint.get(fingerprint);
        if (existing) {
          if (isDismissedComment(existing)) {
            if (forceReopenDismissed) {
              existing.triageStatus = 'proposed';
              existing.body = body;
              existing.quote = quote;
              existing.anchor = anchor;
              existing.source = normalizedSource;
              existing.resolved = false;
              existing.resolvedBy = null;
              if (meta.severity !== undefined) {
                existing.severity = meta.severity;
              }
              if (meta.category !== undefined) {
                existing.category = meta.category;
              }
              imported += 1;
              commentIds.push(existing.id);
              comments.push(existing);
              changed = true;
            } else {
              skippedDismissed += 1;
            }
          } else {
            skippedDuplicate += 1;
          }
          continue;
        }

        const comment = {
          id:
            typeof raw?.id === 'string' && raw.id.length > 0 ? raw.id : `c-${crypto.randomUUID()}`,
          filePath,
          side,
          lineNumber,
          ...(endLineNumber !== undefined ? { endLineNumber } : {}),
          quote,
          anchor,
          body,
          createdAt:
            typeof raw?.createdAt === 'string' && raw.createdAt.length > 0
              ? raw.createdAt
              : new Date().toISOString(),
          resolved: false,
          resolvedBy: null,
          roundId: null,
          author: 'agent',
          triageStatus: 'proposed',
          source: normalizedSource,
          fingerprint,
          parentId: null,
          ...(meta.severity !== undefined ? { severity: meta.severity } : {}),
          ...(meta.category !== undefined ? { category: meta.category } : {}),
        };

        state.comments.push(comment);
        unsentByFingerprint.set(fingerprint, comment);
        commentIds.push(comment.id);
        comments.push(comment);
        imported += 1;
        changed = true;
      }

      if (changed) {
        await writeJsonCachedAsync(paths.statePath, state);
      }

      return {
        imported,
        skippedDuplicate,
        skippedDismissed,
        replaced,
        commentIds,
        comments,
      };
    });
  }

  async function replyToComment(repoRoot, branch, parentId, { body, author = 'agent' } = {}) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const parent = assertAgentMutableTopLevelComment(state, parentId, 'reply to');
      const reply = buildLinkedReply(parent, { body, author });
      state.comments.push(reply);
      await writeJsonCachedAsync(paths.statePath, state);
      return reply;
    });
  }

  async function resolveCommentByAgent(repoRoot, branch, id, { resolutionNote } = {}) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const comment = assertAgentMutableTopLevelComment(state, id, 'resolve');
      comment.resolved = true;
      comment.resolvedBy = 'agent';

      let reply = null;
      if (typeof resolutionNote === 'string' && resolutionNote.trim().length > 0) {
        reply = buildLinkedReply(comment, { body: resolutionNote.trim(), author: 'agent' });
        state.comments.push(reply);
      }

      await writeJsonCachedAsync(paths.statePath, state);
      return { comment, reply };
    });
  }

  async function setFileViewed(repoRoot, branch, filePath, { shaOrHash, viewed }) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      if (viewed) {
        state.viewed[filePath] = {
          shaOrHash: String(shaOrHash ?? ''),
          viewedAt: new Date().toISOString(),
        };
      } else {
        delete state.viewed[filePath];
      }
      await writeJsonCachedAsync(paths.statePath, state);
      return state;
    });
  }

  async function createReviewRound(
    repoRoot,
    branch,
    {
      conversationId = null,
      mode,
      preReviewSha = null,
      unbornHead,
      commentIds,
      generalNote = '',
      registerOpen,
      diffFilePaths = null,
      rejectIfOpen = false,
      model,
      target,
    },
  ) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      let selectedComments;
      if (Array.isArray(commentIds)) {
        const byId = new Map(state.comments.map((c) => [c.id, c]));
        const invalid = {
          proposed: [],
          dismissed: [],
          reply: [],
          missing: [],
        };
        const idSet = new Set();
        for (const id of commentIds) {
          const comment = byId.get(id);
          if (!comment) {
            invalid.missing.push(id);
          } else if (!isTopLevelComment(comment)) {
            invalid.reply.push(id);
          } else if (isProposedComment(comment)) {
            invalid.proposed.push(id);
          } else if (isDismissedComment(comment)) {
            invalid.dismissed.push(id);
          } else if (!isRoundEligibleComment(comment)) {
            invalid.missing.push(id);
          } else {
            idSet.add(id);
          }
        }
        if (
          invalid.proposed.length > 0 ||
          invalid.dismissed.length > 0 ||
          invalid.reply.length > 0 ||
          invalid.missing.length > 0
        ) {
          throw createCodedError(
            'INVALID_ROUND_COMMENTS',
            formatIneligibleRoundCommentsMessage(invalid),
          );
        }
        selectedComments = state.comments.filter((c) => idSet.has(c.id));
      } else {
        selectedComments = state.comments.filter(isSendableComment);
      }

      if (
        rejectIfOpen &&
        state.rounds.some((r) => r.status === 'open' || r.status === 'awaiting_reply')
      ) {
        throw createCodedError(
          'OPEN_ROUND_EXISTS',
          'An open review round already exists for this branch',
        );
      }

      const maxIndex = state.rounds.reduce((max, r) => (r.index > max ? r.index : max), 0);
      const index = maxIndex + 1;
      const roundId = `round-${index}`;
      const createdAt = new Date().toISOString();

      const exportJsonPath = path.join(paths.reviewsDir, `${roundId}.json`);
      const exportMdPath = path.join(paths.reviewsDir, `${roundId}.md`);
      const resultPath = path.join(paths.reviewsDir, `${roundId}-result.json`);
      const status = mode === 'copy' ? 'exported' : 'open';

      const round = {
        roundId,
        index,
        createdAt,
        mode,
        preReviewSha: normalizeSha(preReviewSha),
        postReviewSha: null,
        reportedShas: [],
        status,
        turnId: null,
        exportMdPath,
        exportJsonPath,
        ...(model !== undefined ? { model } : {}),
        ...(target !== undefined ? { target } : {}),
      };

      const shouldRegisterOpen =
        registerOpen !== undefined ? Boolean(registerOpen) : OPEN_MODES.has(mode);
      const hasConversationId = typeof conversationId === 'string' && conversationId.length > 0;

      const commitRoundArtifacts = async () => {
        for (const comment of selectedComments) {
          comment.roundId = roundId;
        }

        const markdown = renderRoundMarkdown({
          round,
          repoRoot,
          branch,
          comments: selectedComments,
          generalNote,
          diffFilePaths,
        });

        await writeJsonAtomicAsync(exportJsonPath, {
          round,
          conversationId,
          repoRoot,
          branch,
          generalNote: typeof generalNote === 'string' ? generalNote : '',
          comments: selectedComments,
        });
        await writeTextAtomicAsync(exportMdPath, markdown);

        state.rounds.push(round);
        await writeJsonCachedAsync(paths.statePath, state);
        return markdown;
      };

      if ((rejectIfOpen && hasConversationId) || (shouldRegisterOpen && hasConversationId)) {
        const markdown = await withLockedOpenRounds(async (openRounds) => {
          if (rejectIfOpen && openRounds[conversationId]) {
            throw createCodedError(
              'OPEN_ROUND_EXISTS',
              'An open review round already exists for this conversation',
            );
          }

          const rendered = await commitRoundArtifacts();

          if (shouldRegisterOpen) {
            openRounds[conversationId] = {
              roundId,
              index,
              repoRoot,
              branch,
              repoHash: paths.repoHash,
              branchSlug: paths.branchSlug,
              preReviewSha: round.preReviewSha,
              ...(typeof unbornHead === 'boolean' ? { unbornHead } : {}),
              resultPath,
              createdAt,
            };
            await writeOpenRoundsAsync(openRounds);
          }

          return rendered;
        });

        return { round, markdown };
      }

      const markdown = await commitRoundArtifacts();
      return { round, markdown };
    });
  }

  async function markRoundFailed(repoRoot, branch, conversationId, roundId) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const round = state.rounds.find((r) => r.roundId === roundId);
      if (round) {
        round.status = 'failed';
        const resultPath = path.join(paths.reviewsDir, `round-${round.index}-result.json`);
        try {
          await fs.promises.unlink(resultPath);
          reviewsDirCache.delete(path.dirname(resultPath));
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw err;
          }
        }
      }
      for (const [sha, entry] of Object.entries(state.provenance)) {
        if (entry && entry.kind === 'review-followup' && entry.roundId === roundId) {
          delete state.provenance[sha];
        }
      }
      for (const comment of state.comments) {
        if (comment.roundId === roundId) {
          comment.roundId = null;
        }
      }
      await writeJsonCachedAsync(paths.statePath, state);

      await withLockedOpenRounds(async (openRounds) => {
        const removed = removeMatchingOpenRounds(openRounds, {
          conversationId: typeof conversationId === 'string' ? conversationId : null,
          repoHash: paths.repoHash,
          branchSlug: paths.branchSlug,
          roundId,
        });
        if (removed.changed) {
          await writeOpenRoundsAsync(openRounds);
        }
      });

      return state;
    });
  }

  async function closeOrReclassifyRound(
    repoRoot,
    branch,
    roundId,
    { action, keepShas, reclassifyKind, postReviewSha },
  ) {
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const round = state.rounds.find((r) => r.roundId === roundId);
      if (!round) {
        throw createNotFoundError(`Round not found: ${roundId}`);
      }

      const now = new Date().toISOString();

      if (action === 'close') {
        await withLockedOpenRounds(async (openRounds) => {
          const removed = removeMatchingOpenRounds(openRounds, {
            conversationId: null,
            repoHash: paths.repoHash,
            branchSlug: paths.branchSlug,
            roundId,
          });

          const finalShas = normalizeShaList(keepShas);
          round.status = 'completed';
          round.reportedShas = finalShas;
          round.postReviewSha =
            normalizeSha(postReviewSha) ??
            finalShas.at(-1) ??
            normalizeSha(round.preReviewSha) ??
            null;

          for (const sha of finalShas) {
            const existing = state.provenance[sha];
            state.provenance[sha] = {
              conversationId: removed.matchedConversationId ?? existing?.conversationId ?? null,
              task: existing?.task ?? null,
              wave: existing?.wave ?? null,
              kind: 'review-followup',
              roundId: round.roundId,
              baseSha: normalizeSha(round.preReviewSha) ?? null,
              recordedAt: now,
            };
          }

          await writeJsonCachedAsync(paths.statePath, state);
          if (removed.changed) {
            await writeOpenRoundsAsync(openRounds);
          }
        });
      } else if (action === 'reclassify') {
        if (reclassifyKind !== 'one-off' && reclassifyKind !== 'plan') {
          throw createInvalidArgumentError(`Invalid reclassifyKind: ${String(reclassifyKind)}`);
        }

        const prevShas = normalizeShaList(round.reportedShas);
        const finalShas = normalizeShaList(keepShas);
        const keepSet = new Set(finalShas);
        const removedShas = prevShas.filter((sha) => !keepSet.has(sha));

        round.reportedShas = finalShas;
        round.postReviewSha =
          normalizeSha(postReviewSha) ??
          finalShas.at(-1) ??
          normalizeSha(round.preReviewSha) ??
          null;

        for (const sha of removedShas) {
          if (reclassifyKind === 'one-off') {
            delete state.provenance[sha];
          } else if (reclassifyKind === 'plan') {
            const existing = state.provenance[sha];
            state.provenance[sha] = {
              conversationId: existing?.conversationId ?? null,
              task: existing?.task ?? null,
              wave: existing?.wave ?? null,
              kind: 'plan',
              roundId: null,
              baseSha: existing?.baseSha ?? state.recordedBaseSha ?? null,
              recordedAt: existing?.recordedAt ?? now,
            };
          }
        }

        await writeJsonCachedAsync(paths.statePath, state);
      } else {
        throw new Error(`Unsupported round action: ${String(action)}`);
      }

      return { round, rounds: state.rounds };
    });
  }

  async function registerOpenRound(
    repoRoot,
    branch,
    conversationId,
    roundId,
    { preReviewSha, unbornHead } = {},
  ) {
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      return null;
    }
    return withLockedBranchState(repoRoot, branch, async ({ paths, state }) => {
      const round = state.rounds.find((r) => r.roundId === roundId);
      if (!round || (round.status !== 'open' && round.status !== 'awaiting_reply')) {
        return null;
      }
      const resultPath = path.join(paths.reviewsDir, `round-${round.index}-result.json`);
      const resolvedPreReviewSha =
        preReviewSha !== undefined ? normalizeSha(preReviewSha) : normalizeSha(round.preReviewSha);
      await withLockedOpenRounds(async (openRounds) => {
        openRounds[conversationId] = {
          roundId: round.roundId,
          index: round.index,
          repoRoot,
          branch,
          repoHash: paths.repoHash,
          branchSlug: paths.branchSlug,
          preReviewSha: resolvedPreReviewSha,
          ...(typeof unbornHead === 'boolean' ? { unbornHead } : {}),
          resultPath,
          createdAt: round.createdAt,
        };
        await writeOpenRoundsAsync(openRounds);
      });
      round.dispatchConversationId = conversationId;
      await writeJsonCachedAsync(paths.statePath, state);
      return round;
    });
  }

  function getOpenRoundForConversation(conversationId) {
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      return null;
    }
    const openRounds = readOpenRounds();
    return openRounds[conversationId] ?? null;
  }

  return {
    loadBranchState,
    hasPendingRoundResults,
    getStateSignature,
    saveBaseRefOverride,
    mergeSwarmProvenance,
    ingestPendingRoundResults,
    addComment,
    updateComment,
    deleteComment,
    triageComment,
    bulkTriageComments,
    importFindings,
    replyToComment,
    resolveCommentByAgent,
    setFileViewed,
    createReviewRound,
    registerOpenRound,
    markRoundFailed,
    closeOrReclassifyRound,
    getOpenRoundForConversation,
    renderRoundMarkdown,
  };
}
