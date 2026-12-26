import fs from 'node:fs';
import { isValidConversationId, resolveBrainFile } from './env.mjs';

const SWARM_REL_DIR = '.system_generated/swarm';
const MAX_FILE_CACHE = 128;
const MAX_DERIVED_CACHE = 32;
const MAX_ARTIFACT_LIST_CACHE = 32;
const PLAN_ARTIFACT_ALLOWLIST = new Set([
  'implementation_plan.md',
  'design_spec.md',
  'walkthrough.md',
]);

const LANDED_SECTION_RE = /\blanded:\s*(.+)$/i;
const BASE_SHA_RE = /\bbase=([0-9a-fA-F]{7,40})\b/;
const WAVE_ID_RE = /\bwave=([a-zA-Z0-9._-]+)/;
const LANDED_PAIR_RE =
  /(?:^|[\s,;])([a-z0-9][a-z0-9_-]{0,23})=([0-9a-fA-F]{7,40})(?=$|[\s,;.)\]])/g;

const LEGACY_COMMITS_RE = /\bcommits?\s+([0-9a-fA-F]{7,40}(?:\s*,\s*[0-9a-fA-F]{7,40})*)\b/g;
const MENTION_RE = /@([a-z0-9][a-z0-9_-]{0,23})\b/g;
const LEADING_BRIEF_MENTION_RE = /^\s*@([a-z0-9][a-z0-9_-]{0,23})\b/;

function buildTaskToWaveMap(planJson) {
  const map = new Map();
  if (!planJson || !Array.isArray(planJson.threads)) {
    return map;
  }
  for (const thread of planJson.threads) {
    if (!thread || typeof thread.id !== 'string' || !Array.isArray(thread.tasks)) {
      continue;
    }
    for (const task of thread.tasks) {
      if (typeof task === 'string' && task.length > 0) {
        map.set(task, thread.id);
      }
    }
  }
  return map;
}

function resolveLegacyTask(entry, text) {
  const agent = typeof entry.agent === 'string' ? entry.agent.trim() : '';
  if (agent && agent !== 'coordinator') {
    return agent;
  }
  MENTION_RE.lastIndex = 0;
  let match = MENTION_RE.exec(text);
  while (match !== null) {
    if (match[1] !== 'coordinator') {
      return match[1];
    }
    match = MENTION_RE.exec(text);
  }
  return agent || 'unknown';
}

function makeInactiveState() {
  return {
    active: false,
    signature: 'none',
    snapshot: null,
    summary: null,
    provenance: { baseSha: null, landed: [] },
    deltaEntries: [],
    latestSeq: 0,
  };
}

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

function statKeyOf(stat) {
  return `${stat.mtimeNs}:${stat.size}:${stat.ino}`;
}

function safeResolveSwarmFile(appDataDir, conversationId, filename) {
  if (!appDataDir || !isValidConversationId(conversationId)) {
    return null;
  }
  try {
    return resolveBrainFile(appDataDir, conversationId, `${SWARM_REL_DIR}/${filename}`);
  } catch {
    return null;
  }
}

function statFileIfPresent(filePath) {
  if (!filePath) return null;
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function statDirIfPresent(dirPath) {
  if (!dirPath) return null;
  try {
    const stat = fs.statSync(dirPath, { bigint: true });
    return stat.isDirectory() ? stat : null;
  } catch {
    return null;
  }
}

function readFileRangeSync(filePath, offset, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    fs.closeSync(fd);
  }
}

function parseBoardBuffer(buf) {
  const entries = [];
  let nonEmptyLines = 0;
  const lastNewlineIdx = buf.lastIndexOf(0x0a);
  const completeEnd = lastNewlineIdx >= 0 ? lastNewlineIdx + 1 : 0;

  if (completeEnd > 0) {
    const completeText = buf.subarray(0, completeEnd).toString('utf8');
    const lines = completeText.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      nonEmptyLines += 1;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          entries.push(parsed);
        }
      } catch {
        // Silently skip malformed NDJSON line.
      }
    }
  }

  let bytesConsumed = completeEnd;
  if (completeEnd < buf.length) {
    const trailingText = buf.subarray(completeEnd).toString('utf8').trim();
    if (!trailingText) {
      bytesConsumed = buf.length;
    } else {
      nonEmptyLines += 1;
      try {
        const parsed = JSON.parse(trailingText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          entries.push(parsed);
          bytesConsumed = buf.length;
        }
      } catch {
        // Leave bytesConsumed at completeEnd so the next append re-reads the torn trailing line.
      }
    }
  }

  return { entries, nonEmptyLines, bytesConsumed };
}

/**
 * Parses Swarm board entries for landed commit provenance.
 * Prefers the canonical `SWARM-BOARD.md` gate-post format and falls back to
 * legacy `commit(s) <sha>, ...` lines when no canonical `landed:` section matches.
 *
 * @param {Array<{ seq: number, agent: string, text: string, time: string, kind?: string }>} entries
 * @param {{ threads?: Array<{ id: string, tasks?: string[] }> } | null} [planJson]
 * @returns {{ baseSha: string | null, landed: Array<{ sha: string, task: string, wave: string | null, seq: number, time: string }> }}
 */
export function parseBoardLandedLines(entries, planJson = null) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { baseSha: null, landed: [] };
  }

  const taskToWave = buildTaskToWaveMap(planJson);
  let baseSha = null;
  const landed = [];
  const seen = new Set();

  for (const entry of entries) {
    if (!entry || typeof entry.text !== 'string' || entry.kind === 'brief') {
      continue;
    }
    const seq = typeof entry.seq === 'number' ? entry.seq : 0;
    const time = typeof entry.time === 'string' ? entry.time : '';
    const lines = entry.text.split(/\r?\n/);

    for (const line of lines) {
      const landedMatch = LANDED_SECTION_RE.exec(line);
      if (landedMatch) {
        const prefix = line.slice(0, landedMatch.index);
        const landedBody = landedMatch[1];

        const pairs = [];
        LANDED_PAIR_RE.lastIndex = 0;
        let pairMatch = LANDED_PAIR_RE.exec(landedBody);
        while (pairMatch !== null) {
          pairs.push({ task: pairMatch[1], sha: pairMatch[2].toLowerCase() });
          pairMatch = LANDED_PAIR_RE.exec(landedBody);
        }

        if (pairs.length > 0) {
          const baseMatch = BASE_SHA_RE.exec(prefix);
          if (baseMatch && !baseSha) {
            baseSha = baseMatch[1].toLowerCase();
          }
          const waveMatch = WAVE_ID_RE.exec(prefix);
          const explicitWave = waveMatch ? waveMatch[1] : null;

          for (const { task, sha } of pairs) {
            const dedupeKey = `${sha}:${task}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            landed.push({
              sha,
              task,
              wave: explicitWave ?? taskToWave.get(task) ?? null,
              seq,
              time,
            });
          }
          continue;
        }
      }

      LEGACY_COMMITS_RE.lastIndex = 0;
      let legacyMatch = LEGACY_COMMITS_RE.exec(line);
      while (legacyMatch !== null) {
        const task = resolveLegacyTask(entry, line);
        const wave = taskToWave.get(task) ?? null;
        const shas = legacyMatch[1].split(/\s*,\s*/);
        for (const rawSha of shas) {
          const sha = rawSha.trim().toLowerCase();
          if (!sha) continue;
          const dedupeKey = `${sha}:${task}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          landed.push({ sha, task, wave, seq, time });
        }
        legacyMatch = LEGACY_COMMITS_RE.exec(line);
      }
    }
  }

  return { baseSha, landed };
}

/**
 * Extracts worker briefs (`kind === 'brief'`) keyed by leading `@<roster-name>` mention.
 * Latest brief per worker (by `seq`) wins.
 *
 * @param {Array<{ seq: number, agent: string, text: string, time: string, kind?: string }>} entries
 * @returns {Record<string, { seq: number, time: string, text: string }>}
 */
export function extractWorkerBriefs(entries) {
  const briefs = {};
  if (!Array.isArray(entries)) {
    return briefs;
  }

  for (const entry of entries) {
    if (!entry || entry.kind !== 'brief' || typeof entry.text !== 'string') {
      continue;
    }
    const match = LEADING_BRIEF_MENTION_RE.exec(entry.text);
    if (!match) continue;

    const workerName = match[1];
    const seq = typeof entry.seq === 'number' ? entry.seq : 0;
    const time = typeof entry.time === 'string' ? entry.time : '';
    const existing = briefs[workerName];
    if (!existing || seq >= existing.seq) {
      briefs[workerName] = { seq, time, text: entry.text };
    }
  }

  return briefs;
}

function normalizeSwarmDerived(planJson, membersJson, entries) {
  const title = membersJson?.title || planJson?.goal?.title || null;
  const goal =
    planJson?.goal && typeof planJson.goal === 'object'
      ? { title: planJson.goal.title, line: planJson.goal.line }
      : null;
  const tasks =
    planJson?.tasks && typeof planJson.tasks === 'object' && !Array.isArray(planJson.tasks)
      ? planJson.tasks
      : {};
  const threads = Array.isArray(planJson?.threads) ? planJson.threads : [];

  const rawMembers =
    membersJson?.members &&
    typeof membersJson.members === 'object' &&
    !Array.isArray(membersJson.members)
      ? membersJson.members
      : {};

  const members = {};
  let totalWorkerCount = 0;
  let activeWorkerCount = 0;
  const activeWorkerNames = new Set();

  for (const [name, m] of Object.entries(rawMembers)) {
    if (!m || typeof m !== 'object') continue;
    const normalized = {
      role: m.role,
      phase: m.phase || m.desired_state || 'UNKNOWN',
    };
    if (m.workspace_mode !== undefined) normalized.workspace_mode = m.workspace_mode;
    if (m.workspace !== undefined) normalized.workspace = m.workspace;
    if (m.killed !== undefined) normalized.killed = m.killed;
    members[name] = normalized;

    if (m.role === 'worker') {
      totalWorkerCount += 1;
      const isActive = !m.killed && m.phase !== 'KILLED' && m.desired_state !== 'KILLED';
      if (isActive) {
        activeWorkerCount += 1;
        activeWorkerNames.add(name);
      }
    }
  }

  let activeWave = null;
  if (threads.length > 0) {
    for (let i = threads.length - 1; i >= 0; i -= 1) {
      const thread = threads[i];
      if (
        Array.isArray(thread?.tasks) &&
        thread.tasks.some((taskName) => activeWorkerNames.has(taskName))
      ) {
        activeWave = thread.id ?? null;
        break;
      }
    }
    if (activeWave === null) {
      activeWave = threads[threads.length - 1]?.id ?? null;
    }
  }

  const briefs = extractWorkerBriefs(entries);
  const provenance = parseBoardLandedLines(entries, planJson);

  let latestSeq = 0;
  for (const entry of entries) {
    if (typeof entry.seq === 'number' && entry.seq > latestSeq) {
      latestSeq = entry.seq;
    }
  }

  const snapshot = {
    active: true,
    title,
    goal,
    tasks,
    threads,
    members,
    briefs,
  };

  const summary = {
    active: true,
    title,
    activeWave,
    activeWorkerCount,
    totalWorkerCount,
  };

  return { snapshot, summary, provenance, latestSeq };
}

/**
 * Creates a strictly read-only Swarm watcher with stat-keyed caching and
 * last-good-parse resilience for concurrent writers.
 *
 * @param {{ appDataDir: string | null }} options
 */
export function createSwarmWatcher({ appDataDir }) {
  const fileCache = new Map();
  const derivedCache = new Map();
  const artifactListCache = new Map();

  function cacheKey(conversationId, filename) {
    return `${conversationId}\0${filename}`;
  }

  function readCachedJson(conversationId, filename) {
    const filePath = safeResolveSwarmFile(appDataDir, conversationId, filename);
    const stat = statFileIfPresent(filePath);
    const key = cacheKey(conversationId, filename);

    if (!stat) {
      fileCache.delete(key);
      return { exists: false, statKey: 'missing', data: null };
    }

    const currentStatKey = statKeyOf(stat);
    const cached = fileCache.get(key);
    if (cached && cached.statKey === currentStatKey) {
      lruSet(fileCache, key, cached, MAX_FILE_CACHE);
      return { exists: true, statKey: currentStatKey, data: cached.data };
    }

    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      lruSet(fileCache, key, { statKey: currentStatKey, data: parsed }, MAX_FILE_CACHE);
      return { exists: true, statKey: currentStatKey, data: parsed };
    } catch {
      if (cached) {
        // Retain last-good parsed JSON and previous statKey so a repaired file re-reads.
        return { exists: true, statKey: cached.statKey, data: cached.data };
      }
      return { exists: true, statKey: 'unparsed', data: null };
    }
  }

  function readCachedBoard(conversationId) {
    const filePath = safeResolveSwarmFile(appDataDir, conversationId, 'board.jsonl');
    const stat = statFileIfPresent(filePath);
    const key = cacheKey(conversationId, 'board.jsonl');

    if (!stat) {
      fileCache.delete(key);
      return { exists: false, statKey: 'missing', data: [], latestSeq: 0 };
    }

    const currentStatKey = statKeyOf(stat);
    const currentSize = Number(stat.size);
    const cached = fileCache.get(key);
    if (cached && cached.statKey === currentStatKey) {
      lruSet(fileCache, key, cached, MAX_FILE_CACHE);
      return {
        exists: true,
        statKey: currentStatKey,
        data: cached.data,
        latestSeq: cached.latestSeq,
      };
    }

    // Incremental tail branch: same inode and file strictly grew.
    if (cached && stat.ino === cached.ino && currentSize > cached.size) {
      const bytesToRead = currentSize - cached.offset;
      let buf;
      try {
        buf = readFileRangeSync(filePath, cached.offset, bytesToRead);
      } catch {
        return {
          exists: true,
          statKey: cached.statKey,
          data: cached.data,
          latestSeq: cached.latestSeq,
        };
      }

      const { entries: newEntries, bytesConsumed } = parseBoardBuffer(buf);
      const nextEntries = newEntries.length > 0 ? [...cached.data, ...newEntries] : cached.data;
      let latestSeq = cached.latestSeq;
      for (const entry of newEntries) {
        if (typeof entry.seq === 'number' && entry.seq > latestSeq) {
          latestSeq = entry.seq;
        }
      }

      const nextCached = {
        statKey: currentStatKey,
        ino: stat.ino,
        size: currentSize,
        offset: cached.offset + bytesConsumed,
        data: nextEntries,
        latestSeq,
      };
      lruSet(fileCache, key, nextCached, MAX_FILE_CACHE);
      return { exists: true, statKey: currentStatKey, data: nextEntries, latestSeq };
    }

    // Full re-read branch: cold miss, inode replacement, truncation, or same-size rewrite.
    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      if (cached) {
        return {
          exists: true,
          statKey: cached.statKey,
          data: cached.data,
          latestSeq: cached.latestSeq,
        };
      }
      return { exists: true, statKey: 'unparsed', data: [], latestSeq: 0 };
    }

    const { entries, nonEmptyLines, bytesConsumed } = parseBoardBuffer(buf);

    if (nonEmptyLines > 0 && entries.length === 0 && cached && cached.data.length > 0) {
      return {
        exists: true,
        statKey: cached.statKey,
        data: cached.data,
        latestSeq: cached.latestSeq,
      };
    }

    let latestSeq = 0;
    for (const entry of entries) {
      if (typeof entry.seq === 'number' && entry.seq > latestSeq) {
        latestSeq = entry.seq;
      }
    }

    const nextCached = {
      statKey: currentStatKey,
      ino: stat.ino,
      size: currentSize,
      offset: bytesConsumed,
      data: entries,
      latestSeq,
    };
    lruSet(fileCache, key, nextCached, MAX_FILE_CACHE);
    return { exists: true, statKey: currentStatKey, data: entries, latestSeq };
  }

  function readSwarmState(conversationId, opts = {}) {
    if (!appDataDir || !isValidConversationId(conversationId)) {
      return makeInactiveState();
    }

    const swarmFile = readCachedJson(conversationId, 'swarm.json');
    if (!swarmFile.exists) {
      derivedCache.delete(conversationId);
      return makeInactiveState();
    }

    const planFile = readCachedJson(conversationId, 'plan.json');
    const membersFile = readCachedJson(conversationId, 'members.json');
    const boardFile = readCachedBoard(conversationId);

    const signature = [
      swarmFile.statKey,
      planFile.statKey,
      membersFile.statKey,
      boardFile.statKey,
    ].join('|');

    let derivedEntry = derivedCache.get(conversationId);
    if (!derivedEntry || derivedEntry.signature !== signature) {
      derivedEntry = {
        signature,
        value: normalizeSwarmDerived(planFile.data, membersFile.data, boardFile.data),
      };
    }
    lruSet(derivedCache, conversationId, derivedEntry, MAX_DERIVED_CACHE);

    const { snapshot, summary, provenance, latestSeq } = derivedEntry.value;
    const includeEntries = opts?.includeEntries !== false;
    const sinceSeq = opts?.sinceSeq;
    const hasSinceSeq = typeof sinceSeq === 'number' && Number.isFinite(sinceSeq);
    const deltaEntries = !includeEntries
      ? []
      : hasSinceSeq
        ? boardFile.data.filter((entry) => typeof entry.seq === 'number' && entry.seq > sinceSeq)
        : boardFile.data.slice();

    return {
      active: true,
      signature,
      snapshot,
      summary,
      provenance,
      deltaEntries,
      latestSeq,
    };
  }

  function checkArtifactExists(conversationId, filename) {
    if (!appDataDir || !isValidConversationId(conversationId)) {
      return false;
    }
    try {
      const target = resolveBrainFile(appDataDir, conversationId, filename);
      return fs.statSync(target).isFile();
    } catch {
      return false;
    }
  }

  function listPlanArtifacts(conversationId) {
    if (!appDataDir || !isValidConversationId(conversationId)) {
      return { implementationPlan: false, designSpec: false, walkthrough: false };
    }
    let convDir;
    try {
      convDir = resolveBrainFile(appDataDir, conversationId, '.');
    } catch {
      artifactListCache.delete(conversationId);
      return { implementationPlan: false, designSpec: false, walkthrough: false };
    }

    const dirStat = statDirIfPresent(convDir);
    if (!dirStat) {
      artifactListCache.delete(conversationId);
      return { implementationPlan: false, designSpec: false, walkthrough: false };
    }

    const dirStatKey = `${dirStat.mtimeNs}:${dirStat.ino}`;
    const cached = artifactListCache.get(conversationId);
    if (cached && cached.statKey === dirStatKey) {
      lruSet(artifactListCache, conversationId, cached, MAX_ARTIFACT_LIST_CACHE);
      return { ...cached.value };
    }

    const value = {
      implementationPlan: checkArtifactExists(conversationId, 'implementation_plan.md'),
      designSpec: checkArtifactExists(conversationId, 'design_spec.md'),
      walkthrough: checkArtifactExists(conversationId, 'walkthrough.md'),
    };
    lruSet(
      artifactListCache,
      conversationId,
      { statKey: dirStatKey, value },
      MAX_ARTIFACT_LIST_CACHE,
    );
    return { ...value };
  }

  function readPlanArtifact(conversationId, name) {
    if (
      !appDataDir ||
      !isValidConversationId(conversationId) ||
      typeof name !== 'string' ||
      !PLAN_ARTIFACT_ALLOWLIST.has(name)
    ) {
      return null;
    }

    try {
      const target = resolveBrainFile(appDataDir, conversationId, name);
      const stat = fs.statSync(target);
      if (!stat.isFile()) {
        return null;
      }
      const content = fs.readFileSync(target, 'utf8');
      return {
        name,
        content,
        mtimeMs: stat.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  return {
    readSwarmState,
    listPlanArtifacts,
    readPlanArtifact,
  };
}
