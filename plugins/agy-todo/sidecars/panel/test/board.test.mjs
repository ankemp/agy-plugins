import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as boardSchema from '../board-schema.mjs';

const publicDir = join(import.meta.dirname, '..', 'public');
const boardPath = join(publicDir, 'board.js');
const helpersPath = join(publicDir, 'helpers.js');

const loadHelpers = vm.runInThisContext(
  `(function (window, globalThis) {\n${readFileSync(helpersPath, 'utf8')}\nreturn window.AGYTodoHelpers;\n})`,
  { filename: 'public/helpers.js' },
);
const helpersTarget = { AGYTodoBoardSchema: boardSchema };
const helpers = loadHelpers(helpersTarget, helpersTarget);

const loadBoard = vm.runInThisContext(
  `(function (window, globalThis) {\n${readFileSync(boardPath, 'utf8')}\nreturn window.AGYTodoBoard;\n})`,
  { filename: 'public/board.js' },
);
const boardTarget = {};
const boardApi = loadBoard(boardTarget, boardTarget);

class MockClassList {
  constructor(owner) {
    this.owner = owner;
    this.set = new Set();
  }
  _sync(className) {
    this.set = new Set(
      String(className || '')
        .split(/\s+/)
        .filter(Boolean),
    );
  }
  _write() {
    this.owner._className = Array.from(this.set).join(' ');
  }
  add(...names) {
    for (const n of names) {
      if (n) this.set.add(n);
    }
    this._write();
  }
  remove(...names) {
    for (const n of names) {
      this.set.delete(n);
    }
    this._write();
  }
  toggle(name, force) {
    const has = this.set.has(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next) this.set.add(name);
    else this.set.delete(name);
    this._write();
    return next;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class MockEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn, capture = false) {
    const key = `${type}:${capture ? 'cap' : 'bub'}`;
    let list = this._listeners.get(key);
    if (!list) {
      list = [];
      this._listeners.set(key, list);
    }
    if (!list.includes(fn)) list.push(fn);
  }
  removeEventListener(type, fn, capture = false) {
    const key = `${type}:${capture ? 'cap' : 'bub'}`;
    const list = this._listeners.get(key);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }
  dispatchEvent(rawEvent) {
    const event = {
      type: rawEvent.type,
      target: rawEvent.target || this,
      currentTarget: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      ...rawEvent,
    };
    const path = [];
    let cur = this;
    while (cur) {
      path.push(cur);
      cur =
        cur.parentNode ||
        (cur.ownerDocument && cur !== cur.ownerDocument ? cur.ownerDocument : null);
    }
    // Capture phase (root -> target)
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const node = path[i];
      const list = node._listeners?.get(`${event.type}:cap`);
      if (list) {
        event.currentTarget = node;
        for (const fn of [...list]) {
          fn.call(node, event);
        }
      }
      if (event.propagationStopped) return event;
    }
    // Bubble phase (target -> root)
    for (let i = 0; i < path.length; i += 1) {
      const node = path[i];
      const list = node._listeners?.get(`${event.type}:bub`);
      if (list) {
        event.currentTarget = node;
        for (const fn of [...list]) {
          fn.call(node, event);
        }
      }
      if (event.propagationStopped) return event;
    }
    return event;
  }
}

class MockElement extends MockEventTarget {
  constructor(tagName, doc) {
    super();
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.children = [];
    this._attrs = new Map();
    this._dataset = {};
    this.dataset = new Proxy(this._dataset, {
      get: (target, prop) => {
        if (typeof prop === 'string' && prop in target) return target[prop];
        const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
        return this._attrs.get(attr);
      },
      set: (target, prop, value) => {
        const str = String(value);
        target[prop] = str;
        const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
        this._attrs.set(attr, str);
        return true;
      },
    });
    this.style = {};
    this.classList = new MockClassList(this);
    this._className = '';
    this.hidden = false;
    this.disabled = false;
    this.draggable = false;
    this.checked = false;
    this.selected = false;
    this.value = '';
    this.placeholder = '';
    this.textContent = '';
    this.type = '';
    this.name = '';
    this.id = '';
    this.role = '';
    this.scrollLeft = 0;
    this.scrollWidth = 1000;
    this.clientWidth = 360;
    this.offsetLeft = 0;
    this.isConnected = true;
    this.scrollIntoViewCalls = [];
    this._rect = { left: 0, right: 360, top: 0, bottom: 100, width: 360, height: 100 };
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || '');
    this.classList._sync(this._className);
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get parentElement() {
    return this.parentNode;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const markConnected = (node, connected) => {
      node.isConnected = connected;
      for (const c of node.children) markConnected(c, connected);
    };
    markConnected(child, this.isConnected);
    this.children.push(child);
    return child;
  }
  insertBefore(child, refChild) {
    if (!refChild) return this.appendChild(child);
    if (child === refChild) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.children.indexOf(refChild);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    const markConnected = (node, connected) => {
      node.isConnected = connected;
      for (const c of node.children) markConnected(c, connected);
    };
    markConnected(child, this.isConnected);
    this.children.splice(idx, 0, child);
    return child;
  }
  replaceChild(newChild, oldChild) {
    if (newChild === oldChild) return oldChild;
    const idx = this.children.indexOf(oldChild);
    if (idx === -1) return oldChild;
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    const markConnected = (node, connected) => {
      node.isConnected = connected;
      for (const c of node.children) markConnected(c, connected);
    };
    oldChild.parentNode = null;
    markConnected(oldChild, false);
    newChild.parentNode = this;
    markConnected(newChild, this.isConnected);
    this.children[idx] = newChild;
    return oldChild;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
      const markConnected = (node, connected) => {
        node.isConnected = connected;
        for (const c of node.children) markConnected(c, connected);
      };
      markConnected(child, false);
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  setAttribute(name, value) {
    const str = String(value);
    this._attrs.set(name, str);
    if (name === 'id') this.id = str;
    if (name === 'role') this.role = str;
    if (name === 'placeholder') this.placeholder = str;
    if (name === 'type') this.type = str;
    if (name === 'name') this.name = str;
    if (name === 'draggable') this.draggable = str === 'true';
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this._dataset[camel] = str;
    }
  }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'role') return this.role || null;
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  hasAttribute(name) {
    return this._attrs.has(name);
  }
  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this });
  }
  scrollIntoView(opts) {
    this.scrollIntoViewCalls.push(opts);
  }
  getBoundingClientRect() {
    return this._rect;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  closest(selector) {
    const parts = String(selector || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let cur = this;
    while (cur?.tagName) {
      for (const part of parts) {
        if (matchesSimple(cur, part)) return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSimple(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function matchesSimple(el, selector) {
  if (!el?.classList) return false;
  if (selector.startsWith('.')) return el.classList.contains(selector.slice(1));
  if (selector.startsWith('#')) return el.id === selector.slice(1);
  if (selector.startsWith('[')) {
    const m = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (!m) return false;
    const val = el.getAttribute(m[1]);
    return m[2] === undefined ? val !== null : val === m[2];
  }
  return el.tagName === selector.toUpperCase();
}

function createMockHarness(options = {}) {
  const doc = new MockEventTarget();
  doc.activeElement = null;
  doc.documentElement = new MockElement('html', doc);
  doc.documentElement.parentNode = doc;
  doc.body = new MockElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  doc.createElement = (tag) => new MockElement(tag, doc);

  const rafQueue = new Map();
  let nextRafId = 1;
  const win = new MockEventTarget();
  win.document = doc;
  win.matchMedia = () => ({ matches: Boolean(options.prefersReducedMotion) });
  if (options.disableRaf !== true) {
    win.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    };
    win.cancelAnimationFrame = (id) => {
      rafQueue.delete(id);
    };
  }

  const rootEl = doc.createElement('div');
  rootEl.id = 'todos-board-wrap';
  rootEl.className = 'todos-board-wrap';
  const drawerEl = doc.createElement('div');
  drawerEl.id = 'todos-lanes-drawer';
  drawerEl.className = 'kanban-lanes-drawer';
  drawerEl.hidden = true;
  const jumpPillsEl = doc.createElement('div');
  jumpPillsEl.id = 'todos-jump-pills';
  jumpPillsEl.className = 'kanban-jump-pills';
  const boardEl = doc.createElement('div');
  boardEl.id = 'todos-board';
  boardEl.className = 'todos-board-track';
  boardEl.scrollWidth = 1200;
  boardEl.clientWidth = 360;
  boardEl._rect = { left: 0, right: 360, top: 0, bottom: 500, width: 360, height: 500 };

  rootEl.appendChild(drawerEl);
  rootEl.appendChild(jumpPillsEl);
  rootEl.appendChild(boardEl);
  doc.body.appendChild(rootEl);

  const calls = {
    addCard: [],
    updateCard: [],
    moveCard: [],
    deleteCard: [],
    configureBoard: [],
    toasts: [],
    interactionChanges: [],
    editorCalls: [],
  };

  const controller = boardApi.createKanbanBoard({
    rootEl,
    drawerEl,
    jumpPillsEl,
    boardEl,
    document: doc,
    window: win,
    helpers,
    openUrl: () => {},
    notesEditorFactory:
      options.notesEditorFactory ||
      ((editorOpts) => {
        const record = {
          opts: editorOpts,
          fallbackValueAtCreate: editorOpts.fallbackEl ? editorOpts.fallbackEl.value : undefined,
          setValues: [],
          value: editorOpts.fallbackEl ? editorOpts.fallbackEl.value : '',
          destroyed: false,
          focused: false,
        };
        calls.editorCalls.push(record);
        return {
          getValue: () => record.value,
          setValue: (val) => {
            record.setValues.push(val);
            record.value = val;
            if (editorOpts.fallbackEl) editorOpts.fallbackEl.value = val;
          },
          setDisabled: (d) => {
            if (editorOpts.fallbackEl) editorOpts.fallbackEl.disabled = Boolean(d);
          },
          isFocused: () => record.focused,
          focus: () => {
            record.focused = true;
          },
          destroy: () => {
            record.destroyed = true;
          },
        };
      }),
    onAddCard: async (...args) => {
      calls.addCard.push(args);
      if (options.onAddCard) return options.onAddCard(...args);
    },
    onUpdateCard: async (...args) => {
      calls.updateCard.push(args);
      if (options.onUpdateCard) return options.onUpdateCard(...args);
    },
    onMoveCard: async (...args) => {
      calls.moveCard.push(args);
      if (options.onMoveCard) return options.onMoveCard(...args);
    },
    onDeleteCard: async (...args) => {
      calls.deleteCard.push(args);
      if (options.onDeleteCard) return options.onDeleteCard(...args);
    },
    onConfigureBoard: async (...args) => {
      calls.configureBoard.push(args);
      if (options.onConfigureBoard) return options.onConfigureBoard(...args);
    },
    onToast: (msg) => calls.toasts.push(msg),
    onInteractionChange: (active) => calls.interactionChanges.push(active),
  });

  return {
    doc,
    win,
    rootEl,
    drawerEl,
    jumpPillsEl,
    boardEl,
    calls,
    controller,
    flushRaf() {
      const batch = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of batch) cb(16);
    },
    pendingRafCount() {
      return rafQueue.size;
    },
  };
}

function makeScratchpad(overrides = {}) {
  return {
    version: 1,
    displayName: 'Test Project',
    board: {
      mode: 'kanban',
      lanes: [
        { id: 'lane_todo', title: 'To Do', role: 'default' },
        { id: 'lane_in_progress', title: 'In Progress', role: 'active' },
        { id: 'lane_done', title: 'Done', role: 'done' },
      ],
    },
    todos: [
      {
        id: 't1',
        text: 'First card',
        description: '**Bold** `code` [link](https://example.com)',
        laneId: 'lane_todo',
        order: 0,
        done: false,
      },
      { id: 't2', text: 'Second card', laneId: 'lane_todo', order: 1, done: false },
      { id: 't3', text: 'Shipped item', laneId: 'lane_done', order: 0, done: true },
    ],
    ...overrides,
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

test('board.js contains no unsafe HTML sinks and exports AGYTodoBoard in split VM context', () => {
  const src = readFileSync(boardPath, 'utf8');
  assert.doesNotMatch(src, /\binnerHTML\b/);
  assert.doesNotMatch(src, /\bouterHTML\b/);
  assert.doesNotMatch(src, /\binsertAdjacentHTML\b/);
  assert.doesNotMatch(src, /\bdocument\.write\b/);

  const win = {};
  const sandbox = { window: win };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'public/board.js' });
  assert.equal(typeof sandbox.AGYTodoBoard?.createKanbanBoard, 'function');
  assert.equal(typeof win.AGYTodoBoard?.createKanbanBoard, 'function');

  const cjsMod = { exports: {} };
  vm.runInNewContext(
    src,
    { module: cjsMod, exports: cjsMod.exports, globalThis: {} },
    { filename: 'public/board.js' },
  );
  assert.equal(typeof cjsMod.exports.createKanbanBoard, 'function');
});

test('renders horizontal lanes, jump pills, role badges, empty states, and stripped card previews', () => {
  const h = createMockHarness();
  h.controller.render(makeScratchpad());

  const pills = h.jumpPillsEl.querySelectorAll('.kanban-jump-pill');
  assert.equal(pills.length, 3);
  assert.equal(pills[0].classList.contains('is-active'), true);
  assert.equal(pills[0].children[0].textContent, 'To Do');
  assert.equal(pills[0].querySelector('.kanban-lane-count').textContent, '2');
  assert.equal(pills[1].querySelector('.kanban-lane-count').textContent, '0');
  assert.equal(pills[2].querySelector('.kanban-lane-count').textContent, '1');

  const lanes = h.boardEl.querySelectorAll('.kanban-lane');
  assert.equal(lanes.length, 3);
  assert.equal(lanes[0].querySelector('.kanban-lane-role').textContent, 'Default');
  assert.equal(lanes[1].querySelector('.kanban-lane-role'), null);
  assert.equal(lanes[2].querySelector('.kanban-lane-role').textContent, 'Done');

  // Empty lane placeholder
  assert.ok(lanes[1].querySelector('.feed-empty'));
  assert.equal(lanes[0].querySelector('.feed-empty'), null);

  // Card content
  const cards = lanes[0].querySelectorAll('.kanban-card');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].querySelector('.kanban-card-title').textContent, 'First card');
  assert.equal(cards[0].querySelector('.kanban-card-desc').textContent, 'Bold code link');
  assert.equal(cards[1].querySelector('.kanban-card-desc'), null);

  const doneCard = lanes[2].querySelector('.kanban-card');
  assert.equal(doneCard.classList.contains('is-done'), true);

  // Jump pill click calls scrollIntoView with smooth behavior
  pills[1].click();
  assert.equal(pills[1].classList.contains('is-active'), true);
  assert.equal(pills[0].classList.contains('is-active'), false);
  assert.deepEqual(lanes[1].scrollIntoViewCalls[0], {
    behavior: 'smooth',
    block: 'nearest',
    inline: 'start',
  });

  // Lane select change moves card
  const laneSelect = cards[0].querySelector('.kanban-card-lane-select');
  laneSelect.value = 'lane_todo';
  laneSelect.dispatchEvent({ type: 'change', target: laneSelect });
  assert.equal(h.calls.moveCard.length, 0);
  laneSelect.value = 'lane_in_progress';
  laneSelect.dispatchEvent({ type: 'change', target: laneSelect });
  assert.deepEqual(h.calls.moveCard[0], ['t1', 'lane_in_progress']);
});

test('jump pill respects prefers-reduced-motion and falls back to scrollLeft when scrollIntoView absent', () => {
  const h = createMockHarness({ prefersReducedMotion: true });
  h.controller.render(makeScratchpad());

  const lanes = h.boardEl.querySelectorAll('.kanban-lane');
  const pills = h.jumpPillsEl.querySelectorAll('.kanban-jump-pill');

  pills[2].click();
  assert.equal(lanes[2].scrollIntoViewCalls[0].behavior, 'auto');

  lanes[1].scrollIntoView = undefined;
  lanes[1].offsetLeft = 284;
  pills[1].click();
  assert.equal(h.boardEl.scrollLeft, 284);
});

test('inline + Add card composer tracks interaction state, preserves input on reject, and closes on resolve/cancel', async () => {
  let rejectNext = true;
  const h = createMockHarness({
    onAddCard: async () => {
      if (rejectNext) throw new Error('Network down');
    },
  });
  h.controller.render(makeScratchpad());

  const todoLane = h.boardEl.querySelectorAll('.kanban-lane')[0];
  todoLane.querySelector('.kanban-add-btn').click();
  assert.equal(h.controller.isInteractionActive(), true);
  assert.deepEqual(h.calls.interactionChanges, [true]);

  const form = h.boardEl.querySelectorAll('.kanban-lane')[0].querySelector('.kanban-add-form');
  assert.ok(form);
  const titleInput = form.querySelector('input');
  const descInput = form.querySelector('textarea');
  titleInput.value = 'New card';
  descInput.value = 'Details here';

  form.dispatchEvent({ type: 'submit', target: form });
  await flushMicrotasks();

  // Rejected: composer stays open, values preserved, toast shown
  assert.equal(h.controller.isInteractionActive(), true);
  assert.ok(h.boardEl.querySelector('.kanban-add-form'));
  assert.equal(titleInput.value, 'New card');
  assert.equal(descInput.value, 'Details here');
  assert.deepEqual(h.calls.addCard[0], ['New card', 'Details here', 'lane_todo']);
  assert.deepEqual(h.calls.toasts, ['Network down']);

  // Now resolve
  rejectNext = false;
  form.dispatchEvent({ type: 'submit', target: form });
  await flushMicrotasks();
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.boardEl.querySelector('.kanban-add-form'), null);
  assert.deepEqual(h.calls.interactionChanges, [true, false]);

  // Cancel flow
  h.boardEl.querySelectorAll('.kanban-lane')[1].querySelector('.kanban-add-btn').click();
  assert.equal(h.controller.isInteractionActive(), true);
  const cancelBtn = h.boardEl
    .querySelectorAll('.kanban-lane')[1]
    .querySelector('.kanban-add-form')
    .querySelectorAll('button')
    .find((b) => b.textContent === 'Cancel');
  cancelBtn.click();
  assert.equal(h.controller.isInteractionActive(), false);
  assert.deepEqual(h.calls.interactionChanges, [true, false, true, false]);
});

test('drag-and-drop handles edge auto-scroll, drop indicators, post-removal index, and cleanup', async () => {
  const h = createMockHarness();
  h.controller.render(
    makeScratchpad({
      todos: [
        { id: 't1', text: 'One', laneId: 'lane_todo', order: 0, done: false },
        { id: 't2', text: 'Two', laneId: 'lane_todo', order: 1, done: false },
        { id: 't3', text: 'Three', laneId: 'lane_todo', order: 2, done: false },
        { id: 't4', text: 'Four', laneId: 'lane_in_progress', order: 0, done: false },
      ],
    }),
  );

  const lanes = h.boardEl.querySelectorAll('.kanban-lane');
  const todoCards = lanes[0].querySelectorAll('.kanban-card');
  const inProgCard = lanes[1].querySelectorAll('.kanban-card')[0];
  todoCards[0]._rect = { left: 10, right: 260, top: 0, bottom: 100, width: 250, height: 100 };
  todoCards[2]._rect = { left: 10, right: 260, top: 200, bottom: 300, width: 250, height: 100 };
  inProgCard._rect = { left: 280, right: 530, top: 0, bottom: 100, width: 250, height: 100 };

  const dataTransfer = {
    effectAllowed: '',
    dropEffect: '',
    store: new Map(),
    setData(k, v) {
      this.store.set(k, v);
    },
    getData(k) {
      return this.store.get(k) || '';
    },
  };

  // Drag t1 downward after t3 in same lane: remainingIds = [t2, t3] => after t3 => index 2
  todoCards[0].dispatchEvent({ type: 'dragstart', target: todoCards[0], dataTransfer });
  assert.equal(todoCards[0].classList.contains('kanban-card-dragging'), true);
  assert.equal(h.controller.isInteractionActive(), true);

  // Near right edge triggers coalesced drop indicator + auto-scroll loop
  todoCards[2].dispatchEvent({
    type: 'dragover',
    target: todoCards[2],
    clientX: 350,
    clientY: 280,
    dataTransfer,
  });
  assert.ok(h.pendingRafCount() > 0);
  h.flushRaf();
  assert.equal(lanes[0].classList.contains('kanban-drop-target'), true);
  assert.equal(todoCards[2].classList.contains('kanban-drop-after'), true);
  assert.ok(h.pendingRafCount() > 0);
  h.flushRaf();
  assert.equal(h.boardEl.scrollLeft, 14);

  // Drop after t3
  todoCards[2].dispatchEvent({
    type: 'drop',
    target: todoCards[2],
    clientX: 100,
    clientY: 280,
    dataTransfer,
  });
  await flushMicrotasks();
  assert.deepEqual(h.calls.moveCard[0], ['t1', 'lane_todo', 2]);
  assert.equal(lanes[0].classList.contains('kanban-drop-target'), false);
  assert.equal(todoCards[2].classList.contains('kanban-drop-after'), false);
  assert.equal(todoCards[0].classList.contains('kanban-card-dragging'), false);
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.pendingRafCount(), 0);

  // Cross-lane drop before t4
  todoCards[1].dispatchEvent({ type: 'dragstart', target: todoCards[1], dataTransfer });
  inProgCard.dispatchEvent({
    type: 'dragover',
    target: inProgCard,
    clientX: 10,
    clientY: 10,
    dataTransfer,
  });
  h.flushRaf();
  assert.equal(inProgCard.classList.contains('kanban-drop-before'), true);
  inProgCard.dispatchEvent({
    type: 'drop',
    target: inProgCard,
    clientX: 100,
    clientY: 10,
    dataTransfer,
  });
  await flushMicrotasks();
  assert.deepEqual(h.calls.moveCard[1], ['t2', 'lane_in_progress', 0]);

  // Empty lane drop appends
  todoCards[0].dispatchEvent({ type: 'dragstart', target: todoCards[0], dataTransfer });
  lanes[2].dispatchEvent({
    type: 'dragover',
    target: lanes[2],
    clientX: 180,
    clientY: 50,
    dataTransfer,
  });
  h.flushRaf();
  assert.equal(lanes[2].classList.contains('kanban-drop-target'), true);
  lanes[2].dispatchEvent({
    type: 'drop',
    target: lanes[2],
    clientX: 180,
    clientY: 50,
    dataTransfer,
  });
  await flushMicrotasks();
  assert.deepEqual(h.calls.moveCard[2], ['t1', 'lane_done', 0]);
});

test('edge auto-scroll falls back to setTimeout when requestAnimationFrame is unavailable', () => {
  const h = createMockHarness({ disableRaf: true });
  h.controller.render(makeScratchpad());
  const lanes = h.boardEl.querySelectorAll('.kanban-lane');
  const card = lanes[0].querySelectorAll('.kanban-card')[0];
  card.dispatchEvent({ type: 'dragstart', target: card });
  lanes[1].dispatchEvent({ type: 'dragover', target: lanes[1], clientX: 355, clientY: 50 });
  card.dispatchEvent({ type: 'dragend', target: card });
  assert.equal(h.controller.isInteractionActive(), false);
  h.controller.destroy();
});

test('lane manager drawer supports add, rename, reorder, done lane, delete, and focus tracking', async () => {
  const h = createMockHarness();
  h.controller.render(makeScratchpad());
  assert.equal(h.controller.isLanesDrawerOpen(), false);
  assert.equal(h.drawerEl.hidden, true);

  h.controller.toggleLanesDrawer();
  assert.equal(h.controller.isLanesDrawerOpen(), true);
  assert.equal(h.drawerEl.hidden, false);

  const rows = h.drawerEl.querySelectorAll('.kanban-lane-row');
  assert.equal(rows.length, 3);

  // Focus tracking
  const renameInput = rows[0].querySelector('.kanban-lane-rename-input');
  renameInput.dispatchEvent({ type: 'focus', target: renameInput });
  assert.equal(h.controller.isInteractionActive(), true);
  renameInput.value = 'Backlog';
  renameInput.dispatchEvent({ type: 'keydown', key: 'Enter', target: renameInput });
  await flushMicrotasks();
  assert.deepEqual(h.calls.configureBoard[0], [
    { renameLane: { lane: 'lane_todo', title: 'Backlog' } },
  ]);
  renameInput.dispatchEvent({ type: 'blur', target: renameInput });
  assert.equal(h.controller.isInteractionActive(), false);

  // Done lane radio
  const inProgRadio = rows[1].querySelector('.kanban-lane-done-label').querySelector('input');
  inProgRadio.checked = true;
  inProgRadio.dispatchEvent({ type: 'change', target: inProgRadio });
  await flushMicrotasks();
  assert.deepEqual(h.calls.configureBoard[1], [{ setDoneLane: 'lane_in_progress' }]);

  // Reorder arrows
  const actions0 = rows[0].querySelector('.kanban-lane-actions').querySelectorAll('button');
  assert.equal(actions0[0].disabled, true); // Move left disabled on first lane
  actions0[1].click(); // Move right
  await flushMicrotasks();
  assert.deepEqual(h.calls.configureBoard[2], [
    { reorderLanes: ['lane_in_progress', 'lane_todo', 'lane_done'] },
  ]);

  // Delete button
  actions0[2].click();
  await flushMicrotasks();
  assert.deepEqual(h.calls.configureBoard[3], [{ deleteLane: 'lane_todo' }]);

  // Add lane form
  const addForm = h.drawerEl.querySelector('.kanban-lane-add-form');
  const addInput = addForm.querySelector('input');
  addInput.value = 'QA';
  addForm.dispatchEvent({ type: 'submit', target: addForm });
  await flushMicrotasks();
  assert.deepEqual(h.calls.configureBoard[4], [{ addLane: 'QA' }]);
  assert.equal(addInput.value, '');

  // Single lane disables Delete
  h.controller.render(
    makeScratchpad({
      board: {
        mode: 'kanban',
        lanes: [{ id: 'only', title: 'Only', role: 'default' }],
      },
      todos: [],
    }),
  );
  const singleRowActions = h.drawerEl
    .querySelector('.kanban-lane-row')
    .querySelector('.kanban-lane-actions')
    .querySelectorAll('button');
  assert.equal(singleRowActions[2].disabled, true);
});

test('card detail modal mounts on body, initializes notesEditorFactory with storage:null, saves, deletes, closes on Escape, and restores focus', async () => {
  let rejectUpdate = true;
  const h = createMockHarness({
    onUpdateCard: async () => {
      if (rejectUpdate) throw new Error('Save failed');
    },
  });
  const pad = makeScratchpad();
  h.controller.render(pad);

  const firstCard = h.boardEl.querySelectorAll('.kanban-card')[0];
  const editBtn = firstCard
    .querySelector('.kanban-card-footer')
    .querySelectorAll('button')
    .find((b) => b.getAttribute('aria-label') === 'Edit card');
  editBtn.focus();
  editBtn.click();

  assert.equal(h.controller.isInteractionActive(), true);
  const backdrop = h.doc.body.querySelector('.kanban-modal-backdrop');
  assert.ok(backdrop);
  const modal = backdrop.querySelector('.kanban-modal');
  assert.equal(modal.getAttribute('role'), 'dialog');
  assert.equal(modal.getAttribute('aria-modal'), 'true');
  assert.ok(modal.getAttribute('aria-labelledby'));
  assert.ok(modal.querySelector('.kanban-modal-header'));
  assert.ok(modal.querySelector('.kanban-modal-body'));
  assert.ok(modal.querySelector('.kanban-modal-footer'));
  assert.ok(modal.querySelector('.kanban-modal-editor'));

  // notesEditorFactory exact contract
  const ed = h.calls.editorCalls[0];
  assert.ok(ed);
  assert.equal(ed.opts.storage, null);
  assert.equal(ed.opts.initialValue, pad.todos[0].description);
  assert.equal(ed.fallbackValueAtCreate, pad.todos[0].description);
  assert.deepEqual(ed.setValues, [pad.todos[0].description]);
  assert.equal(ed.opts.placeholderText, 'Add description (Markdown supported)…');
  assert.equal(ed.opts.ariaLabel, 'Card description');
  assert.equal(typeof ed.opts.openUrl, 'function');
  assert.ok(ed.opts.mountEl);
  assert.ok(ed.opts.fallbackEl);
  assert.ok(ed.opts.modeToggleEl);

  // Edit title, description, lane
  const titleInput = modal.querySelector('.kanban-modal-title-input');
  const laneSelect = modal.querySelector('.kanban-modal-lane-select');
  titleInput.value = 'Updated card';
  laneSelect.value = 'lane_in_progress';
  ed.value = 'Updated **markdown**';

  const footerBtns = modal.querySelector('.kanban-modal-footer').querySelectorAll('button');
  const saveBtn = footerBtns.find((b) => b.textContent === 'Save');
  assert.ok(footerBtns.find((b) => b.textContent === 'Delete'));

  // Rejected save keeps modal open + calls toast
  saveBtn.click();
  await flushMicrotasks();
  assert.ok(h.doc.body.querySelector('.kanban-modal-backdrop'));
  assert.deepEqual(h.calls.updateCard[0], [
    't1',
    { text: 'Updated card', description: 'Updated **markdown**', laneId: 'lane_in_progress' },
  ]);
  assert.deepEqual(h.calls.toasts, ['Save failed']);

  // Resolved save closes modal, destroys editor, restores focus
  rejectUpdate = false;
  saveBtn.click();
  await flushMicrotasks();
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(ed.destroyed, true);
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.doc.activeElement, editBtn);

  // Escape in capture phase closes modal and restores focus
  editBtn.click();
  const ed2 = h.calls.editorCalls[1];
  const escEv = h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.doc.body });
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(ed2.destroyed, true);
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.doc.activeElement, editBtn);

  // Delete inside modal closes modal
  editBtn.click();
  const ed3 = h.calls.editorCalls[2];
  const delBtn2 = h.doc.body
    .querySelector('.kanban-modal-footer')
    .querySelectorAll('button')
    .find((b) => b.textContent === 'Delete');
  delBtn2.click();
  await flushMicrotasks();
  assert.deepEqual(h.calls.deleteCard[0], ['t1']);
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(ed3.destroyed, true);
  assert.equal(h.controller.isInteractionActive(), false);
});

test('resetTransientState({ closeDrawer: true }) tears down modal, composer, drag, timer, and drawer', () => {
  const h = createMockHarness();
  const pad = makeScratchpad();
  h.controller.render(pad);

  h.controller.toggleLanesDrawer(true);
  h.boardEl.querySelectorAll('.kanban-lane')[0].querySelector('.kanban-add-btn').click();
  const activeLane0 = h.boardEl.querySelectorAll('.kanban-lane')[0];
  const card0 = activeLane0.querySelectorAll('.kanban-card')[0];
  card0.dispatchEvent({ type: 'dragstart', target: card0 });
  activeLane0.dispatchEvent({ type: 'dragover', target: activeLane0, clientX: 355, clientY: 20 });
  h.controller.openCardModal(pad.todos[0], pad.board);

  assert.equal(h.controller.isInteractionActive(), true);
  assert.equal(h.controller.isLanesDrawerOpen(), true);
  assert.ok(h.doc.body.querySelector('.kanban-modal-backdrop'));
  assert.ok(h.pendingRafCount() > 0);

  h.controller.resetTransientState({ closeDrawer: true });

  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.controller.isLanesDrawerOpen(), false);
  assert.equal(h.drawerEl.hidden, true);
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(h.calls.editorCalls[0].destroyed, true);
  assert.equal(h.boardEl.querySelector('.kanban-add-form'), null);
  assert.equal(h.pendingRafCount(), 0);
  assert.equal(h.calls.interactionChanges.at(-1), false);
});

test('XSS payloads in lane title, card title, and card description render as plain text', () => {
  const payload = '<img src=x onerror=alert(1)>';
  const h = createMockHarness();
  h.controller.render(
    makeScratchpad({
      board: {
        mode: 'kanban',
        lanes: [{ id: 'l1', title: payload, role: 'default' }],
      },
      todos: [
        { id: 't1', text: payload, description: payload, laneId: 'l1', order: 0, done: false },
      ],
    }),
  );

  assert.equal(h.boardEl.querySelector('.kanban-lane-title').textContent, payload);
  assert.equal(h.boardEl.querySelector('.kanban-card-title').textContent, payload);
  assert.equal(h.boardEl.querySelector('.kanban-card-desc').textContent, payload);
  assert.equal(h.boardEl.querySelector('img'), null);
});

test('clicking a kanban card body or title opens the detail modal while interactive controls and text selections do not', async () => {
  const h = createMockHarness();
  h.controller.render(makeScratchpad());

  const firstCard = h.boardEl.querySelectorAll('.kanban-card')[0];
  const titleEl = firstCard.querySelector('.kanban-card-title');
  const descEl = firstCard.querySelector('.kanban-card-desc');
  const selectEl = firstCard.querySelector('.kanban-card-lane-select');
  const deleteBtn = firstCard
    .querySelector('.kanban-card-footer')
    .querySelectorAll('button')
    .find((b) => b.getAttribute('aria-label') === 'Delete card');

  // Clicking card title opens the modal
  titleEl.click();
  assert.ok(h.doc.body.querySelector('.kanban-modal-backdrop'));
  assert.equal(h.doc.body.querySelector('.kanban-modal-title-input').value, 'First card');
  assert.equal(h.controller.isInteractionActive(), true);
  h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.doc.body });
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(h.doc.activeElement, firstCard);

  // Clicking card description opens the modal
  descEl.click();
  assert.ok(h.doc.body.querySelector('.kanban-modal-backdrop'));
  h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.doc.body });
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);

  // Clicking card container itself opens the modal
  firstCard.click();
  assert.ok(h.doc.body.querySelector('.kanban-modal-backdrop'));
  h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.doc.body });
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);

  // Clicking lane select or its option does NOT open the modal
  selectEl.click();
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  selectEl.children[0].click();
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);

  // Clicking Delete button deletes card and does NOT open the modal
  deleteBtn.click();
  await flushMicrotasks();
  assert.deepEqual(h.calls.deleteCard, [['t1']]);
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);

  // Non-empty text selection prevents card click from opening the modal
  h.win.getSelection = () => ({ toString: () => 'First' });
  titleEl.click();
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);

  // Empty selection allows opening again
  h.win.getSelection = () => ({ toString: () => '' });
  titleEl.click();
  assert.ok(h.doc.body.querySelector('.kanban-modal-backdrop'));
  h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.doc.body });

  // Lightweight mock DOM targets without .closest() still work cleanly
  const savedClosest = MockElement.prototype.closest;
  try {
    MockElement.prototype.closest = undefined;
    selectEl.click();
    assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
    deleteBtn.click();
    await flushMicrotasks();
    assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
    titleEl.click();
    assert.ok(h.doc.body.querySelector('.kanban-modal-backdrop'));
    h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.doc.body });
  } finally {
    MockElement.prototype.closest = savedClosest;
  }
});

test('modal mountEl includes notes-editor and survives throwing notesEditorFactory', () => {
  const h = createMockHarness({
    notesEditorFactory: () => {
      throw new Error('CM6 init failed');
    },
  });
  h.controller.render(makeScratchpad());

  const firstCard = h.boardEl.querySelectorAll('.kanban-card')[0];
  const editBtn = firstCard
    .querySelector('.kanban-card-footer')
    .querySelectorAll('button')
    .find((b) => b.getAttribute('aria-label') === 'Edit card');
  editBtn.focus();
  editBtn.click();

  const backdrop = h.doc.body.querySelector('.kanban-modal-backdrop');
  assert.ok(backdrop);
  const mountEl = backdrop.querySelector('.kanban-modal-editor');
  assert.ok(mountEl);
  assert.equal(mountEl.classList.contains('notes-editor'), true);
  assert.equal(mountEl.classList.contains('kanban-modal-editor'), true);

  const fallbackEl = backdrop.querySelector('.kanban-modal-fallback');
  assert.ok(fallbackEl);
  assert.equal(fallbackEl.hidden, false);
  assert.equal(fallbackEl.disabled, false);

  // Close via Escape
  const escEv = h.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: h.doc.body });
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.doc.activeElement, editBtn);

  // Close via Close button
  editBtn.click();
  const backdrop2 = h.doc.body.querySelector('.kanban-modal-backdrop');
  assert.ok(backdrop2);
  const closeBtn = backdrop2.querySelector('[aria-label="Close"]');
  closeBtn.click();
  assert.equal(h.doc.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(h.controller.isInteractionActive(), false);
});

test('toolkit button classes use btn/btn-xs/icon-btn without legacy sm class', () => {
  const h = createMockHarness();
  h.controller.render(makeScratchpad());

  // Card buttons
  const firstCard = h.boardEl.querySelectorAll('.kanban-card')[0];
  const cardBtns = firstCard.querySelector('.kanban-card-footer').querySelectorAll('button');
  const cardEdit = cardBtns.find((b) => b.textContent === 'Edit');
  const cardDelete = cardBtns.find((b) => b.textContent === 'Delete');
  for (const btn of [cardEdit, cardDelete]) {
    assert.equal(btn.classList.contains('btn'), true);
    assert.equal(btn.classList.contains('btn-ghost'), true);
    assert.equal(btn.classList.contains('btn-xs'), true);
    assert.equal(btn.classList.contains('sm'), false);
  }

  // Composer buttons
  h.boardEl.querySelectorAll('.kanban-lane')[0].querySelector('.kanban-add-btn').click();
  const composerBtns = h.boardEl
    .querySelectorAll('.kanban-lane')[0]
    .querySelector('.kanban-add-form')
    .querySelectorAll('button');
  const addCardBtn = composerBtns.find((b) => b.textContent === 'Add card');
  const cancelComposerBtn = composerBtns.find((b) => b.textContent === 'Cancel');
  assert.equal(addCardBtn.classList.contains('btn'), true);
  assert.equal(addCardBtn.classList.contains('btn-primary'), true);
  assert.equal(addCardBtn.classList.contains('btn-xs'), true);
  assert.equal(addCardBtn.classList.contains('sm'), false);
  assert.equal(cancelComposerBtn.classList.contains('btn'), true);
  assert.equal(cancelComposerBtn.classList.contains('btn-ghost'), true);
  assert.equal(cancelComposerBtn.classList.contains('btn-xs'), true);
  assert.equal(cancelComposerBtn.classList.contains('sm'), false);
  cancelComposerBtn.click();

  // Drawer buttons
  h.controller.toggleLanesDrawer(true);
  const firstRowActions = h.drawerEl
    .querySelector('.kanban-lane-row')
    .querySelector('.kanban-lane-actions')
    .querySelectorAll('button');
  assert.equal(firstRowActions[0].classList.contains('icon-btn'), true);
  assert.equal(firstRowActions[0].classList.contains('sm'), false);
  assert.equal(firstRowActions[1].classList.contains('icon-btn'), true);
  assert.equal(firstRowActions[1].classList.contains('sm'), false);
  assert.equal(firstRowActions[2].classList.contains('btn'), true);
  assert.equal(firstRowActions[2].classList.contains('btn-ghost'), true);
  assert.equal(firstRowActions[2].classList.contains('btn-xs'), true);
  assert.equal(firstRowActions[2].classList.contains('sm'), false);
  const addLaneBtn = h.drawerEl.querySelector('.kanban-lane-add-form').querySelector('button');
  assert.equal(addLaneBtn.classList.contains('btn'), true);
  assert.equal(addLaneBtn.classList.contains('btn-secondary'), true);
  assert.equal(addLaneBtn.classList.contains('btn-xs'), true);
  assert.equal(addLaneBtn.classList.contains('sm'), false);

  // Modal buttons
  h.boardEl.querySelectorAll('.kanban-card')[0].querySelector('[aria-label="Edit card"]').click();
  const modal = h.doc.body.querySelector('.kanban-modal');
  const modeToggleEl = modal.querySelector('.kanban-modal-mode-btn');
  const modalFooterBtns = modal.querySelector('.kanban-modal-footer').querySelectorAll('button');
  const modalDeleteBtn = modalFooterBtns.find((b) => b.textContent === 'Delete');
  const modalCancelBtn = modalFooterBtns.find((b) => b.textContent === 'Cancel');
  const modalSaveBtn = modalFooterBtns.find((b) => b.textContent === 'Save');
  for (const btn of [modeToggleEl, modalDeleteBtn, modalCancelBtn]) {
    assert.equal(btn.classList.contains('btn'), true);
    assert.equal(btn.classList.contains('btn-ghost'), true);
    assert.equal(btn.classList.contains('btn-xs'), true);
    assert.equal(btn.classList.contains('sm'), false);
  }
  assert.equal(modalDeleteBtn.classList.contains('kanban-modal-delete-btn'), true);
  assert.equal(modalSaveBtn.classList.contains('btn'), true);
  assert.equal(modalSaveBtn.classList.contains('btn-primary'), true);
  assert.equal(modalSaveBtn.classList.contains('btn-xs'), true);
  assert.equal(modalSaveBtn.classList.contains('sm'), false);
  h.controller.closeCardModal();
});

test('drag safety: mid-drag render ends drag, orphan drop is ignored, and window dragend clears activeDrag', () => {
  const h = createMockHarness();
  const pad = makeScratchpad();
  h.controller.render(pad);

  const lanes = h.boardEl.querySelectorAll('.kanban-lane');
  const card0 = lanes[0].querySelectorAll('.kanban-card')[0];

  // Orphan drop when activeDrag === null does not preventDefault or call onMoveCard
  const orphanDrop = lanes[1].dispatchEvent({ type: 'drop', target: lanes[1] });
  assert.equal(orphanDrop.defaultPrevented, false);
  assert.equal(h.calls.moveCard.length, 0);

  // Mid-drag render terminates activeDrag and stops auto-scroll rAF
  card0.dispatchEvent({ type: 'dragstart', target: card0 });
  lanes[0].dispatchEvent({ type: 'dragover', target: lanes[0], clientX: 355, clientY: 20 });
  assert.equal(h.controller.isInteractionActive(), true);
  assert.ok(h.pendingRafCount() > 0);

  h.controller.render(makeScratchpad());
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.pendingRafCount(), 0);

  // Window dragend fallback clears activeDrag if card dragend never fires
  const newCard0 = h.boardEl.querySelectorAll('.kanban-card')[0];
  newCard0.dispatchEvent({ type: 'dragstart', target: newCard0 });
  assert.equal(h.controller.isInteractionActive(), true);
  h.win.dispatchEvent({ type: 'dragend', target: h.win });
  assert.equal(h.controller.isInteractionActive(), false);
});

test('scroll preservation, card tabIndex, fresh todo lookup, omitted unchanged laneId, and re-rendered focus restoration', async () => {
  let h;
  h = createMockHarness({
    onUpdateCard: async () => {
      // Simulate host re-rendering board before save resolves, detaching original editBtn
      h.controller.render(
        makeScratchpad({
          todos: [
            {
              id: 't1',
              text: 'Fresh server title',
              description: 'Updated',
              laneId: 'lane_todo',
              order: 0,
              done: false,
            },
            { id: 't2', text: 'Second card', laneId: 'lane_todo', order: 1, done: false },
            { id: 't3', text: 'Shipped item', laneId: 'lane_done', order: 0, done: true },
          ],
        }),
      );
    },
  });
  const initialPad = makeScratchpad();
  h.controller.render(initialPad);

  // ScrollLeft is preserved across re-render
  h.boardEl.scrollLeft = 240;
  h.controller.render(initialPad);
  assert.equal(h.boardEl.scrollLeft, 240);

  const firstCard = h.boardEl.querySelectorAll('.kanban-card')[0];
  assert.equal(firstCard.tabIndex, -1);

  // Re-render with updated todo text before opening modal with stale todo reference
  h.controller.render(
    makeScratchpad({
      todos: [
        {
          id: 't1',
          text: 'Latest title',
          description: 'Latest desc',
          laneId: 'lane_todo',
          order: 0,
          done: false,
        },
      ],
    }),
  );

  const latestCard = h.boardEl.querySelectorAll('.kanban-card')[0];
  const editBtn = latestCard.querySelector('[aria-label="Edit card"]');
  editBtn.focus();
  h.controller.openCardModal(initialPad.todos[0], initialPad.board, editBtn);

  const modal = h.doc.body.querySelector('.kanban-modal');
  assert.equal(modal.querySelector('.kanban-modal-title-input').value, 'Latest title');
  assert.equal(h.calls.editorCalls[0].opts.initialValue, 'Latest desc');

  // Save without changing laneSelect omits laneId
  modal.querySelector('.kanban-modal-title-input').value = 'Renamed only';
  const saveBtn = modal
    .querySelector('.kanban-modal-footer')
    .querySelectorAll('button')
    .find((b) => b.textContent === 'Save');
  saveBtn.click();
  await flushMicrotasks();

  assert.deepEqual(h.calls.updateCard[0], [
    't1',
    { text: 'Renamed only', description: 'Latest desc' },
  ]);

  // Keyed reconciliation keeps editBtn connected and restores focus directly to it
  const rerenderedCard = h.boardEl.querySelectorAll('.kanban-card')[0];
  assert.equal(rerenderedCard, latestCard);
  assert.equal(editBtn.isConnected, true);
  assert.equal(h.doc.activeElement, editBtn);

  // When a trigger element is detached before modal close, focus falls back to the card element
  const detachedTrigger = h.doc.createElement('button');
  detachedTrigger.isConnected = false;
  h.controller.openCardModal(initialPad.todos[0], initialPad.board, detachedTrigger);
  h.controller.closeCardModal();
  assert.equal(h.doc.activeElement, rerenderedCard);
});

test('drawer polish: single-lane done radio disabled, rejected done radio reverts, rename blur/escape/no-double-commit, and focusedDrawerEl reset notifies false', async () => {
  const rejectDone = true;
  const h = createMockHarness({
    onConfigureBoard: async (cfg) => {
      if (rejectDone && cfg.setDoneLane) {
        throw new Error('Cannot set done lane');
      }
    },
  });
  h.controller.render(makeScratchpad());
  h.controller.toggleLanesDrawer(true);

  // Re-rendering an open drawer while a drawer input is focused preserves focus and keeps interaction active;
  // closing the drawer resets focusedDrawerEl and notifies interaction false.
  let rows = h.drawerEl.querySelectorAll('.kanban-lane-row');
  const rename0 = rows[0].querySelector('.kanban-lane-rename-input');
  rename0.dispatchEvent({ type: 'focus', target: rename0 });
  assert.equal(h.controller.isInteractionActive(), true);
  h.controller.render(makeScratchpad());
  assert.equal(h.controller.isInteractionActive(), true);
  assert.equal(
    h.doc.activeElement,
    h.drawerEl.querySelectorAll('.kanban-lane-row')[0].querySelector('.kanban-lane-rename-input'),
  );
  h.controller.toggleLanesDrawer(false);
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.calls.interactionChanges.at(-1), false);
  h.controller.toggleLanesDrawer(true);

  // Rejecting done radio re-syncs checked state back to previous done lane
  rows = h.drawerEl.querySelectorAll('.kanban-lane-row');
  const inProgRadio = rows[1].querySelector('.kanban-lane-done-label').querySelector('input');
  inProgRadio.checked = true;
  inProgRadio.dispatchEvent({ type: 'change', target: inProgRadio });
  await flushMicrotasks();
  const resyncedRows = h.drawerEl.querySelectorAll('.kanban-lane-row');
  assert.equal(
    resyncedRows[1].querySelector('.kanban-lane-done-label').querySelector('input').checked,
    false,
  );
  assert.equal(
    resyncedRows[2].querySelector('.kanban-lane-done-label').querySelector('input').checked,
    true,
  );

  // renameInput reverts on Escape without committing
  const renameEsc = resyncedRows[0].querySelector('.kanban-lane-rename-input');
  const countBeforeEsc = h.calls.configureBoard.length;
  renameEsc.value = 'Temp Name';
  renameEsc.dispatchEvent({ type: 'keydown', key: 'Escape', target: renameEsc });
  assert.equal(renameEsc.value, 'To Do');
  assert.equal(h.calls.configureBoard.length, countBeforeEsc);

  // renameInput commits once on blur when changed
  renameEsc.value = 'Committed On Blur';
  renameEsc.dispatchEvent({ type: 'blur', target: renameEsc });
  await flushMicrotasks();
  assert.equal(h.calls.configureBoard.length, countBeforeEsc + 1);
  assert.deepEqual(h.calls.configureBoard.at(-1), [
    { renameLane: { lane: 'lane_todo', title: 'Committed On Blur' } },
  ]);

  // Enter followed by blur does NOT double-commit
  renameEsc.value = 'Enter Then Blur';
  renameEsc.dispatchEvent({ type: 'keydown', key: 'Enter', target: renameEsc });
  renameEsc.dispatchEvent({ type: 'blur', target: renameEsc });
  await flushMicrotasks();
  assert.equal(h.calls.configureBoard.length, countBeforeEsc + 2);
  assert.deepEqual(h.calls.configureBoard.at(-1), [
    { renameLane: { lane: 'lane_todo', title: 'Enter Then Blur' } },
  ]);

  // Single lane disables doneRadio
  h.controller.render(
    makeScratchpad({
      board: { mode: 'kanban', lanes: [{ id: 'only', title: 'Only', role: 'default' }] },
      todos: [],
    }),
  );
  const singleDoneRadio = h.drawerEl
    .querySelector('.kanban-lane-row')
    .querySelector('.kanban-lane-done-label')
    .querySelector('input');
  assert.equal(singleDoneRadio.disabled, true);
});

test('destroy() with open composer does not trigger redundant board re-render and removes window dragend listener', () => {
  const h = createMockHarness();
  h.controller.render(makeScratchpad());

  // Open composer
  h.boardEl.querySelectorAll('.kanban-lane')[0].querySelector('.kanban-add-btn').click();
  assert.ok(h.boardEl.querySelector('.kanban-add-form'));

  let appendCalls = 0;
  const origAppend = h.boardEl.appendChild.bind(h.boardEl);
  h.boardEl.appendChild = (child) => {
    appendCalls += 1;
    return origAppend(child);
  };

  h.controller.destroy();
  assert.equal(appendCalls, 0);
  assert.equal((h.win._listeners.get('dragend:bub') || []).length, 0);
  assert.equal((h.win._listeners.get('resize:bub') || []).length, 0);
  for (const type of [
    'click',
    'change',
    'dragstart',
    'dragover',
    'dragleave',
    'drop',
    'dragend',
    'scroll',
  ]) {
    assert.equal((h.boardEl._listeners.get(`${type}:bub`) || []).length, 0);
  }
  assert.equal((h.jumpPillsEl._listeners.get('click:bub') || []).length, 0);
});

test('keyed reconciliation on 500-card board reuses 499 unchanged cards and skips redundant stripMarkdownPreview calls', () => {
  let stripCalls = 0;
  const spyHelpers = {
    ...helpers,
    stripMarkdownPreview(md) {
      stripCalls += 1;
      return helpers.stripMarkdownPreview(md);
    },
  };
  const h = createMockHarness();
  const lanes = [
    { id: 'l1', title: 'Backlog', role: 'default' },
    { id: 'l2', title: 'To Do', role: 'active' },
    { id: 'l3', title: 'In Progress', role: 'active' },
    { id: 'l4', title: 'Review', role: 'active' },
    { id: 'l5', title: 'QA', role: 'active' },
    { id: 'l6', title: 'Done', role: 'done' },
  ];
  const todos = [];
  for (let i = 0; i < 500; i += 1) {
    const lane = lanes[i % lanes.length];
    todos.push({
      id: `t_${i}`,
      text: `Card ${i}`,
      description: `**Desc** for card ${i}`,
      laneId: lane.id,
      order: Math.floor(i / lanes.length),
      done: lane.role === 'done',
    });
  }

  const controller = boardApi.createKanbanBoard({
    rootEl: h.rootEl,
    drawerEl: h.drawerEl,
    jumpPillsEl: h.jumpPillsEl,
    boardEl: h.boardEl,
    document: h.doc,
    window: h.win,
    helpers: spyHelpers,
  });

  let createdNodes = 0;
  const origCreateElement = h.doc.createElement;
  h.doc.createElement = (tag) => {
    createdNodes += 1;
    return origCreateElement(tag);
  };

  controller.render({ version: 1, displayName: 'Large', board: { mode: 'kanban', lanes }, todos });
  const initialCards = new Map(
    h.boardEl.querySelectorAll('.kanban-card').map((el) => [el.dataset.todoId, el]),
  );
  const initialLanes = new Map(
    h.boardEl.querySelectorAll('.kanban-lane').map((el) => [el.dataset.laneId, el]),
  );
  const initialPills = new Map(
    h.jumpPillsEl.querySelectorAll('.kanban-jump-pill').map((el) => [el.dataset.laneId, el]),
  );
  assert.equal(initialCards.size, 500);
  assert.equal(stripCalls, 500);

  // Edit 1 card title and description
  stripCalls = 0;
  createdNodes = 0;
  const updatedTodos = todos.map((t) =>
    t.id === 't_0' ? { ...t, text: 'Card 0 edited', description: '*Updated* preview' } : t,
  );
  controller.render({
    version: 1,
    displayName: 'Large',
    board: { mode: 'kanban', lanes },
    todos: updatedTodos,
  });

  assert.equal(createdNodes, 0);
  assert.equal(stripCalls, 1);
  const afterEditCards = h.boardEl.querySelectorAll('.kanban-card');
  assert.equal(afterEditCards.length, 500);
  for (const el of afterEditCards) {
    assert.equal(el, initialCards.get(el.dataset.todoId));
  }
  assert.equal(
    initialCards.get('t_0').querySelector('.kanban-card-title').textContent,
    'Card 0 edited',
  );
  assert.equal(
    initialCards.get('t_0').querySelector('.kanban-card-desc').textContent,
    'Updated preview',
  );
  for (const el of h.boardEl.querySelectorAll('.kanban-lane')) {
    assert.equal(el, initialLanes.get(el.dataset.laneId));
  }
  for (const el of h.jumpPillsEl.querySelectorAll('.kanban-jump-pill')) {
    assert.equal(el, initialPills.get(el.dataset.laneId));
  }

  // Move 1 card across lanes -> reuses card DOM node and updates counts without recreating nodes
  stripCalls = 0;
  createdNodes = 0;
  const movedTodos = updatedTodos.map((t) =>
    t.id === 't_0' ? { ...t, laneId: 'l2', order: 0 } : t,
  );
  controller.render({
    version: 1,
    displayName: 'Large',
    board: { mode: 'kanban', lanes },
    todos: movedTodos,
  });
  assert.equal(createdNodes, 0);
  assert.equal(stripCalls, 0);
  assert.equal(initialCards.get('t_0').dataset.laneId, 'l2');
  assert.equal(initialCards.get('t_0').querySelector('.kanban-card-lane-select').value, 'l2');
  assert.equal(initialLanes.get('l1').querySelector('.kanban-lane-count').textContent, '83');
  assert.equal(initialLanes.get('l2').querySelector('.kanban-lane-count').textContent, '85');

  // Renaming/adding/reordering lanes synchronizes <select> options on reused cards
  const renamedLanes = [
    { id: 'l2', title: 'Ready', role: 'default' },
    { id: 'l1', title: 'Icebox', role: 'active' },
    { id: 'l3', title: 'In Progress', role: 'active' },
    { id: 'l4', title: 'Review', role: 'active' },
    { id: 'l5', title: 'QA', role: 'active' },
    { id: 'l6', title: 'Shipped', role: 'done' },
  ];
  controller.render({
    version: 1,
    displayName: 'Large',
    board: { mode: 'kanban', lanes: renamedLanes },
    todos: movedTodos,
  });
  const reusedSelect = initialCards.get('t_0').querySelector('.kanban-card-lane-select');
  assert.deepEqual(
    reusedSelect.children.map((opt) => [opt.value, opt.textContent]),
    renamedLanes.map((l) => [l.id, l.title]),
  );
  assert.equal(reusedSelect.value, 'l2');
  controller.destroy();
  h.controller.destroy();
});

test('inline composer open, cancel, and submit avoid full board rebuilds', async () => {
  let pad = makeScratchpad();
  let renderCount = 0;
  let h;
  h = createMockHarness({
    onAddCard: async (text, description, laneId) => {
      pad = {
        ...pad,
        todos: [...pad.todos, { id: 't_added', text, description, laneId, order: 99, done: false }],
      };
      renderCount += 1;
      h.controller.render(pad);
    },
  });
  h.controller.render(pad);

  const initialLane0 = h.boardEl.querySelectorAll('.kanban-lane')[0];
  const initialCard0 = initialLane0.querySelectorAll('.kanban-card')[0];
  let createdTags = [];
  const origCreateElement = h.doc.createElement;
  h.doc.createElement = (tag) => {
    createdTags.push(tag);
    return origCreateElement(tag);
  };

  // Opening composer touches only target lane footer (no section/card nodes created)
  initialLane0.querySelector('.kanban-add-btn').click();
  assert.equal(createdTags.includes('section'), false);
  assert.equal(createdTags.includes('select'), false);
  assert.equal(h.boardEl.querySelectorAll('.kanban-lane')[0], initialLane0);
  assert.equal(h.boardEl.querySelectorAll('.kanban-card')[0], initialCard0);
  assert.equal(h.doc.activeElement, initialLane0.querySelector('.kanban-add-form').firstChild);

  // Canceling composer swaps only target lane footer back to button
  createdTags = [];
  const cancelBtn = initialLane0
    .querySelector('.kanban-add-form')
    .querySelectorAll('button')
    .find((b) => b.textContent === 'Cancel');
  cancelBtn.click();
  assert.deepEqual(createdTags, ['button']);
  assert.equal(h.boardEl.querySelectorAll('.kanban-card')[0], initialCard0);

  // Submitting composer runs a single reconciliation pass and closes composer locally
  initialLane0.querySelector('.kanban-add-btn').click();
  const form = initialLane0.querySelector('.kanban-add-form');
  form.querySelector('input').value = 'Single pass card';
  form.querySelector('textarea').value = '**Details**';
  createdTags = [];
  form.dispatchEvent({ type: 'submit', target: form });
  await flushMicrotasks();

  assert.equal(renderCount, 1);
  assert.equal(h.boardEl.querySelector('.kanban-add-form'), null);
  assert.equal(h.boardEl.querySelectorAll('.kanban-lane')[0], initialLane0);
  assert.equal(h.boardEl.querySelectorAll('.kanban-card')[0], initialCard0);
  assert.equal(createdTags.includes('section'), false);
  assert.equal(
    h.boardEl.querySelectorAll('.kanban-card').some((c) => c.dataset.todoId === 't_added'),
    true,
  );
});

test('120 simulated dragover events cache board rect and matchMedia with zero reflow interleavings and invalidate on scroll/resize', () => {
  const h = createMockHarness();
  h.controller.render(
    makeScratchpad({
      todos: [
        { id: 't1', text: 'One', laneId: 'lane_todo', order: 0, done: false },
        { id: 't2', text: 'Two', laneId: 'lane_todo', order: 1, done: false },
        { id: 't3', text: 'Three', laneId: 'lane_todo', order: 2, done: false },
      ],
    }),
  );

  let boardRectReads = 0;
  let matchMediaReads = 0;
  let reflowInterleavings = 0;
  let layoutDirty = false;

  const origBoardRect = h.boardEl.getBoundingClientRect.bind(h.boardEl);
  h.boardEl.getBoundingClientRect = () => {
    if (layoutDirty) {
      reflowInterleavings += 1;
      layoutDirty = false;
    }
    boardRectReads += 1;
    return origBoardRect();
  };

  const origMatchMedia = h.win.matchMedia;
  h.win.matchMedia = (q) => {
    matchMediaReads += 1;
    return origMatchMedia(q);
  };

  const cards = h.boardEl.querySelectorAll('.kanban-card');
  const lanes = h.boardEl.querySelectorAll('.kanban-lane');
  for (const el of [...cards, ...lanes]) {
    const origWrite = el.classList._write.bind(el.classList);
    el.classList._write = () => {
      origWrite();
      layoutDirty = true;
    };
  }
  cards[1]._rect = { left: 10, right: 260, top: 100, bottom: 200, width: 250, height: 100 };
  cards[2]._rect = { left: 10, right: 260, top: 200, bottom: 300, width: 250, height: 100 };

  cards[0].dispatchEvent({ type: 'dragstart', target: cards[0] });
  layoutDirty = false;
  for (let i = 0; i < 120; i += 1) {
    const targetCard = i % 2 === 0 ? cards[1] : cards[2];
    targetCard.dispatchEvent({
      type: 'dragover',
      target: targetCard,
      clientX: 350,
      clientY: i % 2 === 0 ? 120 : 280,
    });
  }
  h.flushRaf();

  assert.equal(boardRectReads, 1);
  assert.equal(matchMediaReads, 1);
  assert.equal(reflowInterleavings, 0);

  // Scroll invalidates board rect cache -> triggers 1 re-read on next dragover frame
  layoutDirty = false;
  h.boardEl.dispatchEvent({ type: 'scroll', target: h.boardEl });
  cards[1].dispatchEvent({ type: 'dragover', target: cards[1], clientX: 180, clientY: 180 });
  h.flushRaf();
  assert.equal(boardRectReads, 2);
  assert.equal(matchMediaReads, 1);

  // Window resize invalidates board rect cache -> triggers 1 re-read on next dragover frame
  layoutDirty = false;
  h.win.dispatchEvent({ type: 'resize', target: h.win });
  cards[2].dispatchEvent({ type: 'dragover', target: cards[2], clientX: 180, clientY: 220 });
  h.flushRaf();
  assert.equal(boardRectReads, 3);
  assert.equal(matchMediaReads, 1);

  cards[0].dispatchEvent({ type: 'dragend', target: cards[0] });
});

test('openCardModal sets initial focus, traps Tab/Shift+Tab, and holds focus on modalEl while busy', async () => {
  let resolveUpdate = null;
  const h = createMockHarness({
    onUpdateCard: () =>
      new Promise((resolve) => {
        resolveUpdate = resolve;
      }),
  });
  const scratchpad = makeScratchpad();
  h.controller.render(scratchpad);

  const card = h.boardEl.querySelector('.kanban-card');
  card.focus();
  card.click();

  const modalEl = h.doc.body.querySelector('.kanban-modal');
  assert.ok(modalEl, 'Expected card modal to be mounted');
  assert.equal(modalEl.getAttribute('tabindex'), '-1');

  const titleInput = modalEl.querySelector('.kanban-modal-title-input');
  assert.equal(h.doc.activeElement, titleInput, 'Expected titleInput to receive initial focus');

  const focusables = helpers.getFocusableElements(modalEl);
  assert.ok(focusables.length >= 2, 'Expected multiple focusable controls inside card modal');
  const firstEl = focusables[0];
  const lastEl = focusables[focusables.length - 1];

  // Tab from last focusable wraps to first
  lastEl.focus();
  const forwardWrap = h.doc.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: false });
  assert.equal(forwardWrap.defaultPrevented, true);
  assert.equal(forwardWrap.propagationStopped, true);
  assert.equal(h.doc.activeElement, firstEl);

  // Shift+Tab from first focusable wraps to last
  firstEl.focus();
  const backwardWrap = h.doc.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true });
  assert.equal(backwardWrap.defaultPrevented, true);
  assert.equal(backwardWrap.propagationStopped, true);
  assert.equal(h.doc.activeElement, lastEl);

  // Trigger Save so setModalBusy(true) disables all controls
  const saveBtn = lastEl;
  saveBtn.click();
  assert.equal(titleInput.disabled, true);
  assert.equal(saveBtn.disabled, true);
  assert.deepEqual(helpers.getFocusableElements(modalEl), []);

  // While busy, Tab and Shift+Tab must not escape and must hold focus on modalEl
  const busyTab = h.doc.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: false });
  assert.equal(busyTab.defaultPrevented, true);
  assert.equal(busyTab.propagationStopped, true);
  assert.equal(h.doc.activeElement, modalEl);

  const busyShiftTab = h.doc.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true });
  assert.equal(busyShiftTab.defaultPrevented, true);
  assert.equal(busyShiftTab.propagationStopped, true);
  assert.equal(h.doc.activeElement, modalEl);

  // Complete save and ensure modal closes cleanly
  resolveUpdate();
  await flushMicrotasks();
  assert.equal(h.doc.body.querySelector('.kanban-modal'), null);
});

test('lanes drawer tracks delegated focus for all controls and restores focus across render, reorder, and delete', () => {
  const h = createMockHarness();
  const initialLanes = [
    { id: 'lane_todo', title: 'To Do', role: 'default' },
    { id: 'lane_in_progress', title: 'In Progress', role: 'active' },
    { id: 'lane_done', title: 'Done', role: 'done' },
  ];
  const pad = makeScratchpad({ board: { mode: 'kanban', lanes: initialLanes } });
  h.controller.render(pad);
  h.controller.toggleLanesDrawer(true);

  const getRow = (laneId) =>
    h.drawerEl
      .querySelectorAll('.kanban-lane-row')
      .find((row) => row.getAttribute('data-lane-id') === laneId);

  // Verify data-drawer-role attributes on all interactive drawer controls
  const todoRow = getRow('lane_todo');
  assert.ok(todoRow.querySelector('[data-drawer-role="rename"]'));
  assert.ok(todoRow.querySelector('[data-drawer-role="done"]'));
  assert.ok(todoRow.querySelector('[data-drawer-role="move-left"]'));
  assert.ok(todoRow.querySelector('[data-drawer-role="move-right"]'));
  assert.ok(todoRow.querySelector('[data-drawer-role="delete"]'));
  assert.ok(h.drawerEl.querySelector('[data-drawer-role="add-input"]'));
  assert.ok(h.drawerEl.querySelector('[data-drawer-role="add-submit"]'));

  // 1. Delegated focusin on done radio activates interaction and survives render()
  const doneRadio = getRow('lane_in_progress').querySelector('[data-drawer-role="done"]');
  doneRadio.focus();
  doneRadio.dispatchEvent({ type: 'focusin', target: doneRadio });
  assert.equal(h.controller.isInteractionActive(), true);

  h.controller.render(pad);
  const rebuiltDoneRadio = getRow('lane_in_progress').querySelector('[data-drawer-role="done"]');
  assert.notEqual(rebuiltDoneRadio, doneRadio);
  assert.equal(h.doc.activeElement, rebuiltDoneRadio);
  assert.equal(h.controller.isInteractionActive(), true);

  // 2. Rename input preserves text selection range across render()
  const renameInput = getRow('lane_todo').querySelector('[data-drawer-role="rename"]');
  renameInput.selectionStart = 1;
  renameInput.selectionEnd = 4;
  renameInput.selectionDirection = 'forward';
  renameInput.focus();
  renameInput.dispatchEvent({ type: 'focusin', target: renameInput });

  const selectionCalls = [];
  const origCreateElement = h.doc.createElement;
  h.doc.createElement = (tag) => {
    const el = origCreateElement(tag);
    if (tag === 'input') {
      el.setSelectionRange = (start, end, dir) => {
        selectionCalls.push({ el, start, end, dir });
      };
    }
    return el;
  };
  h.controller.render(pad);
  h.doc.createElement = origCreateElement;
  const rebuiltRename = getRow('lane_todo').querySelector('[data-drawer-role="rename"]');
  assert.equal(h.doc.activeElement, rebuiltRename);
  assert.equal(selectionCalls.length, 1);
  assert.equal(selectionCalls[0].el, rebuiltRename);
  assert.equal(selectionCalls[0].start, 1);
  assert.equal(selectionCalls[0].end, 4);
  assert.equal(selectionCalls[0].dir, 'forward');

  // 3. Reorder disabling move-left falls back to move-right
  const midMoveLeft = getRow('lane_in_progress').querySelector('[data-drawer-role="move-left"]');
  midMoveLeft.focus();
  midMoveLeft.dispatchEvent({ type: 'focusin', target: midMoveLeft });
  const movedLeftPad = makeScratchpad({
    board: {
      mode: 'kanban',
      lanes: [initialLanes[1], initialLanes[0], initialLanes[2]],
    },
  });
  h.controller.render(movedLeftPad);
  const afterLeftRow = getRow('lane_in_progress');
  assert.equal(afterLeftRow.querySelector('[data-drawer-role="move-left"]').disabled, true);
  assert.equal(h.doc.activeElement, afterLeftRow.querySelector('[data-drawer-role="move-right"]'));

  // 4. Reorder disabling move-right falls back to move-left
  const todoMoveRight = getRow('lane_todo').querySelector('[data-drawer-role="move-right"]');
  todoMoveRight.focus();
  todoMoveRight.dispatchEvent({ type: 'focusin', target: todoMoveRight });
  const movedRightPad = makeScratchpad({
    board: {
      mode: 'kanban',
      lanes: [initialLanes[1], initialLanes[2], initialLanes[0]],
    },
  });
  h.controller.render(movedRightPad);
  const afterRightRow = getRow('lane_todo');
  assert.equal(afterRightRow.querySelector('[data-drawer-role="move-right"]').disabled, true);
  assert.equal(h.doc.activeElement, afterRightRow.querySelector('[data-drawer-role="move-left"]'));

  // 5. Deleting a lane falls back to next remaining row's delete button, then add-input when 1 lane remains
  const midDeleteBtn = getRow('lane_done').querySelector('[data-drawer-role="delete"]');
  midDeleteBtn.focus();
  midDeleteBtn.dispatchEvent({ type: 'focusin', target: midDeleteBtn });
  const twoLanesPad = makeScratchpad({
    board: {
      mode: 'kanban',
      lanes: [initialLanes[1], initialLanes[0]],
    },
  });
  h.controller.render(twoLanesPad);
  assert.equal(
    h.doc.activeElement,
    getRow('lane_todo').querySelector('[data-drawer-role="delete"]'),
  );

  const oneLanePad = makeScratchpad({
    board: {
      mode: 'kanban',
      lanes: [initialLanes[1]],
    },
  });
  h.controller.render(oneLanePad);
  assert.equal(h.doc.activeElement, h.drawerEl.querySelector('[data-drawer-role="add-input"]'));

  // 6. Moving focus inside drawer keeps interaction active; focusout outside clears it
  const addSubmit = h.drawerEl.querySelector('[data-drawer-role="add-submit"]');
  const addInput = h.drawerEl.querySelector('[data-drawer-role="add-input"]');
  addSubmit.focus();
  addSubmit.dispatchEvent({ type: 'focusin', target: addSubmit });
  assert.equal(h.controller.isInteractionActive(), true);

  addSubmit.dispatchEvent({ type: 'focusout', target: addSubmit, relatedTarget: addInput });
  assert.equal(h.controller.isInteractionActive(), true);

  addInput.dispatchEvent({ type: 'focusout', target: addInput, relatedTarget: h.boardEl });
  assert.equal(h.controller.isInteractionActive(), false);

  // 7. destroy() removes drawer focus listeners
  h.controller.destroy();
  addSubmit.dispatchEvent({ type: 'focusin', target: addSubmit });
  assert.equal(h.controller.isInteractionActive(), false);
});

test('add-card composer dismisses on Escape, suppresses Escape while submitting, restores focus on Cancel/Escape, and avoids stealing focus on programmatic close', async () => {
  let resolveAdd = null;
  const h = createMockHarness({
    onAddCard: () =>
      new Promise((resolve) => {
        resolveAdd = resolve;
      }),
  });
  const pad = makeScratchpad();
  h.controller.render(pad);

  const lane0 = h.boardEl.querySelectorAll('.kanban-lane')[0];

  // 1. Escape dismisses composer, stops propagation, and restores focus to + Add card
  lane0.querySelector('.kanban-add-btn').click();
  const form1 = lane0.querySelector('.kanban-add-form');
  assert.ok(form1);
  const titleInput1 = form1.querySelector('input');
  assert.equal(h.doc.activeElement, titleInput1);

  let boardSawEscape = false;
  h.boardEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') boardSawEscape = true;
  });
  const escEv = titleInput1.dispatchEvent({ type: 'keydown', key: 'Escape', target: titleInput1 });
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(escEv.propagationStopped, true);
  assert.equal(boardSawEscape, false);
  assert.equal(lane0.querySelector('.kanban-add-form'), null);
  assert.equal(h.controller.isInteractionActive(), false);
  assert.equal(h.doc.activeElement, lane0.querySelector('.kanban-add-btn'));

  // 2. Cancel click restores focus to + Add card
  lane0.querySelector('.kanban-add-btn').click();
  const cancelBtn = lane0
    .querySelector('.kanban-add-form')
    .querySelectorAll('button')
    .find((b) => b.textContent === 'Cancel');
  cancelBtn.click();
  assert.equal(lane0.querySelector('.kanban-add-form'), null);
  assert.equal(h.doc.activeElement, lane0.querySelector('.kanban-add-btn'));

  // 3. Busy-state Escape is suppressed while onAddCard is in flight
  lane0.querySelector('.kanban-add-btn').click();
  const form2 = lane0.querySelector('.kanban-add-form');
  form2.querySelector('input').value = 'In-flight card';
  form2.dispatchEvent({ type: 'submit', target: form2 });
  const busyEsc = form2.dispatchEvent({ type: 'keydown', key: 'Escape', target: form2 });
  assert.equal(busyEsc.defaultPrevented, false);
  assert.ok(lane0.querySelector('.kanban-add-form'), 'Composer must stay open while submitting');

  resolveAdd();
  await flushMicrotasks();
  assert.equal(lane0.querySelector('.kanban-add-form'), null);

  // 4. resetTransientState() does NOT move focus to + Add card
  lane0.querySelector('.kanban-add-btn').click();
  h.boardEl.focus();
  h.controller.resetTransientState();
  assert.equal(lane0.querySelector('.kanban-add-form'), null);
  assert.equal(h.doc.activeElement, h.boardEl);

  // 5. Background refresh removing the lane does NOT move focus to + Add card
  const lane1 = h.boardEl.querySelectorAll('.kanban-lane')[1];
  lane1.querySelector('.kanban-add-btn').click();
  h.boardEl.focus();
  h.controller.render(
    makeScratchpad({
      board: {
        mode: 'kanban',
        lanes: [
          { id: 'lane_todo', title: 'To Do', role: 'default' },
          { id: 'lane_done', title: 'Done', role: 'done' },
        ],
      },
    }),
  );
  assert.equal(h.boardEl.querySelector('.kanban-add-form'), null);
  assert.equal(h.doc.activeElement, h.boardEl);
});
