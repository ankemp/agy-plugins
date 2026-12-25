import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRepoKey } from './env.mjs';

const RESULT_FILE_RE = /^round-(\d+)-result\.json$/;
const OPEN_MODES = new Set(['quick-fix', 'plan']);
const MAX_STATE_CACHE = 64;
const OPEN_ROUND_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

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
    const createdMs = typeof entry.createdAt === 'string' ? Date.parse(entry.createdAt) : Number.NaN;
    if (Number.isFinite(createdMs) && createdMs < cutoff) {
      continue;
    }
    pruned[convId] = entry;
  }
  return pruned;
}

function atomicWriteFile(dest, content) {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${path.basename(dest)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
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

function atomicWriteJson(dest, value) {
  atomicWriteFile(dest, `${JSON.stringify(value, null, 2)}\n`);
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

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildCodeFence(text) {
  const matches = text.match(/`+/g);
  let maxLen = 2;
  if (matches) {
    for (const run of matches) {
      if (run.length > maxLen) maxLen = run.length;
    }
  }
  return '`'.repeat(maxLen + 1);
}

function createNotFoundError(message) {
  const err = new Error(message);
  err.code = 'ENOENT';
  return err;
}

function createInvalidArgumentError(message) {
  const err = new Error(message);
  err.code = 'EINVAL';
  return err;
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
    baseRefOverride: typeof raw.baseRefOverride === 'string' && raw.baseRefOverride.length > 0 ? raw.baseRefOverride : null,
    recordedBaseSha: typeof raw.recordedBaseSha === 'string' && raw.recordedBaseSha.length > 0 ? raw.recordedBaseSha : null,
    provenance: raw.provenance && typeof raw.provenance === 'object' && !Array.isArray(raw.provenance) ? { ...raw.provenance } : {},
    rounds: Array.isArray(raw.rounds) ? [...raw.rounds] : [],
    comments: Array.isArray(raw.comments) ? [...raw.comments] : [],
    viewed: raw.viewed && typeof raw.viewed === 'object' && !Array.isArray(raw.viewed) ? { ...raw.viewed } : {},
  };
}

/**
 * Renders a deterministic Markdown summary of a review round for agent handoff or clipboard copy.
 * Groups general, file-level, and line/range comments with fence-safe quote blocks.
 *
 * @param {{
 *   round: { roundId: string, index: number, createdAt: string, mode: string, preReviewSha: string | null },
 *   repoRoot: string,
 *   branch: string,
 *   comments: Array<{ id?: string, filePath?: string, side?: string, lineNumber?: number, endLineNumber?: number, quote?: string, body?: string }>,
 *   generalNote?: string,
 * }} params
 * @returns {string}
 */
export function renderRoundMarkdown({ round, repoRoot, branch, comments = [], generalNote = '' }) {
  const lines = [
    `# Review Round ${round.index} (\`${round.roundId}\`)`,
    '',
    `- **Repository:** ${repoRoot}`,
    `- **Branch:** ${branch}`,
    `- **Mode:** ${round.mode}`,
    `- **Pre-review SHA:** ${round.preReviewSha ?? 'none'}`,
    `- **Comments:** ${comments.length}`,
  ];

  const trimmedNote = typeof generalNote === 'string' ? generalNote.trim() : '';
  if (trimmedNote) {
    lines.push('', '## General Note', '', trimmedNote);
  }

  const generalComments = [];
  const fileComments = [];
  const lineComments = [];

  for (const comment of comments) {
    const filePath = typeof comment?.filePath === 'string' ? comment.filePath : '';
    const lineNumber = Number.isInteger(comment?.lineNumber) ? comment.lineNumber : 0;
    if (!filePath) {
      generalComments.push(comment);
    } else if (lineNumber <= 0) {
      fileComments.push(comment);
    } else {
      lineComments.push(comment);
    }
  }

  generalComments.sort((a, b) => compareStrings(String(a?.id ?? ''), String(b?.id ?? '')));
  fileComments.sort(
    (a, b) =>
      compareStrings(String(a?.filePath ?? ''), String(b?.filePath ?? '')) ||
      compareStrings(String(a?.id ?? ''), String(b?.id ?? '')),
  );
  lineComments.sort(
    (a, b) =>
      compareStrings(String(a?.filePath ?? ''), String(b?.filePath ?? '')) ||
      (a?.lineNumber ?? 0) - (b?.lineNumber ?? 0) ||
      (a?.endLineNumber ?? a?.lineNumber ?? 0) - (b?.endLineNumber ?? b?.lineNumber ?? 0) ||
      compareStrings(String(a?.side ?? ''), String(b?.side ?? '')) ||
      compareStrings(String(a?.id ?? ''), String(b?.id ?? '')),
  );

  if (generalComments.length > 0) {
    lines.push('', '## General Comments', '');
    for (const comment of generalComments) {
      lines.push(`- ${String(comment?.body ?? '').trim()}`);
    }
  }

  if (fileComments.length > 0) {
    lines.push('', '## File-Level Comments');
    let currentFile = null;
    for (const comment of fileComments) {
      if (comment.filePath !== currentFile) {
        currentFile = comment.filePath;
        lines.push('', `### \`${currentFile}\``, '');
      }
      lines.push(`- ${String(comment?.body ?? '').trim()}`);
    }
  }

  if (lineComments.length > 0) {
    lines.push('', '## Line Comments');
    for (const comment of lineComments) {
      const side = comment.side === 'deletions' ? 'deletions' : 'additions';
      const endLine =
        typeof comment.endLineNumber === 'number' && comment.endLineNumber > comment.lineNumber
          ? comment.endLineNumber
          : null;
      const rangeLabel = endLine ? `${comment.lineNumber}-${endLine}` : `${comment.lineNumber}`;
      lines.push('', `### ${comment.filePath}:${rangeLabel} (${side})`, '');

      const quote = typeof comment.quote === 'string' ? comment.quote : '';
      if (quote.length > 0) {
        const fence = buildCodeFence(quote);
        lines.push(fence, quote, fence, '');
      }
      lines.push(String(comment?.body ?? '').trim());
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Creates an external JSON state store rooted strictly under `dataDir`.
 *
 * @param {string} dataDir
 */
export function createStateStore(dataDir) {
  const openRoundsPath = path.join(dataDir, 'open-rounds.json');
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

  function writeJsonCached(dest, value) {
    atomicWriteJson(dest, value);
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
    const value = !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ? {} : { ...parsed };
    openRoundsCache = { statKey, value };
    return structuredClone(value);
  }

  function writeOpenRounds(openRounds) {
    const pruned = pruneStaleOpenRounds(openRounds);
    writeJsonCached(openRoundsPath, pruned);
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

  function listPendingResultFiles(reviewsDir) {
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
    if (statKey) {
      lruSet(reviewsDirCache, reviewsDir, { statKey, value: list }, MAX_STATE_CACHE);
    }
    return structuredClone(list);
  }

  function markMatchingOpenRoundAwaitingReply(openRounds, { conversationId, repoHash, branchSlug, roundId }) {
    let changed = false;

    if (typeof conversationId === 'string' && conversationId.length > 0) {
      const entry = openRounds[conversationId];
      if (
        entry &&
        entry.repoHash === repoHash &&
        entry.branchSlug === branchSlug &&
        entry.roundId === roundId
      ) {
        if (entry.status !== 'awaiting_reply') {
          entry.status = 'awaiting_reply';
          changed = true;
        }
        return changed;
      }
    }

    for (const entry of Object.values(openRounds)) {
      if (
        entry &&
        entry.repoHash === repoHash &&
        entry.branchSlug === branchSlug &&
        entry.roundId === roundId
      ) {
        if (entry.status !== 'awaiting_reply') {
          entry.status = 'awaiting_reply';
          changed = true;
        }
      }
    }

    return changed;
  }

  function removeMatchingOpenRounds(openRounds, { conversationId, repoHash, branchSlug, roundId }) {
    let changed = false;
    let matchedConversationId = null;

    if (typeof conversationId === 'string' && conversationId.length > 0) {
      const entry = openRounds[conversationId];
      if (
        entry &&
        entry.repoHash === repoHash &&
        entry.branchSlug === branchSlug &&
        entry.roundId === roundId
      ) {
        delete openRounds[conversationId];
        changed = true;
        matchedConversationId = conversationId;
      }
    }

    for (const [key, entry] of Object.entries(openRounds)) {
      if (
        entry &&
        entry.repoHash === repoHash &&
        entry.branchSlug === branchSlug &&
        entry.roundId === roundId
      ) {
        delete openRounds[key];
        changed = true;
        if (!matchedConversationId) {
          matchedConversationId = key;
        }
      }
    }

    return { changed, matchedConversationId };
  }

  function ingestPendingRoundResultsInternal(repoRoot, branch) {
    const { paths, state } = readBranchStateRaw(repoRoot, branch);
    const pendingFiles = listPendingResultFiles(paths.reviewsDir);
    if (pendingFiles.length === 0) {
      return { paths, state, ingestedCount: 0 };
    }

    const openRounds = readOpenRounds();
    let stateChanged = false;
    let openRoundsChanged = false;
    const filesToRemove = [];

    for (const file of pendingFiles) {
      let result;
      try {
        result = JSON.parse(fs.readFileSync(file.fullPath, 'utf8'));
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
        filesToRemove.push(file.fullPath);
        continue;
      }

      const reportedShas = normalizeShaList(result.reportedShas);
      if (result.outcome === 'awaiting_reply' || reportedShas.length === 0) {
        if (round.status !== 'awaiting_reply') {
          round.status = 'awaiting_reply';
          stateChanged = true;
        }
        if (
          markMatchingOpenRoundAwaitingReply(openRounds, {
            conversationId: typeof result.conversationId === 'string' ? result.conversationId : null,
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

      const removed = removeMatchingOpenRounds(openRounds, {
        conversationId: typeof result.conversationId === 'string' ? result.conversationId : null,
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
      const baseSha = normalizeSha(result.preReviewSha) ?? normalizeSha(round.preReviewSha) ?? null;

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
      writeJsonCached(paths.statePath, state);
    }
    if (openRoundsChanged) {
      writeOpenRounds(openRounds);
    }
    for (const filePath of filesToRemove) {
      try {
        fs.unlinkSync(filePath);
        reviewsDirCache.delete(path.dirname(filePath));
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }
    }

    return { paths, state, ingestedCount: filesToRemove.length };
  }

  function ingestPendingRoundResults(repoRoot, branch) {
    const { ingestedCount } = ingestPendingRoundResultsInternal(repoRoot, branch);
    return { ingestedCount };
  }

  function withBranchState(repoRoot, branch, fn, { ingest = true } = {}) {
    const ctx = ingest
      ? ingestPendingRoundResultsInternal(repoRoot, branch)
      : readBranchStateRaw(repoRoot, branch);
    return fn(ctx);
  }

  function loadBranchState(repoRoot, branch) {
    return withBranchState(repoRoot, branch, ({ state }) => state);
  }

  function getStateSignature(repoRoot, branch) {
    const paths = getBranchPaths(repoRoot, branch);
    const pendingFiles = listPendingResultFiles(paths.reviewsDir);
    const pendingSig =
      pendingFiles.length > 0
        ? pendingFiles.map((f) => `${f.name}:${statSignature(f.fullPath)}`).join(',')
        : 'none';
    return `state:${statSignature(paths.statePath)}|open:${statSignature(openRoundsPath)}|results:${pendingSig}`;
  }

  function saveBaseRefOverride(repoRoot, branch, baseRef) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
      const normalized =
        typeof baseRef === 'string' && baseRef.trim().length > 0 ? baseRef.trim() : null;
      state.baseRefOverride = normalized;
      writeJsonCached(paths.statePath, state);
      return state;
    });
  }

  function mergeSwarmProvenance(repoRoot, branch, conversationId, parsed) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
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
      const convId = typeof conversationId === 'string' && conversationId.length > 0 ? conversationId : null;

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
        writeJsonCached(paths.statePath, state);
      }
      return state;
    });
  }

  function addComment(repoRoot, branch, input) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
      const comment = {
        id: typeof input?.id === 'string' && input.id.length > 0 ? input.id : `c-${crypto.randomUUID()}`,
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
        resolved: Boolean(input?.resolved),
        roundId: typeof input?.roundId === 'string' && input.roundId.length > 0 ? input.roundId : null,
      };
      state.comments.push(comment);
      writeJsonCached(paths.statePath, state);
      return comment;
    });
  }

  function updateComment(repoRoot, branch, id, patch) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
      const comment = state.comments.find((c) => c.id === id);
      if (!comment) {
        throw createNotFoundError(`Comment not found: ${id}`);
      }
      if (typeof patch?.body === 'string') {
        comment.body = patch.body;
      }
      if (typeof patch?.resolved === 'boolean') {
        comment.resolved = patch.resolved;
      }
      writeJsonCached(paths.statePath, state);
      return comment;
    });
  }

  function deleteComment(repoRoot, branch, id) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
      const idx = state.comments.findIndex((c) => c.id === id);
      if (idx === -1) {
        return false;
      }
      state.comments.splice(idx, 1);
      writeJsonCached(paths.statePath, state);
      return true;
    });
  }

  function setFileViewed(repoRoot, branch, filePath, { shaOrHash, viewed }) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
      if (viewed) {
        state.viewed[filePath] = {
          shaOrHash: String(shaOrHash ?? ''),
          viewedAt: new Date().toISOString(),
        };
      } else {
        delete state.viewed[filePath];
      }
      writeJsonCached(paths.statePath, state);
      return state;
    });
  }

  function createReviewRound(
    repoRoot,
    branch,
    { conversationId = null, mode, preReviewSha = null, unbornHead, commentIds, generalNote = '', registerOpen },
  ) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
      const maxIndex = state.rounds.reduce((max, r) => (r.index > max ? r.index : max), 0);
      const index = maxIndex + 1;
      const roundId = `round-${index}`;
      const createdAt = new Date().toISOString();

      let selectedComments;
      if (Array.isArray(commentIds)) {
        const idSet = new Set(commentIds);
        selectedComments = state.comments.filter((c) => idSet.has(c.id));
      } else {
        selectedComments = state.comments.filter((c) => !c.resolved && c.roundId === null);
      }

      for (const comment of selectedComments) {
        comment.roundId = roundId;
      }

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
        exportMdPath,
        exportJsonPath,
      };

      const markdown = renderRoundMarkdown({
        round,
        repoRoot,
        branch,
        comments: selectedComments,
        generalNote,
      });

      atomicWriteJson(exportJsonPath, {
        round,
        conversationId,
        repoRoot,
        branch,
        generalNote: typeof generalNote === 'string' ? generalNote : '',
        comments: selectedComments,
      });
      atomicWriteFile(exportMdPath, markdown);

      state.rounds.push(round);
      writeJsonCached(paths.statePath, state);

      const shouldRegisterOpen =
        registerOpen !== undefined ? Boolean(registerOpen) : OPEN_MODES.has(mode);
      if (shouldRegisterOpen && typeof conversationId === 'string' && conversationId.length > 0) {
        const openRounds = readOpenRounds();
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
        writeOpenRounds(openRounds);
      }

      return { round, markdown };
    });
  }

  function markRoundFailed(repoRoot, branch, conversationId, roundId) {
    return withBranchState(
      repoRoot,
      branch,
      ({ paths, state }) => {
        const round = state.rounds.find((r) => r.roundId === roundId);
        if (round) {
          round.status = 'failed';
          const resultPath = path.join(paths.reviewsDir, `round-${round.index}-result.json`);
          try {
            fs.unlinkSync(resultPath);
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
        writeJsonCached(paths.statePath, state);

        const openRounds = readOpenRounds();
        const removed = removeMatchingOpenRounds(openRounds, {
          conversationId: typeof conversationId === 'string' ? conversationId : null,
          repoHash: paths.repoHash,
          branchSlug: paths.branchSlug,
          roundId,
        });
        if (removed.changed) {
          writeOpenRounds(openRounds);
        }

        return state;
      },
      { ingest: false },
    );
  }

  function closeOrReclassifyRound(
    repoRoot,
    branch,
    roundId,
    { action, keepShas, reclassifyKind, postReviewSha },
  ) {
    return withBranchState(repoRoot, branch, ({ paths, state }) => {
      const round = state.rounds.find((r) => r.roundId === roundId);
      if (!round) {
        throw createNotFoundError(`Round not found: ${roundId}`);
      }

      const now = new Date().toISOString();
      let openRoundsToWrite = null;

      if (action === 'close') {
        const openRounds = readOpenRounds();
        const removed = removeMatchingOpenRounds(openRounds, {
          conversationId: null,
          repoHash: paths.repoHash,
          branchSlug: paths.branchSlug,
          roundId,
        });
        if (removed.changed) {
          openRoundsToWrite = openRounds;
        }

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
      } else {
        throw new Error(`Unsupported round action: ${String(action)}`);
      }

      writeJsonCached(paths.statePath, state);
      if (openRoundsToWrite) {
        writeOpenRounds(openRoundsToWrite);
      }

      return { round, rounds: state.rounds };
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
    getStateSignature,
    saveBaseRefOverride,
    mergeSwarmProvenance,
    ingestPendingRoundResults,
    addComment,
    updateComment,
    deleteComment,
    setFileViewed,
    createReviewRound,
    markRoundFailed,
    closeOrReclassifyRound,
    getOpenRoundForConversation,
    renderRoundMarkdown,
  };
}
