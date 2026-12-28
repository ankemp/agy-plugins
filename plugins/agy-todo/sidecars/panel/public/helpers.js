/**
 * Pure UI helper functions for AGY Todo auxiliary pane.
 * Exposed as window.AGYTodoHelpers in classic script tags and CommonJS module.exports in Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AGYTodoHelpers = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HTML_ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };

  /**
   * Escapes HTML special characters to neutralize markup/attribute injection.
   * @param {unknown} value
   * @returns {string}
   */
  function escapeHtml(value) {
    if (value === null || value === undefined) {
      return '';
    }
    return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
  }

  /**
   * Splits todos into open and done arrays while preserving relative order.
   * @param {Array<{ done?: boolean }>} todos
   * @returns {{ open: Array, done: Array }}
   */
  function partitionTodos(todos) {
    const list = Array.isArray(todos) ? todos : [];
    const open = [];
    const done = [];
    for (const todo of list) {
      if (todo && todo.done) {
        done.push(todo);
      } else if (todo) {
        open.push(todo);
      }
    }
    return { open, done };
  }

  const DEFAULT_BOARD_LANES = Object.freeze([
    Object.freeze({ id: 'lane_todo', title: 'To Do', role: 'default' }),
    Object.freeze({ id: 'lane_in_progress', title: 'In Progress', role: 'active' }),
    Object.freeze({ id: 'lane_review', title: 'Review', role: 'active' }),
    Object.freeze({ id: 'lane_done', title: 'Done', role: 'done' }),
  ]);

  const VALID_LANE_ROLES = new Set(['default', 'active', 'done']);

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

  function findDefaultLane(lanes) {
    return (
      lanes.find((lane) => lane.role === 'default') ||
      lanes.find((lane) => lane.role !== 'done') ||
      lanes[0]
    );
  }

  function findDoneLane(lanes) {
    return lanes.find((lane) => lane.role === 'done') || null;
  }

  /**
   * Returns a sanitized, non-mutating board configuration for a scratchpad.
   * Falls back to `mode: 'list'` and `DEFAULT_BOARD_LANES` when `board` is absent or invalid.
   * @param {unknown} scratchpad
   * @returns {{ mode: 'list' | 'kanban', lanes: Array<{ id: string, title: string, role: string }> }}
   */
  function getEffectiveBoard(scratchpad) {
    const rawBoard =
      isPlainObject(scratchpad) && isPlainObject(scratchpad.board) ? scratchpad.board : null;
    if (!rawBoard) {
      return { mode: 'list', lanes: cloneDefaultLanes() };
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
        if (!id || !title || seenIds.has(id)) {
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
      const fallbackDefault = lanes.find((lane) => lane.role !== 'done') || lanes[0];
      fallbackDefault.role = 'default';
    }
    return { mode, lanes };
  }

  /**
   * Resolves a todo's effective lane ID: exact match on `todo.laneId`,
   * else the `done` lane when `todo.done` is truthy, else the `default`/first lane.
   * @param {{ laneId?: string, done?: boolean }} todo
   * @param {Array<{ id: string, role?: string }>} lanes
   * @returns {string}
   */
  function resolveTodoLaneId(todo, lanes) {
    const laneList = Array.isArray(lanes) && lanes.length > 0 ? lanes : DEFAULT_BOARD_LANES;
    if (todo && typeof todo.laneId === 'string' && laneList.some((l) => l.id === todo.laneId)) {
      return todo.laneId;
    }
    if (todo && todo.done) {
      const doneLane = findDoneLane(laneList);
      if (doneLane) {
        return doneLane.id;
      }
    }
    return findDefaultLane(laneList).id;
  }

  /**
   * Groups todos into a plain object keyed by lane ID, sorted by numeric `order` ascending
   * and then original array index.
   * @param {Array} todos
   * @param {Array<{ id: string, role?: string }>} lanes
   * @returns {Record<string, Array>}
   */
  function groupTodosByLane(todos, lanes) {
    const laneList = Array.isArray(lanes) && lanes.length > 0 ? lanes : DEFAULT_BOARD_LANES;
    const buckets = Object.create(null);
    for (const lane of laneList) {
      buckets[lane.id] = [];
    }
    const list = Array.isArray(todos) ? todos : [];
    for (let i = 0; i < list.length; i += 1) {
      const todo = list[i];
      if (!todo) {
        continue;
      }
      const laneId = resolveTodoLaneId(todo, laneList);
      if (buckets[laneId]) {
        buckets[laneId].push({ todo, index: i });
      }
    }
    const grouped = {};
    for (const lane of laneList) {
      const entries = buckets[lane.id];
      entries.sort((a, b) => {
        const aHasOrder = typeof a.todo.order === 'number' && Number.isFinite(a.todo.order);
        const bHasOrder = typeof b.todo.order === 'number' && Number.isFinite(b.todo.order);
        if (aHasOrder && bHasOrder && a.todo.order !== b.todo.order) {
          return a.todo.order - b.todo.order;
        }
        if (aHasOrder !== bHasOrder) {
          return aHasOrder ? -1 : 1;
        }
        return a.index - b.index;
      });
      Object.defineProperty(grouped, lane.id, {
        value: entries.map((entry) => entry.todo),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return grouped;
  }

  function stripInlineLinksAndImages(input) {
    let out = '';
    let i = 0;
    let nextBracket = -1;
    let nextParen = -1;
    const len = input.length;
    while (i < len) {
      const isImage = input[i] === '!' && i + 1 < len && input[i + 1] === '[';
      if (isImage || input[i] === '[') {
        const labelStart = isImage ? i + 2 : i + 1;
        if (nextBracket < labelStart) {
          nextBracket = input.indexOf(']', labelStart);
        }
        if (nextBracket === -1) {
          out += input.slice(i);
          break;
        }
        if (nextBracket + 1 < len && input[nextBracket + 1] === '(') {
          const urlStart = nextBracket + 2;
          if (nextParen < urlStart) {
            nextParen = input.indexOf(')', urlStart);
          }
          if (nextParen === -1) {
            out += input.slice(i);
            break;
          }
          if (isImage || nextBracket > labelStart) {
            out += input.slice(labelStart, nextBracket);
            i = nextParen + 1;
            continue;
          }
        }
      }
      out += input[i];
      i += 1;
    }
    return out;
  }

  /**
   * Strips common Markdown syntax into clean single-line plain text for compact previews.
   * @param {unknown} markdown
   * @returns {string}
   */
  function stripMarkdownPreview(markdown) {
    if (typeof markdown !== 'string') {
      return '';
    }
    const MAX_PREVIEW_INPUT = 4000;
    const sample =
      markdown.length > MAX_PREVIEW_INPUT ? markdown.slice(0, MAX_PREVIEW_INPUT) : markdown;
    const lines = sample.split(/\r?\n/);
    const cleaned = [];
    for (const rawLine of lines) {
      let line = rawLine;
      if (/^\s*(?:```|~~~)/.test(line)) {
        continue;
      }
      line = line.replace(/^\s*(?:>\s*)+/, '');
      if (/^\s{0,3}#{1,6}[ \t]+/.test(line)) {
        line = line.replace(/^\s{0,3}#{1,6}[ \t]+/, '').trimEnd();
        let end = line.length;
        while (end > 0 && line[end - 1] === '#') {
          end -= 1;
        }
        if (end < line.length && (end === 0 || line[end - 1] === ' ' || line[end - 1] === '\t')) {
          line = line.slice(0, end).trimEnd();
        }
      }
      line = line.replace(/^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+/, '');
      cleaned.push(line);
    }
    let text = stripInlineLinksAndImages(cleaned.join(' '));
    text = text.replace(/`([^`\n]+)`/g, '$1').replace(/`/g, '');
    text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1');
    text = text.replace(/___([^_\n]+)___/g, '$1');
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
    text = text.replace(/__([^_\n]+)__/g, '$1');
    text = text.replace(/~~([^~\n]+)~~/g, '$1');
    text = text.replace(/(^|[^\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?=[^\w*]|$)/g, '$1$2');
    text = text.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1$2');
    return text.replace(/\s+/g, ' ').trim();
  }

  function appendTodoMarkdownLines(lines, todo) {
    const mark = todo.done ? 'x' : ' ';
    lines.push(`- [${mark}] ${todo.text}`);
    if (typeof todo.description === 'string') {
      const trimmed = todo.description.trim();
      if (trimmed !== '') {
        for (const descLine of trimmed.split(/\r?\n/)) {
          lines.push(descLine === '' ? '' : `  ${descLine}`);
        }
      }
    }
  }

  /**
   * Formats a scratchpad object into deterministic Markdown for export.
   * Preserves flat checklist output in list mode (or when `board` is absent)
   * and groups under `### <Lane Title>` subheadings in kanban mode.
   * @param {{ displayName?: string, board?: object, links?: Array, todos?: Array, notes?: string }} scratchpad
   * @returns {string}
   */
  function formatMarkdown(scratchpad) {
    const name = scratchpad?.displayName || 'Scratchpad';
    const links = Array.isArray(scratchpad?.links) ? scratchpad.links : [];
    const todos = Array.isArray(scratchpad?.todos) ? scratchpad.todos : [];
    const hasBoard = isPlainObject(scratchpad) && isPlainObject(scratchpad.board);
    const effectiveBoard = hasBoard ? getEffectiveBoard(scratchpad) : null;
    const notes = typeof scratchpad?.notes === 'string' ? scratchpad.notes : '';

    const lines = [`# ${name}`, '', '## Links'];
    if (links.length === 0) {
      lines.push('_None_');
    } else {
      for (const link of links) {
        const label = link.label || link.url || 'Link';
        lines.push(`- [${label}](${link.url})`);
      }
    }

    lines.push('', '## Todos');
    if (effectiveBoard && effectiveBoard.mode === 'kanban') {
      const grouped = groupTodosByLane(todos, effectiveBoard.lanes);
      for (let i = 0; i < effectiveBoard.lanes.length; i += 1) {
        const lane = effectiveBoard.lanes[i];
        if (i > 0) {
          lines.push('');
        }
        lines.push(`### ${lane.title}`);
        const laneTodos = grouped[lane.id] || [];
        if (laneTodos.length === 0) {
          lines.push('_Empty_');
        } else {
          for (const todo of laneTodos) {
            appendTodoMarkdownLines(lines, todo);
          }
        }
      }
    } else {
      const { open, done } = partitionTodos(todos);
      const orderedTodos = [...open, ...done];
      if (orderedTodos.length === 0) {
        lines.push('_None_');
      } else {
        for (const todo of orderedTodos) {
          appendTodoMarkdownLines(lines, todo);
        }
      }
    }

    lines.push('', '## Notes');
    if (notes.length === 0) {
      lines.push('_None_');
    } else {
      lines.push(notes);
    }
    lines.push('');

    return lines.join('\n');
  }

  /**
   * Creates a debounced notes autosaver that binds each edit to its workspaceUri
   * and flushes pending edits before switching workspaces.
   * @param {{ saveFn: (workspaceUri: string, notes: string) => Promise<unknown>, delayMs?: number }} options
   */
  function createNotesAutosaver({ saveFn, delayMs = 400 }) {
    if (typeof saveFn !== 'function') {
      throw new TypeError('createNotesAutosaver requires a saveFn function');
    }

    let timer = null;
    let pendingUri = null;
    let pendingNotes = null;
    let inFlight = Promise.resolve();

    function hasPending() {
      return pendingUri !== null;
    }

    function flush() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }

      if (pendingUri === null) {
        return inFlight;
      }

      const uriToSave = pendingUri;
      const notesToSave = pendingNotes;
      pendingUri = null;
      pendingNotes = null;

      const run = inFlight.catch(() => {}).then(() => saveFn(uriToSave, notesToSave));

      inFlight = run.catch(() => {});
      return run;
    }

    function schedule(workspaceUri, notes) {
      if (pendingUri !== null && pendingUri !== workspaceUri) {
        void flush();
      }

      pendingUri = workspaceUri;
      pendingNotes = notes;

      if (timer !== null) {
        clearTimeout(timer);
      }

      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, delayMs);
    }

    return {
      schedule,
      flush,
      hasPending,
    };
  }

  /**
   * Extracts workspace folder URIs from a getConversationMetadata response.
   * @param {unknown} data
   * @returns {string[]}
   */
  function extractWorkspaceUrisFromMetadata(data) {
    const metaEvent = data?.response?.conversationMetadata || data?.response?.conversation_metadata;
    const meta = metaEvent?.metadata;
    if (!meta || typeof meta !== 'object') {
      return [];
    }

    const direct = Array.isArray(meta.workspaceUris)
      ? meta.workspaceUris
      : Array.isArray(meta.workspace_uris)
        ? meta.workspace_uris
        : [];

    const fromWorkspaces = Array.isArray(meta.workspaces)
      ? meta.workspaces
          .map(
            (w) =>
              w?.workspaceFolderAbsoluteUri ||
              w?.workspace_folder_absolute_uri ||
              w?.gitRootAbsoluteUri ||
              w?.git_root_absolute_uri ||
              '',
          )
          .filter(Boolean)
      : [];

    const seen = new Set();
    const result = [];
    for (const uri of [...direct, ...fromWorkspaces]) {
      if (typeof uri === 'string' && uri.trim() && !seen.has(uri)) {
        seen.add(uri);
        result.push(uri);
      }
    }
    return result;
  }

  /**
   * Formats a file path as an @path mention, quoting paths that contain whitespace.
   * @param {unknown} filePath
   * @returns {string}
   */
  function formatAttachMention(filePath) {
    if (typeof filePath !== 'string') {
      return '';
    }
    const trimmed = filePath.trim();
    if (!trimmed) {
      return '';
    }
    return /\s/.test(trimmed) ? `@"${trimmed}"` : `@${trimmed}`;
  }

  /**
   * Formats a byte count into B, KB, or MB.
   * @param {unknown} bytes
   * @returns {string}
   */
  function formatFileSize(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
      return '0 B';
    }
    if (bytes < 1024) {
      return `${Math.floor(bytes)} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /**
   * Normalizes a new inline filename, defaulting to .md when no extension is present.
   * @param {unknown} rawName
   * @returns {string}
   */
  function normalizeNewMarkdownFilename(rawName) {
    if (typeof rawName !== 'string') {
      return '';
    }
    const trimmed = rawName.trim();
    if (!trimmed) {
      return '';
    }
    return trimmed.includes('.') ? trimmed : `${trimmed}.md`;
  }

  /**
   * Encodes an ArrayBuffer or Uint8Array to base64 using chunked conversion
   * so large files up to 10 MB do not overflow the JS call stack.
   * @param {ArrayBuffer | ArrayBufferView} buffer
   * @returns {string}
   */
  function arrayBufferToBase64(buffer) {
    if (!buffer) {
      return '';
    }
    let bytes;
    if (buffer instanceof Uint8Array) {
      bytes = buffer;
    } else if (ArrayBuffer.isView(buffer)) {
      bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else if (
      buffer instanceof ArrayBuffer ||
      Object.prototype.toString.call(buffer) === '[object ArrayBuffer]'
    ) {
      bytes = new Uint8Array(buffer);
    } else {
      throw new TypeError('arrayBufferToBase64 requires an ArrayBuffer or TypedArray');
    }

    if (bytes.length === 0) {
      return '';
    }

    const CHUNK_SIZE = 8192;
    const chunks = [];
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const slice = bytes.subarray(i, i + CHUNK_SIZE);
      chunks.push(String.fromCharCode.apply(null, slice));
    }
    const binary = chunks.join('');
    if (typeof btoa === 'function') {
      return btoa(binary);
    }
    return Buffer.from(bytes).toString('base64');
  }

  /**
   * Returns true when a background refresh may safely update the notes textarea
   * without clobbering active typing or a pending debounced autosave.
   * @param {{ isFocused?: boolean, hasPending?: boolean }} [options]
   * @returns {boolean}
   */
  function shouldApplyNotesRefresh({ isFocused = false, hasPending = false } = {}) {
    return !isFocused && !hasPending;
  }

  /**
   * Compares two file metadata lists for additions, deletions, renames, or stat changes.
   * @param {Array<{ name?: string, size?: number, updatedAt?: string | number, path?: string }>} prevFiles
   * @param {Array<{ name?: string, size?: number, updatedAt?: string | number, path?: string }>} nextFiles
   * @returns {boolean}
   */
  function haveFilesListChanged(prevFiles, nextFiles) {
    const prev = Array.isArray(prevFiles) ? prevFiles : [];
    const next = Array.isArray(nextFiles) ? nextFiles : [];
    if (prev.length !== next.length) {
      return true;
    }
    for (let i = 0; i < prev.length; i += 1) {
      const a = prev[i];
      const b = next[i];
      if (!a || !b) {
        if (a !== b) {
          return true;
        }
        continue;
      }
      if (
        a.name !== b.name ||
        a.size !== b.size ||
        a.updatedAt !== b.updatedAt ||
        a.path !== b.path
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Builds a deterministic render signature over header identity, links, and todos
   * (explicitly excluding `notes` and `updatedAt`) so polling skips redundant DOM re-renders.
   * @param {unknown} scratchpad
   * @returns {string}
   */
  function scratchpadRenderSignature(scratchpad) {
    if (!scratchpad || typeof scratchpad !== 'object' || Array.isArray(scratchpad)) {
      return '';
    }
    const displayName = typeof scratchpad.displayName === 'string' ? scratchpad.displayName : '';
    const canonicalPath =
      typeof scratchpad.canonicalPath === 'string' ? scratchpad.canonicalPath : '';
    const links = (Array.isArray(scratchpad.links) ? scratchpad.links : []).map((link) => ({
      id: link && link.id != null ? String(link.id) : '',
      label: link && typeof link.label === 'string' ? link.label : '',
      url: link && typeof link.url === 'string' ? link.url : '',
    }));
    const board = isPlainObject(scratchpad.board) ? getEffectiveBoard(scratchpad) : null;
    const todos = (Array.isArray(scratchpad.todos) ? scratchpad.todos : []).map((todo) => ({
      id: todo && todo.id != null ? String(todo.id) : '',
      text: todo && typeof todo.text === 'string' ? todo.text : '',
      done: Boolean(todo && todo.done),
      description: todo && typeof todo.description === 'string' ? todo.description : '',
      laneId: todo && typeof todo.laneId === 'string' ? todo.laneId : '',
      order:
        todo && typeof todo.order === 'number' && Number.isFinite(todo.order) ? todo.order : null,
    }));
    return JSON.stringify({ displayName, canonicalPath, board, links, todos });
  }

  /**
   * Converts a POSIX or Windows filesystem path into a percent-encoded `file://` URI.
   * @param {unknown} filePath
   * @returns {string}
   */
  function filePathToUri(filePath) {
    if (typeof filePath !== 'string') {
      return '';
    }
    const trimmed = filePath.trim();
    if (!trimmed) {
      return '';
    }

    let normalized = trimmed.replace(/\\/g, '/');
    if (/^[A-Za-z]:(?:\/|$)/.test(normalized)) {
      normalized = '/' + normalized;
    } else if (!normalized.startsWith('/')) {
      normalized = '/' + normalized;
    }

    const encodedSegments = normalized
      .slice(1)
      .split('/')
      .map((segment, index) =>
        index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment),
      );

    return 'file:///' + encodedSegments.join('/');
  }

  /**
   * Collects visible, enabled, keyboard-tabbable descendants inside `container` in DOM order.
   * Works in both real browser DOMs and lightweight mock DOM trees without relying on
   * complex CSS selectors.
   * @param {Element | null | undefined} container
   * @returns {Array<Element>}
   */
  function getFocusableElements(container) {
    if (!container?.children) {
      return [];
    }
    const view = container.ownerDocument?.defaultView || null;
    const getComputed =
      typeof view?.getComputedStyle === 'function'
        ? (el) => {
            try {
              return view.getComputedStyle(el);
            } catch {
              return null;
            }
          }
        : null;

    const results = [];

    function getAttr(el, name) {
      return typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
    }

    function hasAttr(el, name) {
      return typeof el.hasAttribute === 'function'
        ? el.hasAttribute(name)
        : getAttr(el, name) !== null;
    }

    function isSubtreeHiddenOrInert(el) {
      if (el.hidden === true || hasAttr(el, 'hidden')) {
        return true;
      }
      if (el.inert === true || hasAttr(el, 'inert')) {
        return true;
      }
      if (getAttr(el, 'aria-disabled') === 'true') {
        return true;
      }
      if (el.style?.display === 'none') {
        return true;
      }
      if (getComputed) {
        const cs = getComputed(el);
        if (cs?.display === 'none') {
          return true;
        }
      }
      return false;
    }

    function isElementTabbable(el) {
      if (el.disabled === true || hasAttr(el, 'disabled')) {
        return false;
      }
      if (el.style?.visibility === 'hidden') {
        return false;
      }
      if (getComputed) {
        const cs = getComputed(el);
        if (cs?.visibility === 'hidden') {
          return false;
        }
      }

      const tabIndexAttr = getAttr(el, 'tabindex');
      if (tabIndexAttr !== null) {
        const parsed = Number.parseInt(tabIndexAttr, 10);
        return !Number.isNaN(parsed) && parsed >= 0;
      }

      const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
      if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') {
        return true;
      }
      if (tag === 'INPUT') {
        const type = String(el.type || getAttr(el, 'type') || '').toLowerCase();
        return type !== 'hidden';
      }
      if (tag === 'A' || tag === 'AREA') {
        return hasAttr(el, 'href') || Boolean(el.href);
      }
      const contentEditable = getAttr(el, 'contenteditable');
      if (contentEditable === '' || contentEditable === 'true' || el.isContentEditable === true) {
        return true;
      }
      return false;
    }

    function walk(node) {
      const children = node.children;
      if (!children) {
        return;
      }
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (!child || isSubtreeHiddenOrInert(child)) {
          continue;
        }
        if (isElementTabbable(child)) {
          results.push(child);
        }
        walk(child);
      }
    }

    walk(container);
    return results;
  }

  /**
   * Handles `Tab` and `Shift+Tab` inside a modal dialog container to keep focus trapped.
   * When no enabled focusable descendants exist (e.g. while busy), prevents escape and
   * focuses `container` (which should have `tabindex="-1"`).
   * @param {Element | null | undefined} container
   * @param {KeyboardEvent | null | undefined} event
   * @param {Document | null | undefined} [doc]
   * @returns {boolean} True when the Tab event was intercepted and handled.
   */
  function trapModalFocus(container, event, doc) {
    if (!container || !event || event.key !== 'Tab') {
      return false;
    }
    const focusables = getFocusableElements(container);
    const ownerDoc =
      doc || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const active = ownerDoc ? ownerDoc.activeElement : null;

    if (focusables.length === 0) {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      if (typeof event.stopPropagation === 'function') {
        event.stopPropagation();
      }
      if (typeof container.focus === 'function') {
        container.focus();
      }
      return true;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const currentIndex = focusables.indexOf(active);

    if (event.shiftKey) {
      if (currentIndex <= 0) {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        if (typeof event.stopPropagation === 'function') {
          event.stopPropagation();
        }
        if (typeof last.focus === 'function') {
          last.focus();
        }
        return true;
      }
      return false;
    }

    if (currentIndex === -1 || currentIndex === focusables.length - 1) {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      if (typeof event.stopPropagation === 'function') {
        event.stopPropagation();
      }
      if (typeof first.focus === 'function') {
        first.focus();
      }
      return true;
    }

    return false;
  }

  return {
    escapeHtml,
    partitionTodos,
    DEFAULT_BOARD_LANES,
    getEffectiveBoard,
    resolveTodoLaneId,
    groupTodosByLane,
    stripMarkdownPreview,
    formatMarkdown,
    createNotesAutosaver,
    extractWorkspaceUrisFromMetadata,
    formatAttachMention,
    formatFileSize,
    normalizeNewMarkdownFilename,
    arrayBufferToBase64,
    shouldApplyNotesRefresh,
    haveFilesListChanged,
    scratchpadRenderSignature,
    filePathToUri,
    getFocusableElements,
    trapModalFocus,
  };
});
