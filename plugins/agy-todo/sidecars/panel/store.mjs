import { promises as fsp } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  resolveGitRepoRootAsync,
  sha256Prefix,
  withFileLock,
  workspaceUriToPath,
  writeJsonAtomicAsync,
} from '@agy/plugin-utils';

import { createKeyedQueue, quarantineCorruptFile, resolveDataDir } from './store-utils.mjs';

export { withFileLock };

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'VALIDATION_ERROR';
  }
}

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
    this.code = 'NOT_FOUND';
  }
}

function isLocalHostname(host) {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

function extractSchemelessHost(authorityAndPath) {
  const authority = authorityAndPath.split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@')) {
    return '';
  }
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    return closeIdx === -1 ? '' : authority.slice(0, closeIdx + 1);
  }
  return authority.split(':', 1)[0];
}

/**
 * Validate and normalize a link URL to an http: or https: URL string.
 * Auto-prefixes http:// for localhost/127.0.0.1 and https:// for other schemeless hosts.
 */
export function normalizeLinkUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new ValidationError('Link URL must be a string');
  }
  const trimmed = rawUrl.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects ASCII control characters in link URLs
  if (!trimmed || /[\r\n\t\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith('/')) {
    throw new ValidationError('Link URL is invalid or empty');
  }

  let candidate;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed)) {
    throw new ValidationError('Only http and https URLs are allowed');
  } else {
    const colonMatch = /^([a-zA-Z][a-zA-Z\d+.-]*):(.*)$/.exec(trimmed);
    if (colonMatch) {
      const prefix = colonMatch[1].toLowerCase();
      const rest = colonMatch[2];
      const isHostPort =
        (prefix === 'localhost' || prefix.includes('.')) && /^\d{1,5}(?:[/?#]|$)/.test(rest);
      if (!isHostPort) {
        throw new ValidationError('Only http and https URLs are allowed');
      }
      candidate = `${prefix === 'localhost' ? 'http' : 'https'}://${trimmed}`;
    } else {
      const host = extractSchemelessHost(trimmed);
      if (!host) {
        throw new ValidationError('Link URL must include a valid host');
      }
      const scheme = isLocalHostname(host) ? 'http' : 'https';
      candidate = `${scheme}://${trimmed}`;
    }
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ValidationError('Link URL is invalid');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError('Only http and https URLs are allowed');
  }
  if (!parsed.hostname) {
    throw new ValidationError('Link URL must include a host');
  }

  return parsed.toString();
}

function parseWorkspaceInput(workspaceInput) {
  if (typeof workspaceInput !== 'string' || workspaceInput.trim() === '') {
    throw new ValidationError('Workspace path or URI is required');
  }

  const raw = workspaceInput.trim();
  try {
    return workspaceUriToPath(raw);
  } catch {
    if (/^file:/i.test(raw)) {
      throw new ValidationError('Invalid file:// workspace URI');
    }
    throw new ValidationError('Unsupported workspace URI scheme');
  }
}

const pendingProjectResolutions = new Map();

async function resolveProjectByFsPath(fsPath) {
  let dir;
  try {
    dir = await fsp.realpath(fsPath);
  } catch {
    dir = resolve(fsPath);
  }

  try {
    const st = await fsp.stat(dir);
    if (st.isFile()) {
      dir = dirname(dir);
    }
  } catch {
    // Keep resolved path if stat fails.
  }

  const canonicalPath = (await resolveGitRepoRootAsync(dir)) || dir;
  const projectKey = sha256Prefix(canonicalPath, 16);
  const displayName = basename(canonicalPath) || canonicalPath;

  return { projectKey, canonicalPath, displayName };
}

/**
 * Asynchronously resolve a workspace URI or filesystem path to a canonical repository key
 * using non-blocking fs metadata checks and cached async git root resolution.
 */
export function resolveProjectAsync(workspaceInput) {
  let fsPath;
  try {
    fsPath = parseWorkspaceInput(workspaceInput);
  } catch (error) {
    return Promise.reject(error);
  }

  const existing = pendingProjectResolutions.get(fsPath);
  if (existing) {
    return existing;
  }

  const pending = resolveProjectByFsPath(fsPath).finally(() => {
    if (pendingProjectResolutions.get(fsPath) === pending) {
      pendingProjectResolutions.delete(fsPath);
    }
  });
  pendingProjectResolutions.set(fsPath, pending);
  return pending;
}

export const DEFAULT_BOARD_LANES = Object.freeze([
  Object.freeze({ id: 'lane_todo', title: 'To Do', role: 'default' }),
  Object.freeze({ id: 'lane_in_progress', title: 'In Progress', role: 'active' }),
  Object.freeze({ id: 'lane_review', title: 'Review', role: 'active' }),
  Object.freeze({ id: 'lane_done', title: 'Done', role: 'done' }),
]);

const VALID_LANE_ROLES = new Set(['default', 'active', 'done']);
const VALID_BOARD_MODES = new Set(['list', 'kanban']);
const FORBIDDEN_LANE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cloneDefaultLanes() {
  return DEFAULT_BOARD_LANES.map((lane) => ({
    id: lane.id,
    title: lane.title,
    role: lane.role,
  }));
}

function generateLaneId(existingIds) {
  let id = `lane_${randomUUID().slice(0, 8)}`;
  while (existingIds.has(id)) {
    id = `lane_${randomUUID().slice(0, 8)}`;
  }
  return id;
}

function findDefaultLane(lanes) {
  return (
    lanes.find((lane) => lane.role === 'default') ??
    lanes.find((lane) => lane.role !== 'done') ??
    lanes[0]
  );
}

function findDoneLane(lanes) {
  return lanes.find((lane) => lane.role === 'done') ?? null;
}

function resolveLane(lanes, laneRef) {
  if (typeof laneRef !== 'string' || laneRef.trim() === '') {
    throw new ValidationError('Lane reference is required');
  }
  const ref = laneRef.trim();
  const exactById = lanes.find((lane) => lane.id === ref);
  if (exactById) {
    return exactById;
  }
  const lower = ref.toLowerCase();
  const titleMatches = lanes.filter((lane) => lane.title.trim().toLowerCase() === lower);
  if (titleMatches.length === 1) {
    return titleMatches[0];
  }
  if (titleMatches.length > 1) {
    throw new ValidationError(`Ambiguous lane reference: ${ref}`);
  }
  throw new ValidationError(`Unknown lane: ${ref}`);
}

function resolveTodoLaneId(todo, lanes) {
  if (typeof todo.laneId === 'string' && lanes.some((lane) => lane.id === todo.laneId)) {
    return todo.laneId;
  }
  if (todo.done) {
    const doneLane = findDoneLane(lanes);
    if (doneLane) {
      return doneLane.id;
    }
  }
  return findDefaultLane(lanes).id;
}

function sortLaneItems(itemsWithIndex) {
  return itemsWithIndex.sort((a, b) => {
    const aHasOrder = typeof a.todo.order === 'number' && Number.isInteger(a.todo.order);
    const bHasOrder = typeof b.todo.order === 'number' && Number.isInteger(b.todo.order);
    if (aHasOrder && bHasOrder && a.todo.order !== b.todo.order) {
      return a.todo.order - b.todo.order;
    }
    if (aHasOrder !== bHasOrder) {
      return aHasOrder ? -1 : 1;
    }
    return a.index - b.index;
  });
}

function getLaneItemsSorted(todos, lanes, laneId) {
  const items = [];
  for (let i = 0; i < todos.length; i += 1) {
    const todo = todos[i];
    if (resolveTodoLaneId(todo, lanes) === laneId) {
      items.push({ todo, index: i });
    }
  }
  return sortLaneItems(items).map((entry) => entry.todo);
}

function reindexLane(todos, lanes, laneId) {
  const items = getLaneItemsSorted(todos, lanes, laneId);
  for (let i = 0; i < items.length; i += 1) {
    items[i].laneId = laneId;
    items[i].order = i;
  }
}

function reindexAllLanes(todos, lanes) {
  for (const lane of lanes) {
    reindexLane(todos, lanes, lane.id);
  }
}

function sanitizeTodo(rawTodo) {
  if (!isPlainObject(rawTodo)) {
    return null;
  }
  const todo = {
    id: typeof rawTodo.id === 'string' ? rawTodo.id : '',
    text: typeof rawTodo.text === 'string' ? rawTodo.text : '',
    done: Boolean(rawTodo.done),
    createdAt: typeof rawTodo.createdAt === 'string' ? rawTodo.createdAt : null,
    doneAt: typeof rawTodo.doneAt === 'string' ? rawTodo.doneAt : null,
  };
  if (typeof rawTodo.description === 'string') {
    const trimmed = rawTodo.description.trim();
    if (trimmed !== '') {
      todo.description = trimmed;
    }
  }
  if (typeof rawTodo.laneId === 'string' && rawTodo.laneId.trim() !== '') {
    todo.laneId = rawTodo.laneId.trim();
  }
  if (typeof rawTodo.order === 'number' && Number.isInteger(rawTodo.order) && rawTodo.order >= 0) {
    todo.order = rawTodo.order;
  }
  if (
    rawTodo.previousLaneId === null ||
    (typeof rawTodo.previousLaneId === 'string' && rawTodo.previousLaneId.trim() !== '')
  ) {
    todo.previousLaneId = rawTodo.previousLaneId === null ? null : rawTodo.previousLaneId.trim();
  }
  return todo;
}

function sanitizeBoard(rawBoard) {
  if (!isPlainObject(rawBoard)) {
    return null;
  }
  const mode = rawBoard.mode === 'kanban' ? 'kanban' : 'list';
  let lanes = [];
  if (Array.isArray(rawBoard.lanes)) {
    const seenIds = new Set();
    let seenDefault = false;
    let seenDone = false;
    for (const entry of rawBoard.lanes) {
      if (!isPlainObject(entry)) {
        continue;
      }
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      const title = typeof entry.title === 'string' ? entry.title.trim() : '';
      if (!id || !title || seenIds.has(id) || FORBIDDEN_LANE_IDS.has(id)) {
        continue;
      }
      let role = VALID_LANE_ROLES.has(entry.role) ? entry.role : 'active';
      if (role === 'default') {
        if (seenDefault) {
          role = 'active';
        } else {
          seenDefault = true;
        }
      } else if (role === 'done') {
        if (seenDone) {
          role = 'active';
        } else {
          seenDone = true;
        }
      }
      seenIds.add(id);
      lanes.push({ id, title, role });
    }
  }
  if (lanes.length === 0) {
    lanes = cloneDefaultLanes();
  } else if (!lanes.some((lane) => lane.role === 'default')) {
    const fallbackDefault = lanes.find((lane) => lane.role !== 'done') ?? lanes[0];
    fallbackDefault.role = 'default';
  }
  return { mode, lanes };
}

function ensureBoard(pad, initialMode = 'list') {
  if (pad.board) {
    return pad.board;
  }
  const mode = initialMode === 'kanban' ? 'kanban' : 'list';
  const lanes = cloneDefaultLanes();
  pad.board = { mode, lanes };
  const defaultLane = findDefaultLane(lanes);
  const doneLane = findDoneLane(lanes);
  for (const todo of pad.todos) {
    todo.laneId = todo.done && doneLane ? doneLane.id : defaultLane.id;
  }
  reindexAllLanes(pad.todos, lanes);
  return pad.board;
}

function syncLaneMoveDoneState(todo, fromLane, toLane) {
  if (toLane.role === 'done') {
    if (fromLane?.role !== 'done') {
      if (fromLane && fromLane.role !== 'done') {
        todo.previousLaneId = fromLane.id;
      }
      if (!todo.done) {
        todo.done = true;
        todo.doneAt = new Date().toISOString();
      }
    }
  } else if (fromLane?.role === 'done') {
    todo.done = false;
    todo.doneAt = null;
  }
}

function validateMoveIndex(index) {
  if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index))) {
    throw new ValidationError('index must be an integer');
  }
}

function moveTodoToLane(pad, todo, fromLaneId, toLaneId, index) {
  const lanes = pad.board.lanes;
  const targetItems = getLaneItemsSorted(pad.todos, lanes, toLaneId).filter(
    (item) => item !== todo,
  );
  const insertAt =
    index === undefined ? targetItems.length : Math.max(0, Math.min(index, targetItems.length));
  targetItems.splice(insertAt, 0, todo);
  for (let i = 0; i < targetItems.length; i += 1) {
    targetItems[i].laneId = toLaneId;
    targetItems[i].order = i;
  }
  if (fromLaneId && fromLaneId !== toLaneId) {
    reindexLane(pad.todos, lanes, fromLaneId);
  }
}

function validateReplacementLanes(rawLanes) {
  if (!Array.isArray(rawLanes) || rawLanes.length === 0) {
    throw new ValidationError('lanes must be a non-empty array');
  }
  const seenIds = new Set();
  const nextLanes = [];
  let defaultCount = 0;
  let doneCount = 0;

  for (const entry of rawLanes) {
    if (!isPlainObject(entry)) {
      throw new ValidationError('Each lane must be an object');
    }
    const title = requireNonEmptyString(entry.title, 'Lane title');
    let id;
    if (entry.id !== undefined) {
      id = requireNonEmptyString(entry.id, 'Lane id');
    } else {
      id = generateLaneId(seenIds);
    }
    if (FORBIDDEN_LANE_IDS.has(id)) {
      throw new ValidationError(`Invalid lane id: ${id}`);
    }
    if (seenIds.has(id)) {
      throw new ValidationError(`Duplicate lane id: ${id}`);
    }
    let role = 'active';
    if (entry.role !== undefined) {
      if (typeof entry.role !== 'string' || !VALID_LANE_ROLES.has(entry.role)) {
        throw new ValidationError(`Invalid lane role: ${String(entry.role)}`);
      }
      role = entry.role;
    }
    if (role === 'default') {
      defaultCount += 1;
      if (defaultCount > 1) {
        throw new ValidationError('At most one lane may have role "default"');
      }
    } else if (role === 'done') {
      doneCount += 1;
      if (doneCount > 1) {
        throw new ValidationError('At most one lane may have role "done"');
      }
    }
    seenIds.add(id);
    nextLanes.push({ id, title, role });
  }

  if (defaultCount === 0) {
    const promoted = nextLanes.find((lane) => lane.role !== 'done') ?? nextLanes[0];
    promoted.role = 'default';
  }
  return nextLanes;
}

function applyConfigureBoard(pad, config) {
  if (!isPlainObject(config)) {
    throw new ValidationError('Board configuration must be an object');
  }
  const { mode, addLane, renameLane, reorderLanes, deleteLane, setDoneLane, lanes } = config;
  if (mode !== undefined && (typeof mode !== 'string' || !VALID_BOARD_MODES.has(mode))) {
    throw new ValidationError('mode must be "list" or "kanban"');
  }
  const hasFullLanes = lanes !== undefined;
  const hasIncremental =
    addLane !== undefined ||
    renameLane !== undefined ||
    reorderLanes !== undefined ||
    deleteLane !== undefined ||
    setDoneLane !== undefined;
  if (hasFullLanes && hasIncremental) {
    throw new ValidationError('lanes cannot be combined with incremental lane operations');
  }

  ensureBoard(pad, mode === 'kanban' ? 'kanban' : 'list');
  if (mode !== undefined) {
    pad.board.mode = mode;
  }

  if (hasFullLanes) {
    const nextLanes = validateReplacementLanes(lanes);
    const oldLanes = pad.board.lanes;
    const newLaneIds = new Set(nextLanes.map((lane) => lane.id));
    const firstNewLane = nextLanes[0];
    const newDoneLane = findDoneLane(nextLanes);
    const now = new Date().toISOString();

    const oldLaneOrder = new Map(oldLanes.map((lane, idx) => [lane.id, idx]));
    const snapshots = pad.todos.map((todo, index) => {
      const prevLaneId = resolveTodoLaneId(todo, oldLanes);
      const isRetained = newLaneIds.has(prevLaneId);
      return {
        todo,
        index,
        prevLaneId,
        prevLaneIndex: oldLaneOrder.get(prevLaneId) ?? Number.MAX_SAFE_INTEGER,
        hasOrder: typeof todo.order === 'number' && Number.isInteger(todo.order),
        prevOrder: todo.order,
        isRetained,
        targetLaneId: isRetained ? prevLaneId : firstNewLane.id,
      };
    });

    let migratedCount = 0;
    for (const snap of snapshots) {
      const { todo } = snap;
      if (typeof todo.previousLaneId === 'string' && !newLaneIds.has(todo.previousLaneId)) {
        todo.previousLaneId = null;
      }
      if (!snap.isRetained) {
        migratedCount += 1;
      }
      todo.laneId = snap.targetLaneId;
      if (newDoneLane !== null) {
        if (todo.laneId === newDoneLane.id) {
          if (!todo.done) {
            todo.done = true;
            todo.doneAt = now;
          }
        } else if (todo.done) {
          todo.done = false;
          todo.doneAt = null;
        }
      }
    }

    pad.board.lanes = nextLanes;

    for (const lane of nextLanes) {
      const group = snapshots
        .filter((snap) => snap.targetLaneId === lane.id)
        .sort((a, b) => {
          if (a.isRetained !== b.isRetained) {
            return a.isRetained ? -1 : 1;
          }
          if (!a.isRetained && a.prevLaneIndex !== b.prevLaneIndex) {
            return a.prevLaneIndex - b.prevLaneIndex;
          }
          if (a.hasOrder && b.hasOrder && a.prevOrder !== b.prevOrder) {
            return a.prevOrder - b.prevOrder;
          }
          if (a.hasOrder !== b.hasOrder) {
            return a.hasOrder ? -1 : 1;
          }
          return a.index - b.index;
        });
      for (let i = 0; i < group.length; i += 1) {
        group[i].todo.laneId = lane.id;
        group[i].todo.order = i;
      }
    }

    return migratedCount;
  }

  let migratedCount = 0;

  // 1. addLane
  if (addLane !== undefined) {
    const title = requireNonEmptyString(addLane, 'addLane');
    const existingIds = new Set(pad.board.lanes.map((lane) => lane.id));
    const newLane = { id: generateLaneId(existingIds), title, role: 'active' };
    const doneIdx = pad.board.lanes.findIndex((lane) => lane.role === 'done');
    if (doneIdx === -1) {
      pad.board.lanes.push(newLane);
    } else {
      pad.board.lanes.splice(doneIdx, 0, newLane);
    }
  }

  // 2. renameLane
  if (renameLane !== undefined) {
    if (!isPlainObject(renameLane)) {
      throw new ValidationError('renameLane must be an object with lane and title');
    }
    const target = resolveLane(pad.board.lanes, renameLane.lane);
    const title = requireNonEmptyString(renameLane.title, 'Lane title');
    target.title = title;
  }

  // 3. setDoneLane
  if (setDoneLane !== undefined) {
    if (setDoneLane === null) {
      const doneLane = findDoneLane(pad.board.lanes);
      if (doneLane) {
        const hasDefault = pad.board.lanes.some((lane) => lane.role === 'default');
        doneLane.role = hasDefault ? 'active' : 'default';
      }
    } else {
      if (pad.board.lanes.length <= 1) {
        throw new ValidationError('Cannot designate the only remaining lane as Done');
      }
      const target = resolveLane(pad.board.lanes, setDoneLane);
      const prevDone = findDoneLane(pad.board.lanes);
      if (!prevDone || prevDone.id !== target.id) {
        const prevLaneIdByTodo = new Map(
          pad.todos.map((todo) => [todo, resolveTodoLaneId(todo, pad.board.lanes)]),
        );
        if (prevDone) {
          prevDone.role = 'active';
        }
        target.role = 'done';
        if (!pad.board.lanes.some((lane) => lane.role === 'default')) {
          const nextDefault =
            prevDone ?? pad.board.lanes.find((lane) => lane.role !== 'done') ?? pad.board.lanes[0];
          nextDefault.role = 'default';
        }
        const now = new Date().toISOString();
        const affectedLaneIds = new Set([target.id]);
        if (prevDone) {
          affectedLaneIds.add(prevDone.id);
        }
        for (const todo of pad.todos) {
          const laneId = prevLaneIdByTodo.get(todo);
          if (laneId === target.id) {
            todo.laneId = target.id;
            if (!todo.done) {
              todo.done = true;
              todo.doneAt = now;
            }
          } else if (todo.done) {
            todo.laneId = laneId;
            todo.done = false;
            todo.doneAt = null;
            affectedLaneIds.add(laneId);
          }
        }
        for (const laneId of affectedLaneIds) {
          reindexLane(pad.todos, pad.board.lanes, laneId);
        }
      }
    }
  }

  // 4. reorderLanes
  if (reorderLanes !== undefined) {
    if (!Array.isArray(reorderLanes) || reorderLanes.length !== pad.board.lanes.length) {
      throw new ValidationError('reorderLanes must include every existing lane exactly once');
    }
    const seenIds = new Set();
    const reordered = [];
    for (const ref of reorderLanes) {
      const lane = resolveLane(pad.board.lanes, ref);
      if (seenIds.has(lane.id)) {
        throw new ValidationError(`Duplicate lane in reorderLanes: ${lane.id}`);
      }
      seenIds.add(lane.id);
      reordered.push(lane);
    }
    pad.board.lanes = reordered;
  }

  // 5. deleteLane
  if (deleteLane !== undefined) {
    const target = resolveLane(pad.board.lanes, deleteLane);
    if (pad.board.lanes.length <= 1) {
      throw new ValidationError('Cannot delete the last remaining lane');
    }
    const surviving = pad.board.lanes.filter((lane) => lane.id !== target.id);
    const destination = surviving[0];
    const targetItems = getLaneItemsSorted(pad.todos, pad.board.lanes, target.id);
    const destExisting = getLaneItemsSorted(pad.todos, pad.board.lanes, destination.id);
    const now = new Date().toISOString();

    pad.board.lanes = surviving;
    if (target.role === 'default') {
      const nextDefault = surviving.find((lane) => lane.role !== 'done') ?? surviving[0];
      nextDefault.role = 'default';
    }

    migratedCount = targetItems.length;
    for (const todo of targetItems) {
      todo.laneId = destination.id;
      if (target.role !== 'done' && destination.role === 'done' && !todo.done) {
        todo.done = true;
        todo.doneAt = now;
      }
    }
    const combined = [...destExisting, ...targetItems];
    for (let i = 0; i < combined.length; i += 1) {
      combined[i].laneId = destination.id;
      combined[i].order = i;
    }
    for (const todo of pad.todos) {
      if (todo.previousLaneId === target.id) {
        todo.previousLaneId = null;
      }
    }
  }

  return migratedCount;
}

function emptyScratchpad(project) {
  return {
    version: 1,
    projectKey: project.projectKey,
    canonicalPath: project.canonicalPath,
    displayName: project.displayName,
    updatedAt: null,
    links: [],
    todos: [],
    notes: '',
  };
}

function normalizeScratchpad(raw, project) {
  const todos = Array.isArray(raw.todos)
    ? raw.todos.map(sanitizeTodo).filter((item) => item !== null)
    : [];
  const pad = {
    version: 1,
    projectKey: project.projectKey,
    canonicalPath: project.canonicalPath,
    displayName: project.displayName,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    links: Array.isArray(raw.links) ? raw.links : [],
    todos,
    notes: typeof raw.notes === 'string' ? raw.notes : '',
  };
  const board = sanitizeBoard(raw.board);
  if (board) {
    pad.board = board;
  }
  return pad;
}

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${fieldName} is required`);
  }
  return value.trim();
}

/**
 * Create an atomic, per-project serialized JSON scratchpad store.
 */
export function createStore(options = {}) {
  const dataDir = resolveDataDir(options);

  const projectsDir = join(dataDir, 'projects');
  const indexFile = join(dataDir, 'index.json');
  const enqueueProject = createKeyedQueue();
  let indexQueue = Promise.resolve();

  function projectFilePath(projectKey) {
    return join(projectsDir, `${projectKey}.json`);
  }

  function enqueueIndexUpdate(project, updatedAt) {
    const run = indexQueue.then(() =>
      withFileLock(`${indexFile}.lock`, async () => {
        let indexData = {};
        let rawIndex = null;
        try {
          rawIndex = await fsp.readFile(indexFile, 'utf8');
        } catch (error) {
          if (!error || error.code !== 'ENOENT') {
            await quarantineCorruptFile(indexFile, 'index');
          }
        }
        if (rawIndex !== null) {
          try {
            const parsed = JSON.parse(rawIndex);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              indexData = parsed;
            } else {
              await quarantineCorruptFile(indexFile, 'index');
            }
          } catch {
            await quarantineCorruptFile(indexFile, 'index');
          }
        }
        indexData[project.projectKey] = {
          canonicalPath: project.canonicalPath,
          displayName: project.displayName,
          updatedAt,
        };
        await writeJsonAtomicAsync(indexFile, indexData);
      }),
    );
    indexQueue = run.catch(() => {});
    return run;
  }

  async function statProjectScratchpadVersion(project) {
    const filePath = projectFilePath(project.projectKey);
    try {
      const st = await fsp.stat(filePath);
      return `s:${project.projectKey}:${st.mtimeMs}:${st.size}:${st.ino ?? 0}`;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return `s:${project.projectKey}:absent`;
      }
      return null;
    }
  }

  async function loadProjectScratchpad(project) {
    const filePath = projectFilePath(project.projectKey);
    let rawText;
    try {
      rawText = await fsp.readFile(filePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return emptyScratchpad(project);
      }
      await quarantineCorruptFile(filePath, project.projectKey);
      return emptyScratchpad(project);
    }

    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SyntaxError('Scratchpad JSON root must be an object');
      }
      return normalizeScratchpad(parsed, project);
    } catch {
      await quarantineCorruptFile(filePath, project.projectKey);
      return emptyScratchpad(project);
    }
  }

  async function mutateProject(workspaceUri, mutator) {
    const project = await resolveProjectAsync(workspaceUri);
    return enqueueProject(project.projectKey, () =>
      withFileLock(`${projectFilePath(project.projectKey)}.lock`, async () => {
        const pad = await loadProjectScratchpad(project);
        mutator(pad, project);
        pad.updatedAt = new Date().toISOString();
        await writeJsonAtomicAsync(projectFilePath(project.projectKey), pad);
        await enqueueIndexUpdate(project, pad.updatedAt);
        return pad;
      }),
    );
  }

  return {
    dataDir,
    resolveProjectAsync,

    async getScratchpadVersion(workspaceUri) {
      const project = await resolveProjectAsync(workspaceUri);
      return enqueueProject(project.projectKey, () => statProjectScratchpadVersion(project));
    },

    async getScratchpadConditional(workspaceUri, knownVersion = null) {
      const project = await resolveProjectAsync(workspaceUri);
      return enqueueProject(project.projectKey, async () => {
        const version = await statProjectScratchpadVersion(project);
        const isMatch =
          version &&
          (typeof knownVersion === 'function'
            ? knownVersion(version)
            : Boolean(knownVersion && version === knownVersion));
        if (isMatch) {
          return { unchanged: true, version };
        }
        const data = await loadProjectScratchpad(project);
        const finalVersion = version ?? (await statProjectScratchpadVersion(project));
        return { unchanged: false, version: finalVersion, data };
      });
    },

    async getScratchpad(workspaceUri) {
      const project = await resolveProjectAsync(workspaceUri);
      return enqueueProject(project.projectKey, () => loadProjectScratchpad(project));
    },

    async saveNotes(workspaceUri, notes) {
      if (typeof notes !== 'string') {
        throw new ValidationError('notes must be a string');
      }
      return mutateProject(workspaceUri, (pad) => {
        pad.notes = notes;
      });
    },

    async appendNotes(workspaceUri, text) {
      if (typeof text !== 'string') {
        throw new ValidationError('text must be a string');
      }
      return mutateProject(workspaceUri, (pad) => {
        const existing = pad.notes || '';
        pad.notes =
          existing.length > 0 && text.length > 0 ? `${existing}\n\n${text}` : existing || text;
      });
    },

    async addTodo(workspaceUri, text, opts) {
      const cleanText = requireNonEmptyString(text, 'Todo text');
      let cleanDescription = '';
      let laneRef;
      if (opts !== undefined) {
        if (!isPlainObject(opts)) {
          throw new ValidationError('Todo options must be an object');
        }
        if (opts.description !== undefined) {
          if (typeof opts.description !== 'string') {
            throw new ValidationError('description must be a string');
          }
          cleanDescription = opts.description.trim();
        }
        laneRef = opts.laneId !== undefined ? opts.laneId : opts.lane;
        if (laneRef !== undefined) {
          requireNonEmptyString(laneRef, 'Lane reference');
        }
      }
      return mutateProject(workspaceUri, (pad) => {
        const todo = {
          id: `tod_${randomUUID()}`,
          text: cleanText,
          done: false,
          createdAt: new Date().toISOString(),
          doneAt: null,
        };
        if (cleanDescription !== '') {
          todo.description = cleanDescription;
        }
        if (laneRef !== undefined) {
          ensureBoard(pad, 'list');
        }
        if (pad.board) {
          const targetLane =
            laneRef !== undefined
              ? resolveLane(pad.board.lanes, laneRef)
              : findDefaultLane(pad.board.lanes);
          syncLaneMoveDoneState(todo, null, targetLane);
          pad.todos.push(todo);
          moveTodoToLane(pad, todo, null, targetLane.id, undefined);
        } else {
          pad.todos.push(todo);
        }
      });
    },

    async toggleTodo(workspaceUri, id, done) {
      const cleanId = requireNonEmptyString(id, 'Todo id');
      if (done !== undefined && typeof done !== 'boolean') {
        throw new ValidationError('done must be a boolean');
      }
      return mutateProject(workspaceUri, (pad) => {
        const todo = pad.todos.find((item) => item.id === cleanId);
        if (!todo) {
          throw new NotFoundError(`Todo not found: ${cleanId}`);
        }
        const currentLaneId = pad.board ? resolveTodoLaneId(todo, pad.board.lanes) : null;
        const nextDone = typeof done === 'boolean' ? done : !todo.done;
        todo.done = nextDone;
        todo.doneAt = nextDone ? new Date().toISOString() : null;

        if (pad.board) {
          const lanes = pad.board.lanes;
          const currentLane =
            lanes.find((lane) => lane.id === currentLaneId) ?? findDefaultLane(lanes);
          const doneLane = findDoneLane(lanes);
          const defaultLane = findDefaultLane(lanes);
          if (nextDone) {
            if (doneLane && currentLane.id !== doneLane.id) {
              todo.previousLaneId = currentLane.id;
              moveTodoToLane(pad, todo, currentLane.id, doneLane.id, undefined);
            }
          } else if (doneLane && currentLane.id === doneLane.id) {
            const restoreLane =
              typeof todo.previousLaneId === 'string'
                ? lanes.find((lane) => lane.id === todo.previousLaneId && lane.role !== 'done')
                : null;
            const targetLane = restoreLane ?? defaultLane;
            if (targetLane.id !== currentLane.id) {
              todo.previousLaneId = null;
              moveTodoToLane(pad, todo, currentLane.id, targetLane.id, undefined);
            }
          }
        }
      });
    },

    async updateTodo(workspaceUri, id, textOrPatch) {
      const cleanId = requireNonEmptyString(id, 'Todo id');
      let hasText = false;
      let cleanText = '';
      let hasDescription = false;
      let cleanDescription = '';
      let hasLane = false;
      let laneRef;

      if (typeof textOrPatch === 'string') {
        hasText = true;
        cleanText = requireNonEmptyString(textOrPatch, 'Todo text');
      } else if (isPlainObject(textOrPatch)) {
        if (textOrPatch.text !== undefined) {
          hasText = true;
          cleanText = requireNonEmptyString(textOrPatch.text, 'Todo text');
        }
        if (textOrPatch.description !== undefined) {
          if (typeof textOrPatch.description !== 'string') {
            throw new ValidationError('description must be a string');
          }
          hasDescription = true;
          cleanDescription = textOrPatch.description.trim();
        }
        laneRef = textOrPatch.laneId !== undefined ? textOrPatch.laneId : textOrPatch.lane;
        if (laneRef !== undefined) {
          requireNonEmptyString(laneRef, 'Lane reference');
          hasLane = true;
        }
        if (!hasText && !hasDescription && !hasLane) {
          throw new ValidationError(
            'At least one field (text, description, laneId, or lane) is required',
          );
        }
      } else {
        throw new ValidationError('Todo text or update patch object is required');
      }

      return mutateProject(workspaceUri, (pad) => {
        const todo = pad.todos.find((item) => item.id === cleanId);
        if (!todo) {
          throw new NotFoundError(`Todo not found: ${cleanId}`);
        }
        let targetLane = null;
        if (hasLane) {
          ensureBoard(pad, 'list');
          targetLane = resolveLane(pad.board.lanes, laneRef);
        }
        if (hasText) {
          todo.text = cleanText;
        }
        if (hasDescription) {
          if (cleanDescription === '') {
            delete todo.description;
          } else {
            todo.description = cleanDescription;
          }
        }
        if (hasLane && targetLane) {
          const lanes = pad.board.lanes;
          const fromLaneId = resolveTodoLaneId(todo, lanes);
          const fromLane = lanes.find((lane) => lane.id === fromLaneId) ?? null;
          if (fromLaneId !== targetLane.id) {
            syncLaneMoveDoneState(todo, fromLane, targetLane);
            moveTodoToLane(pad, todo, fromLaneId, targetLane.id, undefined);
          } else {
            reindexLane(pad.todos, lanes, targetLane.id);
          }
        }
      });
    },

    async moveTodo(workspaceUri, id, laneRef, index) {
      const cleanId = requireNonEmptyString(id, 'Todo id');
      requireNonEmptyString(laneRef, 'Lane reference');
      validateMoveIndex(index);

      return mutateProject(workspaceUri, (pad) => {
        const todo = pad.todos.find((item) => item.id === cleanId);
        if (!todo) {
          throw new NotFoundError(`Todo not found: ${cleanId}`);
        }
        ensureBoard(pad, 'list');
        const lanes = pad.board.lanes;
        const targetLane = resolveLane(lanes, laneRef);
        const fromLaneId = resolveTodoLaneId(todo, lanes);
        const fromLane = lanes.find((lane) => lane.id === fromLaneId) ?? null;
        if (fromLaneId !== targetLane.id) {
          syncLaneMoveDoneState(todo, fromLane, targetLane);
        }
        moveTodoToLane(pad, todo, fromLaneId, targetLane.id, index);
      });
    },

    async configureBoard(workspaceUri, config) {
      let migratedCount = 0;
      const scratchpad = await mutateProject(workspaceUri, (pad) => {
        migratedCount = applyConfigureBoard(pad, config);
      });
      return { scratchpad, migratedCount };
    },

    async deleteTodo(workspaceUri, id) {
      const cleanId = requireNonEmptyString(id, 'Todo id');
      return mutateProject(workspaceUri, (pad) => {
        const idx = pad.todos.findIndex((item) => item.id === cleanId);
        if (idx === -1) {
          throw new NotFoundError(`Todo not found: ${cleanId}`);
        }
        const [removed] = pad.todos.splice(idx, 1);
        if (pad.board) {
          const laneId = resolveTodoLaneId(removed, pad.board.lanes);
          reindexLane(pad.todos, pad.board.lanes, laneId);
        }
      });
    },

    async clearDoneTodos(workspaceUri) {
      return mutateProject(workspaceUri, (pad) => {
        pad.todos = pad.todos.filter((item) => !item.done);
        if (pad.board) {
          reindexAllLanes(pad.todos, pad.board.lanes);
        }
      });
    },

    async addLink(workspaceUri, label, url) {
      const normalizedUrl = normalizeLinkUrl(url);
      const hostname = new URL(normalizedUrl).hostname;
      const cleanLabel = typeof label === 'string' && label.trim() !== '' ? label.trim() : hostname;

      return mutateProject(workspaceUri, (pad) => {
        pad.links.push({
          id: `lnk_${randomUUID()}`,
          label: cleanLabel,
          url: normalizedUrl,
          createdAt: new Date().toISOString(),
        });
      });
    },

    async deleteLink(workspaceUri, id) {
      const cleanId = requireNonEmptyString(id, 'Link id');
      return mutateProject(workspaceUri, (pad) => {
        const idx = pad.links.findIndex((item) => item.id === cleanId);
        if (idx === -1) {
          throw new NotFoundError(`Link not found: ${cleanId}`);
        }
        pad.links.splice(idx, 1);
      });
    },
  };
}
