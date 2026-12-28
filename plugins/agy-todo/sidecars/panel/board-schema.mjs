export const DEFAULT_BOARD_LANES = Object.freeze([
  Object.freeze({ id: 'lane_todo', title: 'To Do', role: 'default' }),
  Object.freeze({ id: 'lane_in_progress', title: 'In Progress', role: 'active' }),
  Object.freeze({ id: 'lane_review', title: 'Review', role: 'active' }),
  Object.freeze({ id: 'lane_done', title: 'Done', role: 'done' }),
]);

export const VALID_LANE_ROLES = new Set(['default', 'active', 'done']);
export const FORBIDDEN_LANE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function cloneDefaultLanes() {
  return DEFAULT_BOARD_LANES.map((lane) => ({
    id: lane.id,
    title: lane.title,
    role: lane.role,
  }));
}

export function findDefaultLane(lanes) {
  return (
    lanes.find((lane) => lane.role === 'default') ??
    lanes.find((lane) => lane.role !== 'done') ??
    lanes[0]
  );
}

export function findDoneLane(lanes) {
  return lanes.find((lane) => lane.role === 'done') ?? null;
}

/**
 * Sanitizes a raw persisted or untrusted board object.
 * Returns `null` for non-object inputs so callers can distinguish absent boards.
 * @param {unknown} rawBoard
 * @returns {{ mode: 'list' | 'kanban', lanes: Array<{ id: string, title: string, role: string }> } | null}
 */
export function sanitizeBoard(rawBoard) {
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

/**
 * Returns a sanitized, non-mutating board configuration for a scratchpad.
 * Falls back to `mode: 'list'` and `DEFAULT_BOARD_LANES` when `board` is absent or invalid.
 * @param {unknown} scratchpad
 * @returns {{ mode: 'list' | 'kanban', lanes: Array<{ id: string, title: string, role: string }> }}
 */
export function getEffectiveBoard(scratchpad) {
  const board = isPlainObject(scratchpad) ? sanitizeBoard(scratchpad.board) : null;
  return board ?? { mode: 'list', lanes: cloneDefaultLanes() };
}

/**
 * Resolves a todo's effective lane ID: exact match on `todo.laneId`,
 * else the `done` lane when `todo.done` is truthy, else the `default`/first lane.
 * @param {{ laneId?: string, done?: boolean }} todo
 * @param {Array<{ id: string, role?: string }>} lanes
 * @returns {string}
 */
export function resolveTodoLaneId(todo, lanes) {
  const laneList = Array.isArray(lanes) && lanes.length > 0 ? lanes : DEFAULT_BOARD_LANES;
  if (todo && typeof todo.laneId === 'string' && laneList.some((lane) => lane.id === todo.laneId)) {
    return todo.laneId;
  }
  if (todo?.done) {
    const doneLane = findDoneLane(laneList);
    if (doneLane) {
      return doneLane.id;
    }
  }
  return findDefaultLane(laneList).id;
}
