import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertSafeContainedPathAsync, tryRealpath } from './paths.mjs';
import { mapPool } from './async-utils.mjs';

export { mapPool };

const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9._-]+$/;
const DEFAULT_FS_CONCURRENCY = 24;
const SQLITE_IN_CHUNK_SIZE = 500;

/**
 * Validate that a conversation ID is safe for path construction (no separators or traversal).
 * @param {unknown} id
 * @returns {boolean}
 */
export function isSafeConversationId(id) {
  return typeof id === 'string' && SAFE_CONVERSATION_ID_RE.test(id) && id !== '.' && id !== '..';
}

function assertSafeConversationId(id) {
  if (!isSafeConversationId(id)) {
    const err = new Error(`Invalid conversation ID: ${String(id)}`);
    err.code = 'INVALID_CONVERSATION_ID';
    throw err;
  }
}

function unescapePbtxtString(raw) {
  return raw.replace(/\\(.)/g, (_, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === 'r') return '\r';
    return ch;
  });
}

/**
 * Parse a conversation annotation `.pbtxt` file for archival status, timestamp, and title.
 * @param {string} text
 * @returns {{ archived: boolean, archivedAtMs: number | null, title: string | null }}
 */
export function parseAnnotationPbtxt(text) {
  if (typeof text !== 'string' || !text) {
    return { archived: false, archivedAtMs: null, title: null };
  }

  const titleMatch = text.match(/title:\s*"((?:\\.|[^"\\])*)"/);
  const title = titleMatch ? unescapePbtxtString(titleMatch[1]) : null;

  const stripped = text.replace(/"(?:\\.|[^"\\])*"/g, '""');
  const archived = /(?:^|\s)archived:\s*true(?:\s|$)/.test(stripped);
  const tsMatch = stripped.match(
    /archival_status_timestamp:\s*\{[^}]*seconds:\s*(\d+)(?:[^}]*nanos:\s*(\d+))?[^}]*\}/,
  );

  let archivedAtMs = null;
  if (archived && tsMatch) {
    const seconds = Number(tsMatch[1]);
    const nanos = Number(tsMatch[2] ?? 0);
    const ms = seconds * 1000 + Math.floor(nanos / 1e6);
    if (Number.isFinite(ms)) {
      archivedAtMs = ms;
    }
  }

  return { archived, archivedAtMs, title };
}

/**
 * Parse a SQLite microsecond UTC timestamp string into epoch milliseconds.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseSqliteTimestampMs(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const match = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/,
  );
  if (!match) {
    const fallback = Date.parse(trimmed);
    return !Number.isFinite(fallback) || fallback <= 0 ? null : fallback;
  }

  const [, datePart, timePart, fracPart, tzPart] = match;
  const msPart = fracPart ? `.${fracPart.slice(0, 3).padEnd(3, '0')}` : '';
  const tz = tzPart || 'Z';
  const parsed = Date.parse(`${datePart}T${timePart}${msPart}${tz}`);
  return !Number.isFinite(parsed) || parsed <= 0 ? null : parsed;
}

const IGNORED_ARTIFACT_ERROR_CODES = new Set([
  'PATH_OUTSIDE_ROOT',
  'EACCES',
  'EISDIR',
  'ELOOP',
  'ENOENT',
  'ENOTDIR',
]);

function isIgnoredArtifactError(err) {
  return Boolean(err && IGNORED_ARTIFACT_ERROR_CODES.has(err.code));
}

/**
 * Build candidate on-disk artifact paths for a conversation ID, ordered with data artifacts
 * first and the archival annotation file last.
 * @param {string} antigravityDir
 * @param {string} id
 * @returns {string[]}
 */
export function buildConversationArtifactPaths(antigravityDir, id) {
  assertSafeConversationId(id);
  return [
    path.join(antigravityDir, 'conversations', `${id}.db`),
    path.join(antigravityDir, 'conversations', `${id}.db-shm`),
    path.join(antigravityDir, 'conversations', `${id}.db-wal`),
    path.join(antigravityDir, 'presence', `${id}.lock`),
    path.join(antigravityDir, 'brain', id),
    path.join(antigravityDir, 'annotations', `${id}.pbtxt`),
  ];
}

/**
 * Call lstat on targetPath, returning null on ENOENT or ENOTDIR.
 * @param {string} targetPath
 * @returns {Promise<import('node:fs').Stats | null>}
 */
export async function safeLstat(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

async function sumDirectoryBytes(safeDir, concurrency = DEFAULT_FS_CONCURRENCY) {
  let total = 0;
  let dirsToVisit = [safeDir];

  while (dirsToVisit.length > 0) {
    const currentDirs = dirsToVisit;
    dirsToVisit = [];
    const filesToStat = [];

    await mapPool(currentDirs, concurrency, async (dir) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (isIgnoredArtifactError(err)) {
          return;
        }
        throw err;
      }

      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          continue;
        }
        const childPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          dirsToVisit.push(childPath);
        } else if (entry.isFile()) {
          filesToStat.push(childPath);
        }
      }
    });

    if (filesToStat.length > 0) {
      await mapPool(filesToStat, concurrency, async (filePath) => {
        try {
          const stat = await safeLstat(filePath);
          if (stat && !stat.isSymbolicLink() && stat.isFile()) {
            total += stat.size;
          }
        } catch (err) {
          if (!isIgnoredArtifactError(err)) {
            throw err;
          }
        }
      });
    }
  }

  return total;
}

/**
 * Measure on-disk byte size for a candidate artifact inside antigravityDir without following symlinks.
 * @param {string} candidatePath
 * @param {string} antigravityDir
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {Promise<number>}
 */
export async function measureArtifactBytes(candidatePath, antigravityDir, options) {
  let lexicalStat;
  try {
    lexicalStat = await safeLstat(candidatePath);
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return 0;
    }
    throw err;
  }

  if (!lexicalStat || lexicalStat.isSymbolicLink()) {
    return 0;
  }

  try {
    const safePath = await assertSafeContainedPathAsync(candidatePath, antigravityDir, options);
    if (lexicalStat.isFile()) {
      return lexicalStat.size;
    }
    if (lexicalStat.isDirectory()) {
      return await sumDirectoryBytes(safePath);
    }
    return 0;
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return 0;
    }
    throw err;
  }
}

/**
 * Compute total on-disk byte size across conversations, annotations, presence locks, and brain dirs.
 * @param {string} antigravityDir
 * @param {string[]} conversationIds
 * @param {{ rootRealpath?: string | null }} [options]
 * @returns {Promise<number>}
 */
export async function computeConversationDiskBytes(antigravityDir, conversationIds, options) {
  if (!Array.isArray(conversationIds) || conversationIds.length === 0) {
    return 0;
  }

  const uniqueIds = [];
  const seen = new Set();
  for (const id of conversationIds) {
    assertSafeConversationId(id);
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  let rootStat;
  try {
    rootStat = await fs.stat(antigravityDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return 0;
    }
    throw err;
  }
  if (!rootStat.isDirectory()) {
    return 0;
  }

  const antigravityRootRealpath =
    options && Object.hasOwn(options, 'rootRealpath') && options.rootRealpath !== undefined
      ? options.rootRealpath
      : await tryRealpath(antigravityDir);
  const containmentOpts = { rootRealpath: antigravityRootRealpath };

  let totalBytes = 0;
  for (const id of uniqueIds) {
    for (const candidate of buildConversationArtifactPaths(antigravityDir, id)) {
      totalBytes += await measureArtifactBytes(candidate, antigravityDir, containmentOpts);
    }
  }

  return totalBytes;
}

const SUMMARY_SELECT_COLUMNS = `
  conversation_id,
  project_id,
  parent_conversation_id,
  title,
  last_modified_time,
  last_user_input_time,
  status,
  not_fully_idle
`;

function queryInChunks(db, values, buildSql) {
  const rows = [];
  for (let i = 0; i < values.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = values.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const chunkRows = db.prepare(buildSql(placeholders, chunk.length)).all(...chunk);
    for (const row of chunkRows) {
      rows.push(row);
    }
  }
  return rows;
}

function resolveTargetProjectIds(filterProjectId, filterProjectIds) {
  const hasSingle = typeof filterProjectId === 'string' && filterProjectId.length > 0;
  const hasMultiple = filterProjectIds !== null && filterProjectIds !== undefined;

  if (!hasSingle && !hasMultiple) {
    return null;
  }

  if (hasMultiple) {
    const multipleSet =
      filterProjectIds instanceof Set ? filterProjectIds : new Set(filterProjectIds);
    if (hasSingle) {
      return multipleSet.has(filterProjectId) ? [filterProjectId] : [];
    }
    return [...multipleSet].filter((id) => typeof id === 'string' && id.length > 0);
  }

  return [filterProjectId];
}

function readConversationDbRows(antigravityDir, targetProjectIds = null) {
  const dbPath = path.join(antigravityDir, 'conversation_summaries.db');
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });

    if (targetProjectIds === null) {
      const summaryRows = db
        .prepare(`SELECT ${SUMMARY_SELECT_COLUMNS} FROM conversation_summaries`)
        .all();

      let parentRows = [];
      try {
        parentRows = db
          .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
          .all();
      } catch {
        parentRows = [];
      }

      return { summaryRows, parentRows };
    }

    const initialRows =
      targetProjectIds.length === 1
        ? db
            .prepare(
              `SELECT ${SUMMARY_SELECT_COLUMNS} FROM conversation_summaries WHERE project_id = ?`,
            )
            .all(targetProjectIds[0])
        : queryInChunks(
            db,
            targetProjectIds,
            (placeholders) =>
              `SELECT ${SUMMARY_SELECT_COLUMNS} FROM conversation_summaries WHERE project_id IN (${placeholders})`,
          );

    if (initialRows.length === 0) {
      return { summaryRows: [], parentRows: [] };
    }

    const summaryById = new Map();
    const visitedParents = new Set();
    let frontier = [];

    for (const row of initialRows) {
      const id = typeof row.conversation_id === 'string' ? row.conversation_id : '';
      if (!id) {
        continue;
      }
      if (!summaryById.has(id)) {
        summaryById.set(id, row);
        frontier.push(id);
      }
    }

    const parentRows = [];
    let hasParentsTable = true;

    while (frontier.length > 0) {
      const currentFrontier = [];
      for (const id of frontier) {
        if (!visitedParents.has(id)) {
          visitedParents.add(id);
          currentFrontier.push(id);
        }
      }
      if (currentFrontier.length === 0) {
        break;
      }

      const nextFrontierSet = new Set();
      const missingSummaryIds = new Set();

      const childSummaryRows = queryInChunks(db, currentFrontier, (placeholders, len) =>
        len === 1
          ? `SELECT ${SUMMARY_SELECT_COLUMNS} FROM conversation_summaries WHERE parent_conversation_id = ?`
          : `SELECT ${SUMMARY_SELECT_COLUMNS} FROM conversation_summaries WHERE parent_conversation_id != '' AND parent_conversation_id IN (${placeholders})`,
      );

      for (const row of childSummaryRows) {
        const childId = typeof row.conversation_id === 'string' ? row.conversation_id : '';
        if (!childId) {
          continue;
        }
        if (!summaryById.has(childId)) {
          summaryById.set(childId, row);
        }
        if (!visitedParents.has(childId)) {
          nextFrontierSet.add(childId);
        }
      }

      if (hasParentsTable) {
        try {
          const edgeRows = queryInChunks(db, currentFrontier, (placeholders, len) =>
            len === 1
              ? 'SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id = ?'
              : `SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id IN (${placeholders})`,
          );
          for (const edge of edgeRows) {
            parentRows.push(edge);
            const childId = typeof edge.conversation_id === 'string' ? edge.conversation_id : '';
            if (!childId) {
              continue;
            }
            if (!summaryById.has(childId)) {
              missingSummaryIds.add(childId);
            }
            if (!visitedParents.has(childId)) {
              nextFrontierSet.add(childId);
            }
          }
        } catch {
          hasParentsTable = false;
        }
      }

      if (missingSummaryIds.size > 0) {
        const fetchedMissing = queryInChunks(db, [...missingSummaryIds], (placeholders, len) =>
          len === 1
            ? `SELECT ${SUMMARY_SELECT_COLUMNS} FROM conversation_summaries WHERE conversation_id = ?`
            : `SELECT ${SUMMARY_SELECT_COLUMNS} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
        );
        for (const row of fetchedMissing) {
          const id = typeof row.conversation_id === 'string' ? row.conversation_id : '';
          if (id && !summaryById.has(id)) {
            summaryById.set(id, row);
          }
        }
      }

      frontier = [...nextFrontierSet];
    }

    return { summaryRows: [...summaryById.values()], parentRows };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors on read-only DB handle.
      }
    }
  }
}

function addChildEdge(childrenByParent, parentId, childId) {
  if (!parentId || !childId) {
    return;
  }
  let set = childrenByParent.get(parentId);
  if (!set) {
    set = new Set();
    childrenByParent.set(parentId, set);
  }
  set.add(childId);
}

function collectDescendantIds(rootId, childrenByParent) {
  const visited = new Set([rootId]);
  const queue = [rootId];
  const descendants = [];

  while (queue.length > 0) {
    const current = queue.shift();
    const children = childrenByParent.get(current);
    if (!children) {
      continue;
    }
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId);
        descendants.push(childId);
        queue.push(childId);
      }
    }
  }

  return descendants;
}

function isRowRunning(row) {
  return Boolean(
    row &&
      (row.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        row.not_fully_idle === 1 ||
        row.not_fully_idle === true),
  );
}

function maxTimestamp(current, candidate) {
  if (candidate === null || candidate === undefined) {
    return current;
  }
  if (current === null || current === undefined) {
    return candidate;
  }
  return Math.max(current, candidate);
}

/**
 * Create an empty project conversation summary object.
 * @returns {{
 *   totalCount: number,
 *   activeCount: number,
 *   archivedCount: number,
 *   archivedBytes: number,
 *   lastUpdatedMs: number | null,
 *   lastPromptedMs: number | null,
 *   archivedConversations: Array<Record<string, unknown>>,
 * }}
 */
export function createEmptyProjectConversationSummary() {
  return {
    totalCount: 0,
    activeCount: 0,
    archivedCount: 0,
    archivedBytes: 0,
    lastUpdatedMs: null,
    lastPromptedMs: null,
    archivedConversations: [],
  };
}

function getOrCreateProjectSummary(map, projectId) {
  let summary = map.get(projectId);
  if (!summary) {
    summary = createEmptyProjectConversationSummary();
    map.set(projectId, summary);
  }
  return summary;
}

async function indexSubdir(antigravityDir, subName, options) {
  const candidate = path.join(antigravityDir, subName);
  try {
    const stat = await safeLstat(candidate);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return { dirPath: null, files: new Set(), entries: new Set() };
    }
    const safeDir = await assertSafeContainedPathAsync(candidate, antigravityDir, options);
    const dirents = await fs.readdir(safeDir, { withFileTypes: true });
    const files = new Set();
    const entries = new Set();
    for (const d of dirents) {
      if (d.isSymbolicLink()) {
        continue;
      }
      entries.add(d.name);
      if (d.isFile()) {
        files.add(d.name);
      }
    }
    return { dirPath: safeDir, files, entries };
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return { dirPath: null, files: new Set(), entries: new Set() };
    }
    throw err;
  }
}

async function prepareArtifactIndex(antigravityDir) {
  const rootRealpath = await tryRealpath(antigravityDir);
  const containmentOpts = { rootRealpath };
  const [conversations, annotations, brain, presence] = await Promise.all([
    indexSubdir(antigravityDir, 'conversations', containmentOpts),
    indexSubdir(antigravityDir, 'annotations', containmentOpts),
    indexSubdir(antigravityDir, 'brain', containmentOpts),
    indexSubdir(antigravityDir, 'presence', containmentOpts),
  ]);
  return { conversations, annotations, brain, presence };
}

async function statFileBytesFast(dirPath, fileName) {
  if (!dirPath) {
    return 0;
  }
  try {
    const stat = await safeLstat(path.join(dirPath, fileName));
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      return 0;
    }
    return stat.size;
  } catch (err) {
    if (isIgnoredArtifactError(err)) {
      return 0;
    }
    throw err;
  }
}

async function measureIndexedConversationBytes(
  index,
  safeIds,
  includeBrainBytes,
  concurrency = DEFAULT_FS_CONCURRENCY,
) {
  const fileTasks = [];
  const brainPaths = [];

  for (const id of safeIds) {
    const dbName = `${id}.db`;
    if (index.conversations.files.has(dbName)) {
      fileTasks.push({ dirPath: index.conversations.dirPath, fileName: dbName });
    }
    const shmName = `${id}.db-shm`;
    if (index.conversations.files.has(shmName)) {
      fileTasks.push({ dirPath: index.conversations.dirPath, fileName: shmName });
    }
    const walName = `${id}.db-wal`;
    if (index.conversations.files.has(walName)) {
      fileTasks.push({ dirPath: index.conversations.dirPath, fileName: walName });
    }
    const lockName = `${id}.lock`;
    if (index.presence.files.has(lockName)) {
      fileTasks.push({ dirPath: index.presence.dirPath, fileName: lockName });
    }
    const annName = `${id}.pbtxt`;
    if (index.annotations.files.has(annName)) {
      fileTasks.push({ dirPath: index.annotations.dirPath, fileName: annName });
    }
    if (includeBrainBytes && index.brain.entries.has(id) && index.brain.dirPath) {
      brainPaths.push(path.join(index.brain.dirPath, id));
    }
  }

  let total = 0;

  if (fileTasks.length > 0) {
    await mapPool(fileTasks, concurrency, async ({ dirPath, fileName }) => {
      const bytes = await statFileBytesFast(dirPath, fileName);
      total += bytes;
    });
  }

  if (brainPaths.length > 0) {
    const brainOuterLimit = Math.min(4, brainPaths.length);
    const brainInnerLimit = Math.max(4, Math.floor(concurrency / brainOuterLimit));
    await mapPool(brainPaths, brainOuterLimit, async (brainPath) => {
      try {
        const stat = await safeLstat(brainPath);
        if (stat && !stat.isSymbolicLink()) {
          if (stat.isDirectory()) {
            const dirBytes = await sumDirectoryBytes(brainPath, brainInnerLimit);
            total += dirBytes;
          } else if (stat.isFile()) {
            total += stat.size;
          }
        }
      } catch (err) {
        if (!isIgnoredArtifactError(err)) {
          throw err;
        }
      }
    });
  }

  return total;
}

/**
 * Measure on-disk bytes for a selected list of conversations (and their safe descendants)
 * using a single prepared artifact index and bounded filesystem concurrency.
 * @param {string} antigravityDir
 * @param {Array<{ id: string, descendantIds?: string[], diskBytes?: number }>} conversations
 * @param {{ includeBrainBytes?: boolean }} [options]
 * @returns {Promise<number>}
 */
export async function measureConversationSetDiskBytes(antigravityDir, conversations, options = {}) {
  if (!antigravityDir || !Array.isArray(conversations) || conversations.length === 0) {
    return 0;
  }
  const { includeBrainBytes = true } = options || {};
  const artifactIndex = await prepareArtifactIndex(antigravityDir);
  const outerConcurrency = Math.min(4, conversations.length);
  const innerConcurrency = Math.max(4, Math.floor(DEFAULT_FS_CONCURRENCY / outerConcurrency));
  let totalBytes = 0;

  await mapPool(conversations, outerConcurrency, async (conv) => {
    const ids = [conv.id, ...(Array.isArray(conv.descendantIds) ? conv.descendantIds : [])];
    const safeIds = ids.filter((id) => isSafeConversationId(id));
    const diskBytes = await measureIndexedConversationBytes(
      artifactIndex,
      safeIds,
      includeBrainBytes,
      innerConcurrency,
    );
    conv.diskBytes = diskBytes;
    totalBytes += diskBytes;
  });

  return totalBytes;
}

/**
 * Load read-only conversation inventory grouped by projectId from Antigravity's SQLite DB and annotations.
 * @param {string} antigravityDir
 * @param {{ includeBrainBytes?: boolean, measureDiskBytes?: boolean, projectId?: string | null, projectIds?: Set<string> | null }} [options]
 * @returns {Promise<Map<string, {
 *   totalCount: number,
 *   activeCount: number,
 *   archivedCount: number,
 *   archivedBytes: number,
 *   lastUpdatedMs: number | null,
 *   lastPromptedMs: number | null,
 *   archivedConversations: Array<{
 *     id: string,
 *     title: string,
 *     archivedAtMs: number | null,
 *     lastModifiedMs: number | null,
 *     diskBytes: number,
 *     subagentCount: number,
 *     descendantIds: string[],
 *     isRunning: boolean
 *   }>
 * }>>}
 */
export async function loadProjectConversations(antigravityDir, options = {}) {
  const result = new Map();
  if (!antigravityDir) {
    return result;
  }

  const {
    includeBrainBytes = true,
    measureDiskBytes = true,
    projectId: filterProjectId = null,
    projectIds: filterProjectIds = null,
  } = options || {};

  const targetProjectIds = resolveTargetProjectIds(filterProjectId, filterProjectIds);
  if (targetProjectIds !== null && targetProjectIds.length === 0) {
    return result;
  }

  const dbData = readConversationDbRows(antigravityDir, targetProjectIds);
  if (!dbData) {
    return result;
  }

  const artifactIndex = await prepareArtifactIndex(antigravityDir);
  const { summaryRows, parentRows } = dbData;
  const byId = new Map();
  const childrenByParent = new Map();

  for (const row of summaryRows) {
    const id = typeof row.conversation_id === 'string' ? row.conversation_id : '';
    if (!id) {
      continue;
    }
    byId.set(id, row);
    if (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id) {
      addChildEdge(childrenByParent, row.parent_conversation_id, id);
    }
  }

  for (const parentRow of parentRows) {
    const childId = typeof parentRow.conversation_id === 'string' ? parentRow.conversation_id : '';
    const parentId = typeof parentRow.parent_id === 'string' ? parentRow.parent_id : '';
    addChildEdge(childrenByParent, parentId, childId);
  }

  const topLevelRows = [];
  for (const row of summaryRows) {
    const id = typeof row.conversation_id === 'string' ? row.conversation_id : '';
    const projectId = typeof row.project_id === 'string' ? row.project_id : '';
    const parentId =
      typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '';

    if (!id || !projectId || parentId || !isSafeConversationId(id)) {
      continue;
    }
    if (filterProjectId && projectId !== filterProjectId) {
      continue;
    }
    if (filterProjectIds && !filterProjectIds.has(projectId)) {
      continue;
    }

    const hasArtifact =
      artifactIndex.conversations.files.has(`${id}.db`) ||
      artifactIndex.brain.entries.has(id) ||
      artifactIndex.annotations.files.has(`${id}.pbtxt`);
    if (!hasArtifact) {
      continue;
    }

    topLevelRows.push({ row, id, projectId });
  }

  const annotationsById = new Map();
  const rowsWithAnn = topLevelRows.filter(({ id }) =>
    artifactIndex.annotations.files.has(`${id}.pbtxt`),
  );
  await mapPool(rowsWithAnn, 64, async ({ id }) => {
    if (!artifactIndex.annotations.dirPath) {
      return;
    }
    const annPath = path.join(artifactIndex.annotations.dirPath, `${id}.pbtxt`);
    try {
      const text = await fs.readFile(annPath, 'utf8');
      annotationsById.set(id, parseAnnotationPbtxt(text));
    } catch (err) {
      if (!isIgnoredArtifactError(err)) {
        throw err;
      }
    }
  });

  const archivedWork = [];
  for (const { row, id, projectId } of topLevelRows) {
    const annotation = annotationsById.get(id) || {
      archived: false,
      archivedAtMs: null,
      title: null,
    };
    const lastModifiedMs = parseSqliteTimestampMs(row.last_modified_time);
    const lastUserInputMs = parseSqliteTimestampMs(row.last_user_input_time);

    const summary = getOrCreateProjectSummary(result, projectId);
    summary.totalCount += 1;
    summary.lastUpdatedMs = maxTimestamp(summary.lastUpdatedMs, lastModifiedMs);
    summary.lastPromptedMs = maxTimestamp(summary.lastPromptedMs, lastUserInputMs);

    if (annotation.archived) {
      summary.archivedCount += 1;
      const descendantIds = collectDescendantIds(id, childrenByParent);
      const archivedAtMs = annotation.archivedAtMs ?? lastModifiedMs;
      const safeIds = [id, ...descendantIds.filter((descId) => isSafeConversationId(descId))];
      const isRunning =
        isRowRunning(row) || descendantIds.some((descId) => isRowRunning(byId.get(descId)));

      const entry = {
        id,
        title: annotation.title || (typeof row.title === 'string' && row.title) || id,
        archivedAtMs,
        lastModifiedMs,
        diskBytes: 0,
        subagentCount: descendantIds.length,
        descendantIds,
        isRunning,
      };
      summary.archivedConversations.push(entry);
      archivedWork.push({ summary, entry, safeIds });
    } else {
      summary.activeCount += 1;
    }
  }

  if (measureDiskBytes && archivedWork.length > 0) {
    const outerConcurrency = includeBrainBytes ? Math.min(4, archivedWork.length) : 16;
    const innerConcurrency = includeBrainBytes
      ? Math.max(4, Math.floor(DEFAULT_FS_CONCURRENCY / outerConcurrency))
      : 4;
    await mapPool(archivedWork, outerConcurrency, async ({ summary, entry, safeIds }) => {
      const diskBytes = await measureIndexedConversationBytes(
        artifactIndex,
        safeIds,
        includeBrainBytes,
        innerConcurrency,
      );
      entry.diskBytes = diskBytes;
      summary.archivedBytes += diskBytes;
    });
  }

  return result;
}
