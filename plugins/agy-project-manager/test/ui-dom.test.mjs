import assert from 'node:assert/strict';
import test from 'node:test';

class FakeClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }

  _syncFromString(value) {
    this._set = new Set(
      String(value || '')
        .split(/\s+/)
        .filter(Boolean),
    );
  }

  _toString() {
    return Array.from(this._set).join(' ');
  }

  add(...tokens) {
    for (const token of tokens) {
      if (token) this._set.add(token);
    }
  }

  remove(...tokens) {
    for (const token of tokens) {
      this._set.delete(token);
    }
  }

  toggle(token, force) {
    if (force === undefined) {
      if (this._set.has(token)) {
        this._set.delete(token);
        return false;
      }
      this._set.add(token);
      return true;
    }
    if (force) {
      this._set.add(token);
      return true;
    }
    this._set.delete(token);
    return false;
  }

  contains(token) {
    return this._set.has(token);
  }
}

class FakeNode {
  constructor(doc, nodeType) {
    this.ownerDocument = doc;
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx !== -1) this.parentNode.childNodes.splice(idx, 1);
    if (
      this.ownerDocument.activeElement &&
      (this.ownerDocument.activeElement === this || this.contains(this.ownerDocument.activeElement))
    ) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.parentNode = null;
  }

  contains(target) {
    if (!target) return false;
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeTextNode extends FakeNode {
  constructor(doc, text) {
    super(doc, 3);
    this.textContent = String(text);
  }
}

class FakeElement extends FakeNode {
  constructor(doc, tagName) {
    super(doc, 1);
    this.tagName = String(tagName).toUpperCase();
    this.attributes = new Map();
    this.classList = new FakeClassList(this);
    this.listeners = new Map();
    this.style = {
      setProperty() {},
      removeProperty() {},
    };
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this._textContent = '';
    this.replaceChildrenCount = 0;
    this.scrolledIntoView = 0;
  }

  get id() {
    return this.attributes.get('id') || '';
  }

  set id(val) {
    if (val) this.attributes.set('id', String(val));
    else this.attributes.delete('id');
  }

  get className() {
    return this.classList._toString();
  }

  set className(val) {
    this.classList._syncFromString(val);
  }

  get textContent() {
    if (this.childNodes.length === 0) return this._textContent;
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    this.childNodes = [];
    this._textContent = String(val ?? '');
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  setAttribute(name, value) {
    if (name === 'class') {
      this.className = value;
      return;
    }
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    if (name === 'class') return this.className;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }

  dispatchEvent(event) {
    const ev = {
      bubbles: false,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      ...event,
      target: event.target ?? this,
      currentTarget: this,
    };
    const list = this.listeners.get(ev.type) || [];
    for (const fn of [...list]) {
      fn.call(this, ev);
    }
    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.focus();
    if (this.tagName === 'INPUT' && this.getAttribute('type') === 'checkbox') {
      this.checked = !this.checked;
      this.dispatchEvent({ type: 'change' });
    }
    this.dispatchEvent({ type: 'click' });
  }

  focus() {
    if (this.isConnected) {
      this.ownerDocument.activeElement = this;
    }
  }

  scrollIntoView() {
    this.scrolledIntoView += 1;
  }

  getBoundingClientRect() {
    return { width: 1280, height: 800, top: 0, left: 0, right: 1280, bottom: 800 };
  }

  get scrollWidth() {
    return 1280;
  }

  get scrollHeight() {
    return 800;
  }

  replaceChildren(...nodes) {
    this.replaceChildrenCount += 1;
    for (const child of [...this.childNodes]) {
      child.remove();
    }
    this._textContent = '';
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      this.appendChild(
        typeof node === 'string' ? new FakeTextNode(this.ownerDocument, node) : node,
      );
    }
  }

  _matchesSimple(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1);
      const eqIdx = inner.indexOf('=');
      if (eqIdx === -1) return this.attributes.has(inner);
      const name = inner.slice(0, eqIdx).trim();
      const rawVal = inner.slice(eqIdx + 1).trim();
      const val =
        (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ? rawVal.slice(1, -1)
          : rawVal;
      return this.getAttribute(name) === val;
    }
    return this.tagName === selector.toUpperCase();
  }

  matches(selector) {
    return String(selector)
      .split(',')
      .some((part) => this._matchesSimple(part.trim()));
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const groups = String(selector)
      .split(',')
      .map((g) => g.trim().split(/\s+/).filter(Boolean))
      .filter((parts) => parts.length > 0);
    const results = [];
    const walk = (node, ancestors) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        const chain = [...ancestors, child];
        if (groups.some((parts) => matchesChain(chain, parts))) {
          results.push(child);
        }
        walk(child, chain);
      }
    };
    walk(this, []);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesChain(chain, parts) {
  let partIdx = parts.length - 1;
  if (!chain[chain.length - 1]._matchesSimple(parts[partIdx])) return false;
  partIdx -= 1;
  for (let i = chain.length - 2; i >= 0 && partIdx >= 0; i -= 1) {
    if (chain[i]._matchesSimple(parts[partIdx])) {
      partIdx -= 1;
    }
  }
  return partIdx < 0;
}

function createFakeDomHarness(initialState) {
  let currentState = structuredClone(initialState);
  let createElementCount = 0;
  let nextRafId = 1;
  let holdNextGetState = false;
  let heldGetStateId = null;
  const rafQueue = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  const doc = {
    documentElement: null,
    head: null,
    body: null,
    activeElement: null,
    createElement(tag) {
      createElementCount += 1;
      return new FakeElement(doc, tag);
    },
    createTextNode(text) {
      return new FakeTextNode(doc, text);
    },
    getElementById(id) {
      return doc.body.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      const ev = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...event,
      };
      for (const fn of [...(docListeners.get(ev.type) || [])]) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    },
  };

  doc.documentElement = new FakeElement(doc, 'html');
  doc.head = new FakeElement(doc, 'head');
  doc.body = new FakeElement(doc, 'body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;

  const requiredIds = [
    ['div', 'summary-pills'],
    ['button', 'cruft-jump-btn'],
    ['span', 'cruft-badge-count'],
    ['button', 'refresh-btn'],
    ['input', 'filter-input'],
    ['button', 'filter-clear-btn'],
    ['button', 'toggle-hide-no-cleanup'],
    ['button', 'toggle-hide-no-conversations'],
    ['select', 'sort-select'],
    ['section', 'banners-region'],
    ['div', 'toast-region'],
    ['section', 'content-region'],
    ['div', 'confirm-modal'],
    ['div', 'modal-panel'],
  ];

  for (const [tag, id] of requiredIds) {
    const el = new FakeElement(doc, tag);
    el.id = id;
    if (id === 'filter-clear-btn' || id === 'confirm-modal') {
      el.classList.add('hidden');
    }
    if (id === 'modal-panel') {
      doc.getElementById('confirm-modal').appendChild(el);
    } else {
      doc.body.appendChild(el);
    }
  }

  const win = {
    document: doc,
    parent: null,
    matchMedia: () => ({ matches: true }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    postMessage(data) {
      queueMicrotask(() => {
        for (const fn of [...(winListeners.get('message') || [])]) {
          fn({ data, source: win.parent });
        }
      });
    },
  };

  win.parent = {
    postMessage(msg) {
      if (msg?.jsonrpc !== '2.0') return;
      if (msg.method === 'ui/initialize') {
        win.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'test-host', version: '1.0' },
            hostCapabilities: {},
            hostContext: { theme: 'light', styles: { variables: {} } },
          },
        });
      } else if (msg.method === 'ui/notifications/initialized') {
        win.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: {
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: {
              summary: structuredClone(currentState.summary),
              projectFilter: null,
              initialState: structuredClone(currentState),
            },
          },
        });
      } else if (msg.method === 'tools/call' && msg.params?.name === 'app_get_state') {
        if (holdNextGetState) {
          holdNextGetState = false;
          heldGetStateId = msg.id;
          return;
        }
        win.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: false,
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: structuredClone(currentState),
          },
        });
      }
    },
  };

  const raf = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelRaf = (id) => {
    rafQueue.delete(id);
  };
  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(performance.now());
    }
  };

  const clearRafQueue = () => {
    rafQueue.clear();
  };

  return {
    doc,
    win,
    raf,
    cancelRaf,
    flushRaf,
    clearRafQueue,
    pendingRafCount: () => rafQueue.size,
    getCreateElementCount: () => createElementCount,
    resetCreateElementCount: () => {
      createElementCount = 0;
    },
    setState(next) {
      currentState = structuredClone(next);
    },
    holdNextGetState() {
      holdNextGetState = true;
    },
    rejectHeldGetState(message = 'Cancelled') {
      if (heldGetStateId === null) return;
      const id = heldGetStateId;
      heldGetStateId = null;
      win.postMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message },
      });
    },
  };
}

function makeFixtureState() {
  return {
    projects: [
      {
        id: 'p1',
        name: 'Alpha App',
        mtimeMs: 1000,
        lastUpdatedMs: 2000,
        lastPromptedMs: 1500,
        hasCleanup: true,
        environments: [
          {
            id: 'e1',
            name: 'clean-env',
            state: 'clean',
            requiresForce: false,
            worktrees: [
              {
                branch: 'feat/clean',
                path: '/tmp/wt/p1/e1',
                folderUri: 'file:///tmp/wt/p1/e1',
                state: 'clean',
                exists: true,
                inContainment: true,
                parentRepoPath: '/tmp/repos/p1',
                isDetached: false,
                isProtectedBranch: false,
              },
            ],
          },
          {
            id: 'e2',
            name: 'clean-env-2',
            state: 'clean',
            requiresForce: false,
            worktrees: [
              {
                branch: 'feat/clean-2',
                path: '/tmp/wt/p1/e2',
                folderUri: 'file:///tmp/wt/p1/e2',
                state: 'clean',
                exists: true,
                inContainment: true,
                parentRepoPath: '/tmp/repos/p1',
                isDetached: false,
                isProtectedBranch: false,
              },
            ],
          },
          {
            id: 'e3',
            name: 'dirty-env',
            state: 'dirty',
            requiresForce: true,
            worktrees: [
              {
                branch: 'feat/dirty',
                path: '/tmp/wt/p1/e3',
                folderUri: 'file:///tmp/wt/p1/e3',
                state: 'dirty',
                exists: true,
                inContainment: true,
                parentRepoPath: '/tmp/repos/p1',
                isDetached: false,
                isProtectedBranch: false,
                modifiedCount: 1,
              },
            ],
          },
        ],
        conversations: {
          totalCount: 2,
          activeCount: 1,
          archivedCount: 1,
          archivedBytes: 1024,
          archivedConversations: [],
        },
      },
      {
        id: 'p2',
        name: 'Beta Service',
        mtimeMs: 1001,
        lastUpdatedMs: 1000,
        lastPromptedMs: 1000,
        hasCleanup: false,
        environments: [],
        conversations: {
          totalCount: 0,
          activeCount: 0,
          archivedCount: 0,
          archivedBytes: 0,
          archivedConversations: [],
        },
      },
    ],
    cruft: {
      unreferencedWorktrees: [
        {
          repoDirName: 'orphan-repo',
          envDirName: 'wt-1',
          branch: 'old-branch',
          path: '/tmp/wt/orphan-repo/wt-1',
          state: 'clean',
          exists: true,
          inContainment: true,
          parentRepoPath: '/tmp/repos/orphan-repo',
          isDetached: false,
          isProtectedBranch: false,
        },
      ],
      backupFiles: [
        { name: 'p1.json.bak.1', path: '/tmp/bak/p1.json.bak.1', sizeBytes: 512 },
        { name: 'p2.json.bak.2', path: '/tmp/bak/p2.json.bak.2', sizeBytes: 1024 },
      ],
      emptyDirs: [{ name: 'empty-dir-1', path: '/tmp/wt/empty-dir-1' }],
      counts: {
        unreferencedWorktrees: 1,
        backupFiles: 2,
        emptyDirs: 1,
        total: 4,
      },
      detailsLoaded: true,
    },
    summary: {
      projectCount: 2,
      environmentCount: 3,
      dirtyCount: 1,
      unpushedCount: 0,
      missingCount: 0,
      cruftCount: 4,
      archivedConversationCount: 1,
      archivedConversationBytes: 1024,
    },
  };
}

test('UI app patches DOM in place, preserves focus, caches summary pills, and coalesces filter input', async () => {
  const fixture = makeFixtureState();
  const harness = createFakeDomHarness(fixture);

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  globalThis.window = harness.win;
  globalThis.document = harness.doc;
  globalThis.HTMLElement = FakeElement;
  globalThis.ResizeObserver = FakeResizeObserver;
  globalThis.requestAnimationFrame = harness.raf;
  globalThis.cancelAnimationFrame = harness.cancelRaf;

  try {
    await import('../src/ui/app.js');

    // Wait for initial hydration fallback to fetch app_get_state and render
    for (let i = 0; i < 40; i += 1) {
      if (harness.doc.querySelectorAll('.project-card').length === 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const contentRegion = harness.doc.getElementById('content-region');
    const summaryPills = harness.doc.getElementById('summary-pills');
    const cards = harness.doc.querySelectorAll('.project-card');
    assert.equal(cards.length, 2, 'expected 2 rendered project cards');
    const [firstCard, secondCard] = cards;

    // 1. Project collapse & expand patches only the target card and preserves focus
    const contentReplacesBefore = contentRegion.replaceChildrenCount;
    const headerBtn = firstCard.querySelector('.project-header');
    const chevron = headerBtn.querySelector('.chevron');
    harness.resetCreateElementCount();

    headerBtn.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.getCreateElementCount(), 0);
    assert.equal(headerBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(chevron.classList.contains('chevron-open'), false);
    assert.equal(firstCard.querySelector('.env-list'), null);
    assert.equal(harness.doc.activeElement, headerBtn);
    assert.equal(harness.doc.querySelectorAll('.project-card')[1], secondCard);

    headerBtn.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(headerBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(chevron.classList.contains('chevron-open'), true);
    assert.ok(firstCard.querySelector('.env-list'));
    assert.equal(harness.doc.activeElement, headerBtn);

    // 2. Inline confirm opens/cancels/Escape in place, enforces single confirm, and clears on openModal
    const envRows = firstCard.querySelectorAll('.env-row');
    const deleteBtn1 = envRows[0].querySelector('.btn-secondary');
    const deleteBtn2 = envRows[1].querySelector('.btn-secondary');
    const forceDeleteBtn = envRows[2].querySelector('.btn-danger');

    deleteBtn1.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.doc.querySelectorAll('.inline-confirm').length, 1);
    assert.ok(envRows[0].querySelector('.inline-confirm'));
    assert.equal(harness.doc.activeElement, deleteBtn1);

    // Clicking Cancel restores focus to the triggering Delete button without rebuilding #content-region
    const cancelBtn = envRows[0].querySelector('.inline-confirm .btn-ghost');
    cancelBtn.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.doc.querySelectorAll('.inline-confirm').length, 0);
    assert.equal(harness.doc.activeElement, deleteBtn1);

    // Opening a second inline confirm removes the first so only one stays mounted
    deleteBtn1.click();
    deleteBtn2.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.doc.querySelectorAll('.inline-confirm').length, 1);
    assert.equal(envRows[0].querySelector('.inline-confirm'), null);
    assert.ok(envRows[1].querySelector('.inline-confirm'));

    // Pressing Escape removes .inline-confirm and restores focus to deleteBtn2
    harness.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.doc.querySelectorAll('.inline-confirm').length, 0);
    assert.equal(harness.doc.activeElement, deleteBtn2);

    // Opening a force-delete modal removes any mounted .inline-confirm cleanly
    deleteBtn1.click();
    assert.equal(harness.doc.querySelectorAll('.inline-confirm').length, 1);
    forceDeleteBtn.click();
    assert.equal(harness.doc.querySelectorAll('.inline-confirm').length, 0);
    assert.equal(harness.doc.getElementById('confirm-modal').classList.contains('hidden'), false);
    harness.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(harness.doc.getElementById('confirm-modal').classList.contains('hidden'), true);

    // 3. Cruft toggle, jump button, and selection toolbar patch in place without rebuilding cards
    const cruftSection = harness.doc.getElementById('cruft-section');
    const cruftHeader = cruftSection.querySelector('.cruft-header');
    assert.equal(cruftSection.querySelector('.cruft-body'), null);

    harness.doc.getElementById('cruft-jump-btn').click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(cruftHeader.getAttribute('aria-expanded'), 'true');
    assert.ok(cruftSection.querySelector('.cruft-body'));
    assert.equal(cruftSection.scrolledIntoView, 1);

    const checkboxes = cruftSection.querySelectorAll('input');
    assert.equal(checkboxes.length, 3);
    harness.resetCreateElementCount();
    checkboxes[0].click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.getCreateElementCount(), 0);
    assert.equal(harness.doc.activeElement, checkboxes[0]);

    const toolbarBtns = cruftSection.querySelectorAll('.cruft-toolbar button');
    const [selectAllBtn, clearSelectionBtn, cleanSelectedBtn] = toolbarBtns;
    assert.equal(clearSelectionBtn.disabled, false);
    assert.equal(cleanSelectedBtn.disabled, false);
    assert.equal(cleanSelectedBtn.textContent, 'Clean Selected (1)');

    selectAllBtn.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.getCreateElementCount(), 0);
    assert.equal(cleanSelectedBtn.textContent, 'Clean Selected (3)');
    assert.equal(
      checkboxes.every((c) => c.checked),
      true,
    );

    clearSelectionBtn.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(harness.getCreateElementCount(), 0);
    assert.equal(clearSelectionBtn.disabled, true);
    assert.equal(cleanSelectedBtn.disabled, true);
    assert.equal(cleanSelectedBtn.textContent, 'Clean Selected (0)');
    assert.equal(
      checkboxes.every((c) => !c.checked),
      true,
    );

    // Collapsing cruft header removes only .cruft-body and keeps focus on cruftHeader
    cruftHeader.click();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBefore);
    assert.equal(cruftSection.querySelector('.cruft-body'), null);
    assert.equal(harness.doc.activeElement, cruftHeader);

    // 4. Filter input coalesces rapid input events, updates Clear button immediately, and skips #summary-pills rebuilds
    harness.clearRafQueue();
    const filterInput = harness.doc.getElementById('filter-input');
    const filterClearBtn = harness.doc.getElementById('filter-clear-btn');
    const pillsReplacesBefore = summaryPills.replaceChildrenCount;
    const contentReplacesBeforeFilter = contentRegion.replaceChildrenCount;
    const rafsBeforeInput = harness.pendingRafCount();

    for (const val of ['A', 'Al', 'Alpha']) {
      filterInput.value = val;
      filterInput.dispatchEvent({ type: 'input' });
    }
    assert.equal(filterClearBtn.classList.contains('hidden'), false);
    assert.equal(
      harness.pendingRafCount(),
      rafsBeforeInput + 1,
      'rapid input events should coalesce to 1 rAF',
    );
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBeforeFilter);

    harness.flushRaf();
    assert.equal(contentRegion.replaceChildrenCount, contentReplacesBeforeFilter + 1);
    assert.equal(summaryPills.replaceChildrenCount, pillsReplacesBefore);
    assert.equal(harness.doc.querySelectorAll('.project-card').length, 1);

    // Clearing filter cancels any pending rAF and renders immediately without rebuilding unchanged summary pills
    const rafsBeforeClear = harness.pendingRafCount();
    filterInput.value = 'Beta';
    filterInput.dispatchEvent({ type: 'input' });
    assert.equal(harness.pendingRafCount(), rafsBeforeClear + 1);
    filterClearBtn.click();
    assert.equal(harness.pendingRafCount(), rafsBeforeClear);
    assert.equal(filterInput.value, '');
    assert.equal(filterClearBtn.classList.contains('hidden'), true);
    assert.equal(summaryPills.replaceChildrenCount, pillsReplacesBefore);
    assert.equal(harness.doc.querySelectorAll('.project-card').length, 2);

    // Refresh with changed summary counts DOES rebuild #summary-pills
    const updatedFixture = makeFixtureState();
    updatedFixture.summary.dirtyCount = 2;
    harness.setState(updatedFixture);
    harness.doc.getElementById('refresh-btn').click();
    for (let i = 0; i < 20; i += 1) {
      if (summaryPills.replaceChildrenCount > pillsReplacesBefore) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(summaryPills.replaceChildrenCount, pillsReplacesBefore + 1);
    assert.ok(summaryPills.textContent.includes('2 dirty'));

    // 5. ui/notifications/tool-cancelled clears busy/refreshing state and renders a dismissible banner
    const refreshBtn = harness.doc.getElementById('refresh-btn');
    const bannersRegion = harness.doc.getElementById('banners-region');
    harness.holdNextGetState();
    refreshBtn.click();
    assert.equal(refreshBtn.disabled, true);
    assert.equal(refreshBtn.textContent, 'Refreshing...');

    harness.win.postMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-cancelled',
      params: { reason: 'User cancelled the operation' },
    });
    harness.rejectHeldGetState('User cancelled the operation');
    for (let i = 0; i < 20; i += 1) {
      if (bannersRegion.querySelector('[data-banner="tool-cancelled"]')) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const cancelledBanner = bannersRegion.querySelector('[data-banner="tool-cancelled"]');
    assert.ok(cancelledBanner, 'expected tool-cancelled banner to render');
    assert.equal(cancelledBanner.classList.contains('banner-info'), true);
    assert.equal(cancelledBanner.getAttribute('role'), 'status');
    assert.ok(cancelledBanner.textContent.includes('User cancelled the operation'));
    assert.equal(refreshBtn.disabled, false);
    assert.equal(refreshBtn.textContent, 'Refresh');

    const bannerButtons = cancelledBanner.querySelectorAll('button');
    const retryBtn = bannerButtons.find((btn) => btn.textContent === 'Retry Refresh');
    const dismissBtn = bannerButtons.find((btn) => btn.textContent === 'Dismiss');
    assert.ok(retryBtn && !retryBtn.disabled, 'expected enabled Retry Refresh button');
    assert.ok(dismissBtn, 'expected Dismiss button');

    dismissBtn.click();
    assert.equal(bannersRegion.querySelector('[data-banner="tool-cancelled"]'), null);

    // Default cancellation message when reason is omitted, cleared by Retry Refresh
    harness.win.postMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-cancelled',
      params: {},
    });
    for (let i = 0; i < 20; i += 1) {
      if (bannersRegion.querySelector('[data-banner="tool-cancelled"]')) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const defaultBanner = bannersRegion.querySelector('[data-banner="tool-cancelled"]');
    assert.ok(defaultBanner, 'expected default cancellation banner');
    assert.ok(
      defaultBanner.textContent.includes('The host cancelled the in-progress tool request.'),
    );

    const retryDefaultBtn = defaultBanner
      .querySelectorAll('button')
      .find((btn) => btn.textContent === 'Retry Refresh');
    retryDefaultBtn.click();
    for (let i = 0; i < 20; i += 1) {
      if (!bannersRegion.querySelector('[data-banner="tool-cancelled"]') && !refreshBtn.disabled) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(bannersRegion.querySelector('[data-banner="tool-cancelled"]'), null);
    assert.equal(refreshBtn.disabled, false);
  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.HTMLElement = prevGlobals.HTMLElement;
    globalThis.ResizeObserver = prevGlobals.ResizeObserver;
    globalThis.requestAnimationFrame = prevGlobals.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prevGlobals.cancelAnimationFrame;
  }
});
