(() => {
  'use strict';

  const {
    partitionTodos,
    getEffectiveBoard,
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
    trapModalFocus,
  } = window.AGYTodoHelpers;

  const sidecarUi = window.AGYSidecarUI;
  const sidecarClient =
    typeof sidecarUi?.createSidecarClient === 'function' ? sidecarUi.createSidecarClient() : null;

  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const UPLOAD_CONCURRENCY = 4;
  const POLL_ACTIVE_MS = 1500;
  const POLL_EMPTY_MS = 3000;
  const POLL_HIDDEN_MS = 60000;
  const OPEN_WITH_EDITORS = [
    { id: 'subl', label: 'Sublime Text' },
    { id: 'code', label: 'VS Code' },
    { id: 'cursor', label: 'Cursor' },
    { id: 'agy', label: 'Antigravity' },
    { id: 'system', label: 'System Default' },
  ];

  const loadingStateEl = document.getElementById('loading-state');
  const emptyStateEl = document.getElementById('empty-state');
  const errorStateEl = document.getElementById('error-state');
  const errorMessageEl = document.getElementById('error-message');
  const errorRetryBtnEl = document.getElementById('error-retry-btn');
  const appShellEl = document.getElementById('app-shell');
  const appHeaderEl = document.getElementById('app-header');
  const liveStatusEl = document.getElementById('live-status');
  const liveStatusTextEl = document.getElementById('live-status-text');
  const statusDotEl = document.getElementById('status-dot');
  const projectNameEl = document.getElementById('project-name');
  const workspaceSelectWrapEl = document.getElementById('workspace-select-wrap');
  const workspaceSelectEl = document.getElementById('workspace-select');
  const saveStatusEl = document.getElementById('save-status');
  const exportBtnEl = document.getElementById('export-btn');
  const toastEl = document.getElementById('toast');

  const linksSectionEl = document.getElementById('links-section');
  const linksListEl = document.getElementById('links-list');
  const toggleLinkFormBtnEl = document.getElementById('toggle-link-form-btn');
  const linkFormEl = document.getElementById('link-form');
  const linkLabelInputEl = document.getElementById('link-label-input');
  const linkUrlInputEl = document.getElementById('link-url-input');
  const linkCancelBtnEl = document.getElementById('link-cancel-btn');
  const linkErrorEl = document.getElementById('link-error');

  const todosSectionEl = document.getElementById('todos-section');
  const todosModeTabsEl = todosSectionEl ? todosSectionEl.querySelector('[role="tablist"]') : null;
  const todosModeListEl = document.getElementById('todos-mode-list');
  const todosModeKanbanEl = document.getElementById('todos-mode-kanban');
  const lanesToggleBtnEl = document.getElementById('lanes-toggle-btn');
  const todosCountsEl = document.getElementById('todos-counts');
  const clearDoneBtnEl = document.getElementById('clear-done-btn');
  const todoAddFormEl = document.getElementById('todo-add-form');
  const todoInputEl = document.getElementById('todo-input');
  const todoDetailsToggleEl = document.getElementById('todo-details-toggle');
  const todoDescWrapEl = document.getElementById('todo-desc-wrap');
  const todoDescInputEl = document.getElementById('todo-desc-input');
  const todosListEl = document.getElementById('todos-list');
  const todosBoardWrapEl = document.getElementById('todos-board-wrap');
  const todosLanesDrawerEl = document.getElementById('todos-lanes-drawer');
  const todosJumpPillsEl = document.getElementById('todos-jump-pills');
  const todosBoardEl = document.getElementById('todos-board');

  const filesSectionEl = document.getElementById('files-section');
  const filesTabListEl = filesSectionEl ? filesSectionEl.querySelector('[role="tablist"]') : null;
  const filesTabProjectEl = document.getElementById('files-tab-project');
  const filesTabGlobalEl = document.getElementById('files-tab-global');
  const fileNewBtnEl = document.getElementById('file-new-btn');
  const fileUploadBtnEl = document.getElementById('file-upload-btn');
  const filePathBtnEl = document.getElementById('file-path-btn');
  const editorSettingsBtnEl = document.getElementById('editor-settings-btn');
  const fileUploadInputEl = document.getElementById('file-upload-input');
  const editorSettingsPanelEl = document.getElementById('editor-settings-panel');
  const editorDefaultSelectEl = document.getElementById('editor-default-select');
  const editorCustomFormEl = document.getElementById('editor-custom-form');
  const editorCustomInputEl = document.getElementById('editor-custom-input');
  const editorSettingsErrorEl = document.getElementById('editor-settings-error');
  const fileNewFormEl = document.getElementById('file-new-form');
  const fileNewNameInputEl = document.getElementById('file-new-name-input');
  const fileNewContentInputEl = document.getElementById('file-new-content-input');
  const fileNewErrorEl = document.getElementById('file-new-error');
  const fileNewCancelBtnEl = document.getElementById('file-new-cancel-btn');
  const filePathFormEl = document.getElementById('file-path-form');
  const filePathInputEl = document.getElementById('file-path-input');
  const filePathErrorEl = document.getElementById('file-path-error');
  const filePathCancelBtnEl = document.getElementById('file-path-cancel-btn');
  const filesStatusEl = document.getElementById('files-status');
  const filesDropHintEl = document.getElementById('files-drop-hint');
  const filesListEl = document.getElementById('files-list');

  const notesSectionEl = document.getElementById('notes-section');
  const notesModeBtnEl = document.getElementById('notes-mode-btn');
  const notesEditorEl = document.getElementById('notes-editor');
  const notesInputEl = document.getElementById('notes-input');

  let workspaceUris = [];
  let activeWorkspaceUri = null;
  let scratchpad = null;
  let lastRenderedScratchpadSig = '';
  let lastScratchpadVersion = null;
  let lastFilesVersion = null;
  let editingTodoId = null;
  let inlineTodoEditor = null;
  let todosRenderDeferred = false;
  let currentTodosMode = 'list';
  let loadSeq = 0;
  let workspaceQueue = Promise.resolve();
  let exportResetTimer = null;
  let toastTimer = null;

  let activeFilesScope = 'project';
  let filesList = [];
  let editorSettings = { defaultEditor: 'system', customEditorCommand: '' };
  let editingFileName = null;
  let openMenuForFile = null;
  let filesLoadSeq = 0;
  let filesStatusTimer = null;
  let dragDepth = 0;
  let refreshInFlight = false;
  let lastOkAt = Date.now();
  let pollTimer = null;
  let deferredFlushTimer = null;
  let resizeRafId = null;
  let resizeFallbackTimer = null;
  let exportModalCleanup = null;

  function isHidden() {
    return Boolean(document.hidden || window.innerWidth === 0 || window.innerHeight === 0);
  }

  let wasHidden = isHidden();

  function isScratchpadActive() {
    if (!scratchpad) return false;
    const hasTodos = Array.isArray(scratchpad.todos) && scratchpad.todos.length > 0;
    const hasLinks = Array.isArray(scratchpad.links) && scratchpad.links.length > 0;
    const hasFiles = Array.isArray(filesList) && filesList.length > 0;
    const hasNotes = typeof scratchpad.notes === 'string' && scratchpad.notes.trim().length > 0;
    return hasTodos || hasLinks || hasFiles || hasNotes;
  }

  function getVisiblePollMs() {
    return isScratchpadActive() ? POLL_ACTIVE_MS : POLL_EMPTY_MS;
  }

  function getPollDelayMs() {
    return isHidden() ? POLL_HIDDEN_MS : getVisiblePollMs();
  }

  function setLiveStale(stale) {
    if (liveStatusEl) {
      liveStatusEl.classList.toggle('stale', Boolean(stale));
    }
    if (liveStatusTextEl) {
      liveStatusTextEl.hidden = !stale;
    }
  }

  function evaluateStaleState() {
    if (isHidden()) {
      return;
    }
    const thresholdMs = getVisiblePollMs() * 4;
    setLiveStale(Date.now() - lastOkAt > thresholdMs);
  }

  function scheduleNextPoll() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runPollTick();
    }, getPollDelayMs());
  }

  async function runPollTick() {
    if (isHidden()) {
      wasHidden = true;
      scheduleNextPoll();
      return;
    }
    await refreshActiveWorkspace();
    scheduleNextPoll();
  }

  function handleVisibilityWake() {
    const hiddenNow = isHidden();
    const wokeFromHidden = wasHidden && !hiddenNow;
    wasHidden = hiddenNow;
    if (hiddenNow) {
      scheduleNextPoll();
      return;
    }
    if (wokeFromHidden) {
      lastOkAt = Date.now();
      setLiveStale(false);
      void refreshActiveWorkspace().finally(() => {
        scheduleNextPoll();
      });
      return;
    }
    scheduleNextPoll();
  }

  if (typeof sidecarUi?.observeHostTheme === 'function') {
    sidecarUi.observeHostTheme();
  }

  const DEFAULT_ERROR_MESSAGE =
    'The scratchpad could not be loaded for this workspace. Check the sidecar connection and try again.';

  function setViewState(view, message) {
    if (loadingStateEl) {
      loadingStateEl.hidden = view !== 'loading';
      loadingStateEl.setAttribute('aria-busy', view === 'loading' ? 'true' : 'false');
    }
    if (emptyStateEl) {
      emptyStateEl.hidden = view !== 'empty';
    }
    const isError = view === 'error';
    if (errorStateEl) {
      errorStateEl.hidden = !isError;
    }
    if (isError && errorMessageEl) {
      errorMessageEl.textContent = message ? String(message) : DEFAULT_ERROR_MESSAGE;
    }
    if (appShellEl) {
      appShellEl.hidden = view !== 'app' && !isError;
    }
    const hideContent = view !== 'app';
    for (const sectionEl of [linksSectionEl, todosSectionEl, filesSectionEl, notesSectionEl]) {
      if (sectionEl) {
        sectionEl.hidden = hideContent;
      }
    }
  }

  function showToast(message, durationMs = 2600) {
    if (!toastEl) return;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (!message) {
      toastEl.hidden = true;
      toastEl.textContent = '';
      return;
    }
    toastEl.textContent = String(message);
    toastEl.hidden = false;
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
        toastEl.textContent = '';
        toastTimer = null;
      }, durationMs);
    }
  }

  function updateHeaderStuck() {
    if (appHeaderEl) {
      appHeaderEl.classList.toggle('is-stuck', (window.scrollY || 0) > 0);
    }
  }

  function setStatus(state, text) {
    saveStatusEl.textContent = text;
    saveStatusEl.classList.toggle('is-error', state === 'error');
    statusDotEl.classList.toggle('is-saving', state === 'saving');
    statusDotEl.classList.toggle('is-error', state === 'error');
  }

  function isSafeHttpUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function workspaceOptionLabel(uri) {
    try {
      if (uri.startsWith('file://')) {
        const pathname = decodeURIComponent(new URL(uri).pathname).replace(/\/+$/, '');
        const segments = pathname.split('/').filter(Boolean);
        return segments[segments.length - 1] || pathname || uri;
      }
    } catch {
      // Fallback to raw URI below
    }
    const parts = uri.replace(/\/+$/, '').split('/').filter(Boolean);
    return parts[parts.length - 1] || uri;
  }

  function parseEtagToken(rawEtag) {
    if (typeof rawEtag !== 'string') return null;
    let trimmed = rawEtag.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
      trimmed = trimmed.slice(2).trim();
    }
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      trimmed = trimmed.slice(1, -1);
    }
    return trimmed || null;
  }

  async function sidecarConditionalRequest(url, { version = null } = {}) {
    const fetchOpts = version ? { headers: { 'If-None-Match': `"${version}"` } } : {};
    const res = sidecarClient
      ? await sidecarClient.fetch(url, fetchOpts)
      : await (window.sidecar?.fetch || window.fetch.bind(window))(url, fetchOpts);
    const etagVersion = parseEtagToken(
      typeof res?.headers?.get === 'function' ? res.headers.get('etag') : null,
    );
    if (res.status === 304) {
      return { unchanged: true, version: etagVersion || version || null, data: null };
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const msg = data?.error || `Request failed (${res.status})`;
      throw new Error(msg);
    }
    if (data && data.unchanged === true) {
      return {
        unchanged: true,
        version:
          (typeof data.version === 'string' && data.version) || etagVersion || version || null,
        data: null,
      };
    }
    return {
      unchanged: false,
      version: (typeof data?.version === 'string' && data.version) || etagVersion || null,
      data,
    };
  }

  async function sidecarRequest(url, options = {}) {
    const res = sidecarClient
      ? await sidecarClient.fetch(url, options)
      : await (window.sidecar?.fetch || window.fetch.bind(window))(url, options);
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const msg = data?.error || `Request failed (${res.status})`;
      throw new Error(msg);
    }
    return data;
  }

  async function postJson(path, payload) {
    return sidecarRequest(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  function createFallbackNotesAdapter({
    mountEl,
    fallbackEl,
    modeToggleEl,
    placeholderText,
    onChange,
    onBlur,
  } = {}) {
    let currentMode = 'live';
    if (mountEl) {
      mountEl.hidden = true;
    }
    if (fallbackEl) {
      fallbackEl.hidden = false;
      if (typeof placeholderText === 'string' && placeholderText && !fallbackEl.placeholder) {
        fallbackEl.placeholder = placeholderText;
      }
      fallbackEl.addEventListener('input', () => {
        if (typeof onChange === 'function') {
          onChange(String(fallbackEl.value || ''));
        }
      });
      fallbackEl.addEventListener('blur', () => {
        if (typeof onBlur === 'function') {
          onBlur();
        }
      });
    }
    if (modeToggleEl) {
      modeToggleEl.hidden = true;
    }
    return {
      getValue: () => (fallbackEl ? String(fallbackEl.value || '') : ''),
      setValue: (nextText) => {
        const value = typeof nextText === 'string' ? nextText : '';
        if (fallbackEl && fallbackEl.value !== value) {
          fallbackEl.value = value;
        }
      },
      setDisabled: (disabled) => {
        if (fallbackEl) {
          fallbackEl.disabled = Boolean(disabled);
        }
      },
      isFocused: () => Boolean(fallbackEl && document.activeElement === fallbackEl),
      getMode: () => currentMode,
      setMode: (mode) => {
        currentMode = mode === 'source' ? 'source' : 'live';
      },
      focus: () => {
        if (fallbackEl && typeof fallbackEl.focus === 'function') {
          fallbackEl.focus();
        }
      },
      destroy: () => {},
      isRichMode: () => false,
    };
  }

  const autosaver = createNotesAutosaver({
    delayMs: 400,
    saveFn: async (workspaceUri, notes) => {
      if (workspaceUri === activeWorkspaceUri) {
        setStatus('saving', 'Saving…');
      }
      try {
        const updated = await postJson('/api/notes', { workspaceUri, notes });
        if (workspaceUri === activeWorkspaceUri && scratchpad) {
          scratchpad = {
            ...scratchpad,
            ...updated,
            notes: autosaver.hasPending() ? notesEditor.getValue() : notes,
          };
          setStatus('saved', 'Saved');
        }
      } catch (err) {
        if (workspaceUri === activeWorkspaceUri) {
          setStatus('error', 'Save failed');
        }
        throw err;
      }
    },
  });

  function openExternalUrl(url) {
    if (typeof sidecarClient?.openExternal === 'function') {
      sidecarClient.openExternal(url);
      return;
    }
    if (typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  function getNotesEditorFactory() {
    return window.AGYNotesEditor?.createNotesEditor || createFallbackNotesAdapter;
  }

  const readNotesValue = () => notesEditor.getValue();

  const notesEditor = getNotesEditorFactory()({
    mountEl: notesEditorEl,
    fallbackEl: notesInputEl,
    modeToggleEl: notesModeBtnEl,
    placeholderText: notesInputEl?.placeholder || '',
    deferChangeValue: true,
    onChange: () => {
      if (!activeWorkspaceUri) return;
      setStatus('saving', 'Saving…');
      autosaver.schedule(activeWorkspaceUri, readNotesValue);
    },
    onBlur: () => {
      void autosaver.flush().catch((err) => {
        console.error('Failed to flush notes on blur:', err);
      });
    },
    openUrl: openExternalUrl,
  });

  function destroyInlineTodoEditor() {
    if (!inlineTodoEditor) {
      return;
    }
    const editor = inlineTodoEditor;
    inlineTodoEditor = null;
    if (typeof editor.destroy === 'function') {
      try {
        editor.destroy();
      } catch (err) {
        console.error('Failed to destroy inline todo editor:', err);
      }
    }
  }

  function flushDeferredTodosRender() {
    if (todosRenderDeferred) {
      todosRenderDeferred = false;
      renderTodos();
    }
  }

  function syncTodosModeUi(mode) {
    const isKanban = mode === 'kanban';
    currentTodosMode = isKanban ? 'kanban' : 'list';

    if (todosModeListEl) {
      todosModeListEl.classList.toggle('is-active', !isKanban);
      todosModeListEl.setAttribute('aria-selected', isKanban ? 'false' : 'true');
      todosModeListEl.setAttribute('tabindex', isKanban ? '-1' : '0');
    }
    if (todosModeKanbanEl) {
      todosModeKanbanEl.classList.toggle('is-active', isKanban);
      todosModeKanbanEl.setAttribute('aria-selected', isKanban ? 'true' : 'false');
      todosModeKanbanEl.setAttribute('tabindex', isKanban ? '0' : '-1');
    }
    if (todosSectionEl) {
      todosSectionEl.classList.toggle('is-kanban', isKanban);
    }
    if (todosListEl) {
      todosListEl.hidden = isKanban;
    }
    if (todoAddFormEl) {
      todoAddFormEl.hidden = isKanban;
    }
    if (todosBoardWrapEl) {
      todosBoardWrapEl.hidden = !isKanban;
    }
    if (lanesToggleBtnEl) {
      lanesToggleBtnEl.hidden = !isKanban;
      if (!isKanban) {
        lanesToggleBtnEl.setAttribute('aria-expanded', 'false');
      }
    }
  }

  const kanbanBoard =
    typeof window.AGYTodoBoard?.createKanbanBoard === 'function' && todosBoardEl
      ? window.AGYTodoBoard.createKanbanBoard({
          rootEl: todosBoardWrapEl,
          jumpPillsEl: todosJumpPillsEl,
          drawerEl: todosLanesDrawerEl,
          boardEl: todosBoardEl,
          document,
          window,
          helpers: window.AGYTodoHelpers,
          notesEditorFactory: (editorOpts) => getNotesEditorFactory()(editorOpts),
          openUrl: openExternalUrl,
          onAddCard: async (text, description, laneId) => {
            const payload = { workspaceUri: activeWorkspaceUri, text };
            if (typeof description === 'string' && description.trim()) {
              payload.description = description;
            }
            if (laneId) {
              payload.laneId = laneId;
            }
            await applyMutation((uri) =>
              postJson('/api/todos/add', { ...payload, workspaceUri: uri }),
            );
          },
          onUpdateCard: async (id, patch) => {
            const payload = { id };
            if (patch && patch.text !== undefined) payload.text = patch.text;
            if (patch && patch.description !== undefined) payload.description = patch.description;
            if (patch && patch.laneId !== undefined) payload.laneId = patch.laneId;
            await applyMutation((uri) =>
              postJson('/api/todos/update', { ...payload, workspaceUri: uri }),
            );
          },
          onMoveCard: async (id, laneId, index) => {
            const payload = { id, laneId };
            if (typeof index === 'number') payload.index = index;
            await applyMutation((uri) =>
              postJson('/api/todos/move', { ...payload, workspaceUri: uri }),
            );
          },
          onDeleteCard: async (id) => {
            await applyMutation((uri) => postJson('/api/todos/delete', { workspaceUri: uri, id }));
          },
          onConfigureBoard: async (config) => {
            await applyMutation(async (uri) => {
              const res = await postJson('/api/board/configure', {
                workspaceUri: uri,
                ...config,
              });
              if (res && typeof res.migratedCount === 'number' && res.migratedCount > 0) {
                const count = res.migratedCount;
                showToast(
                  `Moved ${count} ${count === 1 ? 'card' : 'cards'} to the first surviving lane`,
                );
              }
              if (res && typeof res === 'object' && 'migratedCount' in res) {
                const { migratedCount: _ignored, ...cleanPad } = res;
                return cleanPad;
              }
              return res;
            });
          },
          onToast: (msg) => showToast(msg),
          onInteractionChange: (active) => {
            if (active) {
              if (deferredFlushTimer !== null) {
                clearTimeout(deferredFlushTimer);
                deferredFlushTimer = null;
              }
              return;
            }
            if (deferredFlushTimer !== null) {
              clearTimeout(deferredFlushTimer);
            }
            deferredFlushTimer = setTimeout(() => {
              deferredFlushTimer = null;
              if (!kanbanBoard?.isInteractionActive()) {
                flushDeferredTodosRender();
              }
            }, 0);
          },
        })
      : null;

  function renderHeader() {
    if (!scratchpad) {
      projectNameEl.textContent = workspaceOptionLabel(activeWorkspaceUri || '');
      projectNameEl.title = activeWorkspaceUri || '';
      return;
    }
    projectNameEl.textContent = scratchpad.displayName || 'Scratchpad';
    projectNameEl.title = scratchpad.canonicalPath || activeWorkspaceUri || '';
  }

  function renderWorkspaceSelector() {
    while (workspaceSelectEl.firstChild) {
      workspaceSelectEl.removeChild(workspaceSelectEl.firstChild);
    }

    if (workspaceUris.length <= 1) {
      workspaceSelectEl.hidden = true;
      if (workspaceSelectWrapEl) {
        workspaceSelectWrapEl.hidden = true;
      }
      return;
    }

    for (const uri of workspaceUris) {
      const option = document.createElement('option');
      option.value = uri;
      option.textContent = workspaceOptionLabel(uri);
      option.selected = uri === activeWorkspaceUri;
      workspaceSelectEl.appendChild(option);
    }
    workspaceSelectEl.hidden = false;
    if (workspaceSelectWrapEl) {
      workspaceSelectWrapEl.hidden = false;
    }
  }

  function renderLinks() {
    while (linksListEl.firstChild) {
      linksListEl.removeChild(linksListEl.firstChild);
    }

    const links = Array.isArray(scratchpad?.links) ? scratchpad.links : [];
    for (const link of links) {
      const pill = document.createElement('span');
      pill.className = 'link-pill';

      if (isSafeHttpUrl(link.url)) {
        const anchor = document.createElement('a');
        anchor.className = 'link-anchor';
        anchor.href = link.url;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.title = link.url;
        anchor.textContent = `↗ ${link.label || link.url}`;
        pill.appendChild(anchor);
      } else {
        const span = document.createElement('span');
        span.className = 'link-anchor';
        span.textContent = link.label || link.url || 'Link';
        pill.appendChild(span);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'link-remove-btn';
      removeBtn.title = 'Remove link';
      removeBtn.setAttribute('aria-label', `Remove link ${link.label || link.url}`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        void handleDeleteLink(link.id);
      });
      pill.appendChild(removeBtn);

      linksListEl.appendChild(pill);
    }
  }

  function renderTodos() {
    destroyInlineTodoEditor();

    const effectiveBoard =
      typeof getEffectiveBoard === 'function'
        ? getEffectiveBoard(scratchpad)
        : { mode: 'list', lanes: [] };
    const nextMode = effectiveBoard.mode === 'kanban' ? 'kanban' : 'list';
    if (nextMode === 'kanban' && editingTodoId !== null) {
      editingTodoId = null;
    }
    if (nextMode === 'list' && currentTodosMode === 'kanban') {
      kanbanBoard?.resetTransientState({ closeDrawer: true });
    }
    syncTodosModeUi(nextMode);

    const { open, done } = partitionTodos(scratchpad?.todos);
    todosCountsEl.textContent = `${open.length} open · ${done.length} done`;
    clearDoneBtnEl.hidden = done.length === 0;

    if (nextMode === 'kanban') {
      kanbanBoard?.render(scratchpad || { todos: [], board: effectiveBoard });
      return;
    }

    while (todosListEl.firstChild) {
      todosListEl.removeChild(todosListEl.firstChild);
    }

    const ordered = [...open, ...done];
    if (editingTodoId !== null && !ordered.some((todo) => todo.id === editingTodoId)) {
      editingTodoId = null;
    }
    if (ordered.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'todo-empty';
      emptyLi.textContent = 'No todos yet.';
      todosListEl.appendChild(emptyLi);
      return;
    }

    for (const todo of ordered) {
      const li = document.createElement('li');
      li.className = todo.done ? 'todo-item is-done' : 'todo-item';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'todo-checkbox';
      checkbox.checked = Boolean(todo.done);
      checkbox.setAttribute('aria-label', `Mark "${todo.text}" as ${todo.done ? 'open' : 'done'}`);
      checkbox.addEventListener('change', () => {
        void handleToggleTodo(todo.id, checkbox.checked);
      });
      li.appendChild(checkbox);

      if (editingTodoId === todo.id) {
        const editorWrap = document.createElement('div');
        editorWrap.className = 'todo-inline-editor';

        const editInput = document.createElement('input');
        editInput.type = 'text';
        editInput.className = 'input todo-edit-input';
        editInput.value = todo.text;
        editInput.setAttribute('aria-label', 'Edit todo text');
        editorWrap.appendChild(editInput);

        const descHeader = document.createElement('div');
        descHeader.className = 'todo-inline-desc-header';
        const descLabel = document.createElement('span');
        descLabel.className = 'todo-inline-desc-label';
        descLabel.textContent = 'Description';
        const modeToggleEl = document.createElement('button');
        modeToggleEl.type = 'button';
        modeToggleEl.className = 'btn btn-ghost btn-xs todo-inline-mode-btn';
        modeToggleEl.setAttribute('aria-pressed', 'false');
        modeToggleEl.textContent = 'Source';
        descHeader.appendChild(descLabel);
        descHeader.appendChild(modeToggleEl);
        editorWrap.appendChild(descHeader);

        const initialDesc = typeof todo.description === 'string' ? todo.description : '';
        const descMountEl = document.createElement('div');
        descMountEl.className = 'notes-editor todo-inline-desc-editor';
        const descFallbackEl = document.createElement('textarea');
        descFallbackEl.className = 'input todo-inline-desc-fallback';
        descFallbackEl.setAttribute('aria-label', 'Todo description');
        descFallbackEl.placeholder = 'Add description (Markdown supported)…';
        descFallbackEl.value = initialDesc;
        editorWrap.appendChild(descMountEl);
        editorWrap.appendChild(descFallbackEl);

        const actionsRow = document.createElement('div');
        actionsRow.className = 'todo-inline-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-ghost btn-xs todo-inline-cancel';
        cancelBtn.textContent = 'Cancel';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'btn btn-primary btn-xs todo-inline-save';
        saveBtn.textContent = 'Save';
        actionsRow.appendChild(cancelBtn);
        actionsRow.appendChild(saveBtn);
        editorWrap.appendChild(actionsRow);

        li.appendChild(editorWrap);
        todosListEl.appendChild(li);

        const descEditor = getNotesEditorFactory()({
          mountEl: descMountEl,
          fallbackEl: descFallbackEl,
          modeToggleEl,
          initialValue: initialDesc,
          placeholderText: 'Add description (Markdown supported)…',
          ariaLabel: 'Todo description',
          storage: null,
          openUrl: openExternalUrl,
        });
        if (descEditor && typeof descEditor.setValue === 'function') {
          descEditor.setValue(initialDesc);
        }
        inlineTodoEditor = descEditor;

        let finished = false;
        let saving = false;
        const setInlineBusy = (busy) => {
          saving = busy;
          editInput.disabled = busy;
          modeToggleEl.disabled = busy;
          cancelBtn.disabled = busy;
          saveBtn.disabled = busy;
          if (descEditor && typeof descEditor.setDisabled === 'function') {
            descEditor.setDisabled(busy);
          } else {
            descFallbackEl.disabled = busy;
          }
        };
        const cancelEdit = () => {
          if (finished || saving) return;
          finished = true;
          editingTodoId = null;
          destroyInlineTodoEditor();
          todosRenderDeferred = false;
          renderTodos();
        };
        const commitEdit = async () => {
          if (finished || saving) return;
          const nextText = editInput.value.trim();
          if (!nextText) {
            showToast('Todo text cannot be empty');
            editInput.focus();
            return;
          }
          const nextDesc =
            descEditor && typeof descEditor.getValue === 'function'
              ? String(descEditor.getValue() || '')
              : String(descFallbackEl.value || '');
          const textChanged = nextText !== todo.text;
          const descChanged = nextDesc.trim() !== initialDesc.trim();
          if (!textChanged && !descChanged) {
            finished = true;
            editingTodoId = null;
            destroyInlineTodoEditor();
            todosRenderDeferred = false;
            renderTodos();
            return;
          }
          const patch = { text: nextText, description: nextDesc };
          setInlineBusy(true);
          const ok = await handleUpdateTodo(todo.id, patch);
          if (ok) {
            finished = true;
          } else {
            setInlineBusy(false);
          }
        };

        editorWrap.addEventListener('keydown', (event) => {
          if (event.key === 'Escape') {
            if (saving) return;
            event.preventDefault();
            cancelEdit();
          }
        });
        editInput.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void commitEdit();
          }
        });
        cancelBtn.addEventListener('click', () => {
          cancelEdit();
        });
        saveBtn.addEventListener('click', () => {
          void commitEdit();
        });

        queueMicrotask(() => {
          editInput.focus();
          editInput.select();
        });
      } else {
        const mainDiv = document.createElement('div');
        mainDiv.className = 'todo-item-main';

        const textSpan = document.createElement('span');
        textSpan.className = 'todo-text';
        textSpan.title = 'Click to edit';
        textSpan.textContent = todo.text;
        textSpan.addEventListener('click', () => {
          const selectedText = window.getSelection?.()?.toString?.().trim();
          if (selectedText) return;
          editingTodoId = todo.id;
          renderTodos();
        });
        mainDiv.appendChild(textSpan);

        const previewText =
          typeof stripMarkdownPreview === 'function' ? stripMarkdownPreview(todo.description) : '';
        if (previewText) {
          const descRow = document.createElement('div');
          descRow.className = 'todo-desc-row';
          const indicatorEl = document.createElement('span');
          indicatorEl.className = 'todo-desc-indicator';
          indicatorEl.setAttribute('aria-hidden', 'true');
          const previewEl = document.createElement('span');
          previewEl.className = 'todo-desc-preview';
          previewEl.textContent = previewText;
          descRow.appendChild(indicatorEl);
          descRow.appendChild(previewEl);
          mainDiv.appendChild(descRow);
        }

        li.appendChild(mainDiv);
      }

      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'todo-item-actions';

      if (editingTodoId !== todo.id) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn btn-ghost btn-xs todo-edit-btn';
        editBtn.title = 'Edit todo';
        editBtn.setAttribute('aria-label', `Edit todo ${todo.text}`);
        editBtn.textContent = 'Edit';
        editBtn.addEventListener('click', () => {
          editingTodoId = todo.id;
          renderTodos();
        });
        actionsWrap.appendChild(editBtn);
      }

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'todo-delete-btn';
      deleteBtn.title = 'Delete todo';
      deleteBtn.setAttribute('aria-label', `Delete todo ${todo.text}`);
      deleteBtn.textContent = '×';
      deleteBtn.addEventListener('click', () => {
        void handleDeleteTodo(todo.id);
      });
      actionsWrap.appendChild(deleteBtn);

      li.appendChild(actionsWrap);
      todosListEl.appendChild(li);
    }
  }

  function renderNotes({ resetHistory = false } = {}) {
    const nextNotes = typeof scratchpad?.notes === 'string' ? scratchpad.notes : '';
    if (resetHistory) {
      notesEditor.setValue(nextNotes, { resetHistory: true });
    } else if (notesEditor.getValue() !== nextNotes) {
      notesEditor.setValue(nextNotes, { resetHistory: false });
    }
  }

  function showFilesStatus(message, isError = false, autoHideMs = 3000) {
    if (filesStatusTimer) {
      clearTimeout(filesStatusTimer);
      filesStatusTimer = null;
    }
    filesStatusEl.textContent = message || '';
    filesStatusEl.classList.toggle('is-error', Boolean(isError));
    filesStatusEl.hidden = !message;
    if (message && autoHideMs > 0) {
      filesStatusTimer = setTimeout(() => {
        filesStatusEl.hidden = true;
        filesStatusEl.textContent = '';
        filesStatusTimer = null;
      }, autoHideMs);
    }
  }

  function fileScopePayload(scope = activeFilesScope, workspaceUri = activeWorkspaceUri) {
    if (scope === 'project') {
      return { scope: 'project', workspaceUri };
    }
    return { scope: 'global' };
  }

  async function copyTextToClipboard(text) {
    if (typeof sidecarUi?.copyTextSafe === 'function') {
      return sidecarUi.copyTextSafe(text);
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fall back to hidden textarea + execCommand below
      }
    }
    if (typeof document.execCommand !== 'function' || !document.body) {
      return false;
    }
    const textarea = document.createElement('textarea');
    textarea.value = String(text ?? '');
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    const previousFocus = document.activeElement;
    document.body.appendChild(textarea);
    try {
      if (typeof textarea.focus === 'function') {
        textarea.focus();
      }
      if (typeof textarea.select === 'function') {
        textarea.select();
      }
      if (typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(0, textarea.value.length);
      }
      return Boolean(document.execCommand('copy'));
    } catch {
      return false;
    } finally {
      textarea.remove();
      if (
        previousFocus &&
        previousFocus.isConnected !== false &&
        typeof previousFocus.focus === 'function'
      ) {
        previousFocus.focus();
      }
    }
  }

  function closeExportModal() {
    if (typeof exportModalCleanup === 'function') {
      const cleanup = exportModalCleanup;
      exportModalCleanup = null;
      cleanup();
    }
  }

  function openExportModal(markdown, safeBase) {
    closeExportModal();
    if (!document.body) {
      return;
    }
    const restoreFocusTo = document.activeElement;
    const backdropEl = document.createElement('div');
    backdropEl.className = 'kanban-modal-backdrop';

    const modalEl = document.createElement('div');
    modalEl.className = 'kanban-modal export-modal';
    modalEl.setAttribute('role', 'dialog');
    modalEl.setAttribute('aria-modal', 'true');
    modalEl.setAttribute('aria-labelledby', 'export-modal-title');
    modalEl.setAttribute('tabindex', '-1');

    const headerEl = document.createElement('div');
    headerEl.className = 'kanban-modal-header';
    const titleEl = document.createElement('h2');
    titleEl.id = 'export-modal-title';
    titleEl.className = 'kanban-modal-title';
    titleEl.textContent = 'Export Markdown';
    const closeIconBtn = document.createElement('button');
    closeIconBtn.type = 'button';
    closeIconBtn.className = 'icon-btn';
    closeIconBtn.setAttribute('aria-label', 'Close export dialog');
    closeIconBtn.textContent = '×';
    headerEl.appendChild(titleEl);
    headerEl.appendChild(closeIconBtn);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'kanban-modal-body';
    const hintEl = document.createElement('p');
    hintEl.className = 'export-modal-hint';
    hintEl.textContent =
      'Clipboard access was blocked. Copy the Markdown below or download it in a new tab.';
    const textareaEl = document.createElement('textarea');
    textareaEl.className = 'export-modal-textarea';
    textareaEl.value = markdown;
    textareaEl.setAttribute('readonly', '');
    textareaEl.setAttribute('aria-label', 'Exported Markdown');
    bodyEl.appendChild(hintEl);
    bodyEl.appendChild(textareaEl);

    const footerEl = document.createElement('div');
    footerEl.className = 'kanban-modal-footer';
    const spacerEl = document.createElement('span');
    spacerEl.className = 'spacer';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-ghost btn-xs';
    closeBtn.textContent = 'Close';
    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'btn btn-primary btn-xs';
    downloadBtn.textContent = 'Download .md';
    footerEl.appendChild(spacerEl);
    footerEl.appendChild(closeBtn);
    footerEl.appendChild(downloadBtn);

    modalEl.appendChild(headerEl);
    modalEl.appendChild(bodyEl);
    modalEl.appendChild(footerEl);
    backdropEl.appendChild(modalEl);
    document.body.appendChild(backdropEl);

    let closed = false;
    function onKeyDown(event) {
      if (event && event.key === 'Tab') {
        if (typeof trapModalFocus === 'function') {
          trapModalFocus(modalEl, event, document);
        }
        return;
      }
      if (event && event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        if (typeof event.stopPropagation === 'function') {
          event.stopPropagation();
        }
        closeExportModal();
      }
    }

    exportModalCleanup = () => {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKeyDown, true);
      backdropEl.remove();
      const target =
        restoreFocusTo && restoreFocusTo.isConnected !== false ? restoreFocusTo : exportBtnEl;
      if (target && typeof target.focus === 'function') {
        target.focus();
      }
    };

    closeIconBtn.addEventListener('click', closeExportModal);
    closeBtn.addEventListener('click', closeExportModal);
    backdropEl.addEventListener('click', (event) => {
      if (event && event.target === backdropEl) {
        closeExportModal();
      }
    });
    document.addEventListener('keydown', onKeyDown, true);

    downloadBtn.addEventListener('click', () => {
      if (typeof sidecarUi?.downloadBlobSafe !== 'function') {
        showToast('Download unavailable — copy the Markdown from the dialog.');
        return;
      }
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      const filename = `${safeBase}-scratchpad.md`;
      const result = sidecarUi.downloadBlobSafe(blob, filename);
      if (result?.ok && result.method === 'popup') {
        showToast('Opened download in a new tab');
      } else if (result?.ok && result.method === 'anchor') {
        showToast('Download started');
      } else {
        showToast('Download unavailable — copy the Markdown from the dialog.');
      }
    });

    if (typeof textareaEl.focus === 'function') {
      textareaEl.focus();
    }
    if (typeof textareaEl.select === 'function') {
      textareaEl.select();
    }
  }

  function flashButtonLabel(button, temporaryLabel, defaultLabel) {
    button.textContent = temporaryLabel;
    setTimeout(() => {
      if (button.isConnected) {
        button.textContent = defaultLabel;
      }
    }, 1500);
  }

  function positionOpenWithMenu(menuEl, anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      return;
    }
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 360;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 600;
    const menuHeight = menuEl.offsetHeight || 150;
    const rightOffset = Math.max(8, viewportWidth - rect.right);

    menuEl.style.right = `${rightOffset}px`;
    if (rect.bottom + menuHeight + 8 <= viewportHeight) {
      menuEl.style.top = `${rect.bottom + 2}px`;
      menuEl.style.bottom = 'auto';
    } else {
      menuEl.style.bottom = `${Math.max(8, viewportHeight - rect.top + 2)}px`;
      menuEl.style.top = 'auto';
    }
  }

  function renderFilesTabs() {
    const isProject = activeFilesScope === 'project';
    filesTabProjectEl.classList.toggle('is-active', isProject);
    filesTabProjectEl.setAttribute('aria-selected', isProject ? 'true' : 'false');
    filesTabProjectEl.setAttribute('tabindex', isProject ? '0' : '-1');
    filesTabGlobalEl.classList.toggle('is-active', !isProject);
    filesTabGlobalEl.setAttribute('aria-selected', isProject ? 'false' : 'true');
    filesTabGlobalEl.setAttribute('tabindex', isProject ? '-1' : '0');
    if (filesListEl) {
      filesListEl.setAttribute(
        'aria-labelledby',
        isProject ? 'files-tab-project' : 'files-tab-global',
      );
    }
  }

  function selectFilesScope(scope, { moveFocus = false } = {}) {
    const nextScope = scope === 'global' ? 'global' : 'project';
    if (moveFocus) {
      const targetTab = nextScope === 'project' ? filesTabProjectEl : filesTabGlobalEl;
      if (targetTab && typeof targetTab.focus === 'function') {
        targetTab.focus();
      }
    }
    if (activeFilesScope === nextScope) {
      renderFilesTabs();
      return;
    }
    activeFilesScope = nextScope;
    lastFilesVersion = null;
    editingFileName = null;
    openMenuForFile = null;
    filesList = [];
    showFilesStatus('');
    renderFiles();
    void loadFiles(nextScope, activeWorkspaceUri);
  }

  async function previewFileInAgy(file) {
    const uri = filePathToUri(file && file.path ? file.path : '');
    const toggleAuxPane = window.sidecar?.ui?.toggleAuxPane;
    if (typeof toggleAuxPane === 'function' && uri) {
      try {
        await toggleAuxPane({ tabType: 'fileView', uri });
      } catch (err) {
        console.error('Failed to preview file in Antigravity:', err);
        showToast(err?.message || 'Failed to preview file in Antigravity');
      }
      return;
    }
    showToast('Native file preview requires Antigravity; use Open to launch external editor.');
  }

  function restoreOpenMenuFocus(targetFile) {
    if (!targetFile || !filesListEl) return;
    const toggles = filesListEl.querySelectorAll('.open-split-toggle');
    for (const toggle of toggles) {
      if (toggle.getAttribute('data-file') === targetFile || toggle.dataset?.file === targetFile) {
        toggle.focus();
        return;
      }
    }
  }

  function renderEditorSettings() {
    const chosen = editorSettings?.defaultEditor || 'system';
    editorDefaultSelectEl.value = chosen;
    const isCustom = chosen === 'custom';
    editorCustomFormEl.hidden = !isCustom;
    if (isCustom && document.activeElement !== editorCustomInputEl) {
      editorCustomInputEl.value = editorSettings?.customEditorCommand || '';
    }
  }

  function renderFiles() {
    renderFilesTabs();
    while (filesListEl.firstChild) {
      filesListEl.removeChild(filesListEl.firstChild);
    }

    if (!Array.isArray(filesList) || filesList.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'files-empty';
      emptyLi.textContent =
        activeFilesScope === 'project'
          ? 'No project files yet. Drop files here or create one.'
          : 'No global files yet. Drop files here or create one.';
      filesListEl.appendChild(emptyLi);
      return;
    }

    for (const file of filesList) {
      const li = document.createElement('li');
      li.className = 'file-row';

      if (editingFileName === file.name) {
        const editInput = document.createElement('input');
        editInput.type = 'text';
        editInput.className = 'input file-edit-input';
        editInput.value = file.name;
        editInput.setAttribute('aria-label', `Rename ${file.name}`);

        let finished = false;
        const commitRename = async () => {
          if (finished) return;
          finished = true;
          const nextName = editInput.value.trim();
          editingFileName = null;
          if (!nextName || nextName === file.name) {
            renderFiles();
            return;
          }
          await handleRenameFile(file.name, nextName);
        };
        const cancelRename = () => {
          if (finished) return;
          finished = true;
          editingFileName = null;
          renderFiles();
        };

        editInput.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void commitRename();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelRename();
          }
        });
        editInput.addEventListener('blur', () => {
          void commitRename();
        });

        li.appendChild(editInput);
        filesListEl.appendChild(li);
        queueMicrotask(() => {
          editInput.focus();
          editInput.select();
        });
        continue;
      }

      const mainDiv = document.createElement('div');
      mainDiv.className = 'file-main';

      const nameBtn = document.createElement('button');
      nameBtn.type = 'button';
      nameBtn.className = 'file-name';
      nameBtn.textContent = file.name;
      nameBtn.title = `Preview ${file.name} (${file.path})`;
      nameBtn.setAttribute('aria-label', `Preview ${file.name}`);
      nameBtn.addEventListener('click', () => {
        openMenuForFile = null;
        void previewFileInAgy(file);
      });
      mainDiv.appendChild(nameBtn);

      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'file-size';
      sizeSpan.textContent = formatFileSize(file.size);
      mainDiv.appendChild(sizeSpan);

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'file-rename-btn';
      renameBtn.title = 'Rename file';
      renameBtn.setAttribute('aria-label', `Rename ${file.name}`);
      renameBtn.textContent = '✎';
      renameBtn.addEventListener('click', () => {
        openMenuForFile = null;
        editingFileName = file.name;
        renderFiles();
      });
      mainDiv.appendChild(renameBtn);

      li.appendChild(mainDiv);

      const actionsDiv = document.createElement('div');
      actionsDiv.className = 'file-actions';

      const attachBtn = document.createElement('button');
      attachBtn.type = 'button';
      attachBtn.className = 'btn btn-xs file-action-btn';
      attachBtn.title = 'Copy @path mention for chat';
      attachBtn.setAttribute('aria-label', `Attach ${file.name}`);
      attachBtn.textContent = 'Attach';
      attachBtn.addEventListener('click', async () => {
        const mention = formatAttachMention(file.path);
        const copied = await copyTextToClipboard(mention);
        if (copied) {
          flashButtonLabel(attachBtn, 'Copied @', 'Attach');
          showToast('Copied @path mention to clipboard');
        } else {
          showFilesStatus(`Clipboard unavailable. Copy manually: ${mention}`, true, 6000);
        }
      });
      actionsDiv.appendChild(attachBtn);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-xs file-action-btn';
      copyBtn.title = 'Copy file path';
      copyBtn.setAttribute('aria-label', `Copy path for ${file.name}`);
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        const copied = await copyTextToClipboard(file.path);
        if (copied) {
          flashButtonLabel(copyBtn, 'Copied!', 'Copy');
          showToast('Copied file path to clipboard');
        } else {
          showFilesStatus(`Clipboard unavailable. Path: ${file.path}`, true, 6000);
        }
      });
      actionsDiv.appendChild(copyBtn);

      const openSplit = document.createElement('div');
      openSplit.className = 'open-split';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-xs file-action-btn open-split-main';
      openBtn.title = 'Open in default editor';
      openBtn.setAttribute('aria-label', `Open ${file.name}`);
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', () => {
        openMenuForFile = null;
        void handleOpenFile(file.name);
      });
      openSplit.appendChild(openBtn);

      const openToggleBtn = document.createElement('button');
      openToggleBtn.type = 'button';
      openToggleBtn.className = 'btn btn-xs file-action-btn open-split-toggle';
      openToggleBtn.title = 'Open with…';
      openToggleBtn.setAttribute('data-file', file.name);
      openToggleBtn.setAttribute('aria-label', `Open ${file.name} with specific editor`);
      openToggleBtn.setAttribute('aria-haspopup', 'menu');
      openToggleBtn.setAttribute('aria-expanded', openMenuForFile === file.name ? 'true' : 'false');
      openToggleBtn.textContent = '▾';
      openToggleBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openMenuForFile = openMenuForFile === file.name ? null : file.name;
        renderFiles();
      });
      openSplit.appendChild(openToggleBtn);

      if (openMenuForFile === file.name) {
        const menu = document.createElement('div');
        menu.className = 'open-with-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', `Open options for ${file.name}`);

        const menuOptions = [{ id: '__preview__', label: 'Preview in AGY' }, ...OPEN_WITH_EDITORS];

        for (const opt of menuOptions) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'open-with-item';
          item.setAttribute('role', 'menuitem');
          item.textContent = opt.label;
          item.addEventListener('click', (event) => {
            event.stopPropagation();
            openMenuForFile = null;
            renderFiles();
            if (opt.id === '__preview__') {
              void previewFileInAgy(file);
            } else {
              void handleOpenFile(file.name, opt.id);
            }
          });
          menu.appendChild(item);
        }

        menu.addEventListener('keydown', (event) => {
          const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
          if (items.length === 0) return;
          const currentIndex = items.indexOf(document.activeElement);
          let nextIndex = null;
          if (event.key === 'ArrowDown') {
            nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % items.length;
          } else if (event.key === 'ArrowUp') {
            nextIndex =
              currentIndex === -1
                ? items.length - 1
                : (currentIndex - 1 + items.length) % items.length;
          } else if (event.key === 'Home') {
            nextIndex = 0;
          } else if (event.key === 'End') {
            nextIndex = items.length - 1;
          }
          if (nextIndex !== null) {
            event.preventDefault();
            event.stopPropagation();
            items[nextIndex].focus();
          }
        });

        openSplit.appendChild(menu);
        queueMicrotask(() => {
          if (menu.isConnected && openToggleBtn.isConnected) {
            positionOpenWithMenu(menu, openToggleBtn);
            const firstItem = menu.querySelector('[role="menuitem"]');
            if (firstItem) {
              firstItem.focus();
            }
          }
        });
      }

      actionsDiv.appendChild(openSplit);

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'file-delete-btn';
      deleteBtn.title = 'Delete file';
      deleteBtn.setAttribute('aria-label', `Delete file ${file.name}`);
      deleteBtn.textContent = '×';
      deleteBtn.addEventListener('click', () => {
        openMenuForFile = null;
        void handleDeleteFile(file.name);
      });
      actionsDiv.appendChild(deleteBtn);

      li.appendChild(actionsDiv);
      filesListEl.appendChild(li);
    }
  }

  function renderAll({ resetHistory = false } = {}) {
    renderHeader();
    renderWorkspaceSelector();
    renderLinks();
    renderTodos();
    renderFiles();
    renderEditorSettings();
    renderNotes({ resetHistory });
  }

  function closeLinkForm({ restoreFocus = false } = {}) {
    linkFormEl.hidden = true;
    toggleLinkFormBtnEl.setAttribute('aria-expanded', 'false');
    linkLabelInputEl.value = '';
    linkUrlInputEl.value = '';
    linkErrorEl.textContent = '';
    linkErrorEl.hidden = true;
    if (
      restoreFocus &&
      toggleLinkFormBtnEl &&
      toggleLinkFormBtnEl.isConnected !== false &&
      typeof toggleLinkFormBtnEl.focus === 'function'
    ) {
      toggleLinkFormBtnEl.focus();
    }
  }

  function openLinkForm() {
    linkFormEl.hidden = false;
    toggleLinkFormBtnEl.setAttribute('aria-expanded', 'true');
    linkErrorEl.textContent = '';
    linkErrorEl.hidden = true;
    linkLabelInputEl.focus();
  }

  function closeNewFileForm({ restoreFocus = false } = {}) {
    fileNewFormEl.hidden = true;
    fileNewBtnEl.setAttribute('aria-expanded', 'false');
    fileNewNameInputEl.value = '';
    fileNewContentInputEl.value = '';
    fileNewErrorEl.textContent = '';
    fileNewErrorEl.hidden = true;
    if (
      restoreFocus &&
      fileNewBtnEl &&
      fileNewBtnEl.isConnected !== false &&
      typeof fileNewBtnEl.focus === 'function'
    ) {
      fileNewBtnEl.focus();
    }
  }

  function openNewFileForm() {
    closePathImportForm();
    closeEditorSettingsPanel();
    fileNewFormEl.hidden = false;
    fileNewBtnEl.setAttribute('aria-expanded', 'true');
    fileNewErrorEl.textContent = '';
    fileNewErrorEl.hidden = true;
    fileNewNameInputEl.focus();
  }

  function closePathImportForm({ restoreFocus = false } = {}) {
    filePathFormEl.hidden = true;
    filePathBtnEl.setAttribute('aria-expanded', 'false');
    filePathInputEl.value = '';
    filePathErrorEl.textContent = '';
    filePathErrorEl.hidden = true;
    if (
      restoreFocus &&
      filePathBtnEl &&
      filePathBtnEl.isConnected !== false &&
      typeof filePathBtnEl.focus === 'function'
    ) {
      filePathBtnEl.focus();
    }
  }

  function openPathImportForm() {
    closeNewFileForm();
    closeEditorSettingsPanel();
    filePathFormEl.hidden = false;
    filePathBtnEl.setAttribute('aria-expanded', 'true');
    filePathErrorEl.textContent = '';
    filePathErrorEl.hidden = true;
    filePathInputEl.focus();
  }

  function closeEditorSettingsPanel({ restoreFocus = false } = {}) {
    editorSettingsPanelEl.hidden = true;
    editorSettingsBtnEl.setAttribute('aria-expanded', 'false');
    editorSettingsErrorEl.textContent = '';
    editorSettingsErrorEl.hidden = true;
    if (
      restoreFocus &&
      editorSettingsBtnEl &&
      editorSettingsBtnEl.isConnected !== false &&
      typeof editorSettingsBtnEl.focus === 'function'
    ) {
      editorSettingsBtnEl.focus();
    }
  }

  function openEditorSettingsPanel() {
    closeNewFileForm();
    closePathImportForm();
    renderEditorSettings();
    editorSettingsPanelEl.hidden = false;
    editorSettingsBtnEl.setAttribute('aria-expanded', 'true');
    editorSettingsErrorEl.textContent = '';
    editorSettingsErrorEl.hidden = true;
    if (editorDefaultSelectEl && typeof editorDefaultSelectEl.focus === 'function') {
      editorDefaultSelectEl.focus();
    }
  }

  function closeAllFilePanels() {
    closeNewFileForm();
    closePathImportForm();
    closeEditorSettingsPanel();
  }

  async function loadFiles(scope = activeFilesScope, workspaceUri = activeWorkspaceUri) {
    if (scope === 'project' && !workspaceUri) {
      filesList = [];
      renderFiles();
      return;
    }

    const seq = ++filesLoadSeq;
    const params = new URLSearchParams({ scope, includeSettings: '1' });
    if (scope === 'project' && workspaceUri) {
      params.set('workspaceUri', workspaceUri);
    }

    try {
      const filesRes = await sidecarConditionalRequest(`/api/files?${params.toString()}`);
      if (seq !== filesLoadSeq || scope !== activeFilesScope) return;
      if (scope === 'project' && workspaceUri !== activeWorkspaceUri) return;

      lastFilesVersion = filesRes.version;
      const data = filesRes.data;
      filesList = Array.isArray(data?.files) ? data.files : [];
      if (data?.settings && typeof data.settings === 'object') {
        editorSettings = {
          defaultEditor: data.settings.defaultEditor || 'system',
          customEditorCommand: data.settings.customEditorCommand || '',
        };
        renderEditorSettings();
      }
      renderFiles();
    } catch (err) {
      if (seq !== filesLoadSeq || scope !== activeFilesScope) return;
      console.error('Failed to load files:', err);
      showFilesStatus(err.message || 'Failed to load files', true, 0);
    }
  }

  async function handleRenameFile(filename, newFilename) {
    const targetScope = activeFilesScope;
    const targetUri = activeWorkspaceUri;
    if (targetScope === 'project' && !targetUri) return;

    try {
      const res = await postJson('/api/files/rename', {
        ...fileScopePayload(targetScope, targetUri),
        filename,
        newFilename,
      });
      if (targetScope !== activeFilesScope) return;
      if (targetScope === 'project' && targetUri !== activeWorkspaceUri) return;
      filesList = Array.isArray(res?.files) ? res.files : filesList;
      renderFiles();
    } catch (err) {
      console.error('Failed to rename file:', err);
      showFilesStatus(err.message || 'Failed to rename file', true, 5000);
      renderFiles();
    }
  }

  async function handleDeleteFile(filename) {
    const targetScope = activeFilesScope;
    const targetUri = activeWorkspaceUri;
    if (targetScope === 'project' && !targetUri) return;

    try {
      const res = await postJson('/api/files/delete', {
        ...fileScopePayload(targetScope, targetUri),
        filename,
      });
      if (targetScope !== activeFilesScope) return;
      if (targetScope === 'project' && targetUri !== activeWorkspaceUri) return;
      filesList = Array.isArray(res?.files) ? res.files : [];
      renderFiles();
    } catch (err) {
      console.error('Failed to delete file:', err);
      showFilesStatus(err.message || 'Failed to delete file', true, 5000);
    }
  }

  async function handleOpenFile(filename, editorOverride) {
    const targetScope = activeFilesScope;
    const targetUri = activeWorkspaceUri;
    if (targetScope === 'project' && !targetUri) return;

    const payload = {
      ...fileScopePayload(targetScope, targetUri),
      filename,
    };
    if (editorOverride) {
      payload.editor = editorOverride;
    }

    try {
      await postJson('/api/files/open', payload);
    } catch (err) {
      console.error('Failed to open file:', err);
      showFilesStatus(err.message || 'Failed to open file in editor', true, 5000);
    }
  }

  async function handleUploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const targetScope = activeFilesScope;
    const targetUri = activeWorkspaceUri;
    if (targetScope === 'project' && !targetUri) {
      showFilesStatus('Open a workspace before uploading project files.', true, 4000);
      return;
    }

    const errors = [];
    const validFiles = [];
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) {
        errors.push(`"${file.name}" exceeds 10 MB limit`);
      } else {
        validFiles.push(file);
      }
    }

    let savedCount = 0;
    let nextIdx = 0;

    async function uploadWorker() {
      while (nextIdx < validFiles.length) {
        const file = validFiles[nextIdx];
        nextIdx += 1;
        try {
          const buffer = await file.arrayBuffer();
          const content = arrayBufferToBase64(buffer);
          await postJson('/api/files/save', {
            ...fileScopePayload(targetScope, targetUri),
            filename: file.name,
            content,
            encoding: 'base64',
            includeListing: false,
          });
          savedCount += 1;
        } catch (err) {
          errors.push(`"${file.name}": ${err.message || 'upload failed'}`);
        }
      }
    }

    const workerCount = Math.min(UPLOAD_CONCURRENCY, validFiles.length);
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));
    }

    const isSameTarget = () =>
      targetScope === activeFilesScope &&
      (targetScope !== 'project' || targetUri === activeWorkspaceUri);

    if (savedCount > 0 && isSameTarget()) {
      const seq = ++filesLoadSeq;
      const params = new URLSearchParams({ scope: targetScope });
      if (targetScope === 'project' && targetUri) {
        params.set('workspaceUri', targetUri);
      }
      try {
        const data = await sidecarRequest(`/api/files?${params.toString()}`);
        if (seq === filesLoadSeq && isSameTarget()) {
          filesList = Array.isArray(data?.files) ? data.files : filesList;
          renderFiles();
        }
      } catch (err) {
        console.error('Failed to refresh files after upload:', err);
        errors.push(err.message || 'Failed to refresh file list');
      }
    }

    if (errors.length > 0) {
      showFilesStatus(errors.join('; '), true, 6000);
    } else if (savedCount > 0) {
      showFilesStatus(savedCount === 1 ? 'File saved' : `${savedCount} files saved`, false, 2000);
    }
  }

  async function saveEditorSettings(defaultEditor, customEditorCommand) {
    editorSettingsErrorEl.hidden = true;
    editorSettingsErrorEl.textContent = '';

    try {
      const res = await postJson('/api/settings', {
        defaultEditor,
        customEditorCommand,
      });
      if (res?.settings) {
        editorSettings = {
          defaultEditor: res.settings.defaultEditor || 'system',
          customEditorCommand: res.settings.customEditorCommand || '',
        };
      }
      renderEditorSettings();
      showFilesStatus('Editor preference saved', false, 2000);
    } catch (err) {
      editorSettingsErrorEl.textContent = err.message || 'Failed to save editor setting';
      editorSettingsErrorEl.hidden = false;
    }
  }

  async function applyMutation(fn) {
    if (!activeWorkspaceUri) return;
    const targetUri = activeWorkspaceUri;
    setStatus('saving', 'Saving…');
    try {
      const updated = await fn(targetUri);
      if (targetUri !== activeWorkspaceUri) return;
      scratchpad = updated;
      todosRenderDeferred = false;
      renderHeader();
      renderLinks();
      renderTodos();
      lastRenderedScratchpadSig = scratchpadRenderSignature(scratchpad);
      setStatus('saved', 'Saved');
      scheduleNextPoll();
    } catch (err) {
      if (targetUri === activeWorkspaceUri) {
        setStatus('error', 'Error');
      }
      throw err;
    }
  }

  async function handleDeleteLink(id) {
    try {
      await applyMutation((uri) => postJson('/api/links/delete', { workspaceUri: uri, id }));
    } catch (err) {
      console.error('Failed to delete link:', err);
      showToast(err?.message || 'Failed to remove link');
    }
  }

  async function handleToggleTodo(id, done) {
    try {
      await applyMutation((uri) => postJson('/api/todos/toggle', { workspaceUri: uri, id, done }));
    } catch (err) {
      console.error('Failed to toggle todo:', err);
      showToast(err?.message || 'Failed to update todo');
    }
  }

  async function handleUpdateTodo(id, textOrPatch) {
    const payload =
      textOrPatch && typeof textOrPatch === 'object'
        ? { id, ...textOrPatch }
        : { id, text: textOrPatch };
    try {
      await applyMutation(async (uri) => {
        const updated = await postJson('/api/todos/update', { workspaceUri: uri, ...payload });
        if (editingTodoId === id) {
          editingTodoId = null;
        }
        return updated;
      });
      return true;
    } catch (err) {
      console.error('Failed to update todo:', err);
      showToast(err?.message || 'Failed to update todo');
      return false;
    }
  }

  async function handleDeleteTodo(id) {
    try {
      await applyMutation(async (uri) => {
        const updated = await postJson('/api/todos/delete', { workspaceUri: uri, id });
        if (editingTodoId === id) {
          editingTodoId = null;
        }
        return updated;
      });
    } catch (err) {
      console.error('Failed to delete todo:', err);
      showToast(err?.message || 'Failed to delete todo');
    }
  }

  function resetWorkspaceState() {
    scratchpad = null;
    lastRenderedScratchpadSig = '';
    lastScratchpadVersion = null;
    lastFilesVersion = null;
    editingTodoId = null;
    todosRenderDeferred = false;
    if (deferredFlushTimer !== null) {
      clearTimeout(deferredFlushTimer);
      deferredFlushTimer = null;
    }
    closeExportModal();
    closeTodoDetails();
    destroyInlineTodoEditor();
    kanbanBoard?.resetTransientState({ closeDrawer: true });
    if (lanesToggleBtnEl) {
      lanesToggleBtnEl.setAttribute('aria-expanded', 'false');
    }
    editingFileName = null;
    openMenuForFile = null;
    filesList = [];
    notesEditor.setValue('', { resetHistory: true });
    notesEditor.setDisabled(true);
    closeLinkForm();
    closeAllFilePanels();
    showFilesStatus('');
  }

  async function switchWorkspace(nextUri) {
    await autosaver.flush().catch((err) => {
      console.error('Failed to flush notes before workspace switch:', err);
    });

    const seq = ++loadSeq;
    activeWorkspaceUri = nextUri;
    resetWorkspaceState();
    setViewState('app');
    renderHeader();
    renderWorkspaceSelector();
    renderLinks();
    renderTodos();
    renderFiles();
    setStatus('saving', 'Loading…');

    const filesPromise = loadFiles(activeFilesScope, nextUri);

    try {
      const scratchpadRes = await sidecarConditionalRequest(
        `/api/scratchpad?workspaceUri=${encodeURIComponent(nextUri)}`,
      );
      if (seq !== loadSeq || nextUri !== activeWorkspaceUri) return;
      lastScratchpadVersion = scratchpadRes.version;
      scratchpad = scratchpadRes.data;
      notesEditor.setDisabled(false);
      renderAll({ resetHistory: true });
      lastRenderedScratchpadSig = scratchpadRenderSignature(scratchpad);
      lastOkAt = Date.now();
      setLiveStale(false);
      setStatus('saved', 'Saved');
      scheduleNextPoll();
    } catch (err) {
      if (seq !== loadSeq || nextUri !== activeWorkspaceUri) return;
      console.error('Failed to load scratchpad:', err);
      setStatus('error', 'Load failed');
      setViewState('error', err?.message || DEFAULT_ERROR_MESSAGE);
    }

    await filesPromise;
  }

  async function refreshActiveWorkspace() {
    if (refreshInFlight) return;
    if (errorStateEl && !errorStateEl.hidden) return;
    if (!activeWorkspaceUri && activeFilesScope === 'project') return;
    if (isHidden()) {
      wasHidden = true;
    }

    refreshInFlight = true;
    const targetUri = activeWorkspaceUri;
    const targetScope = activeFilesScope;
    const startLoadSeq = loadSeq;
    const startFilesLoadSeq = filesLoadSeq;
    const reqFilesVersion = lastFilesVersion;
    const reqScratchpadVersion = lastScratchpadVersion;
    let anySucceeded = false;
    let anyFailed = false;

    try {
      const params = new URLSearchParams({ scope: targetScope, includeSettings: '0' });
      if (targetScope === 'project' && targetUri) {
        params.set('workspaceUri', targetUri);
      }
      if (reqFilesVersion) {
        params.set('version', reqFilesVersion);
      }

      const filesRefresh = (async () => {
        try {
          const filesRes = await sidecarConditionalRequest(`/api/files?${params.toString()}`, {
            version: reqFilesVersion,
          });
          anySucceeded = true;
          if (
            targetScope === activeFilesScope &&
            startFilesLoadSeq === filesLoadSeq &&
            (targetScope !== 'project' || targetUri === activeWorkspaceUri)
          ) {
            if (filesRes.version) {
              lastFilesVersion = filesRes.version;
            }
            if (!filesRes.unchanged) {
              const nextFiles = Array.isArray(filesRes.data?.files) ? filesRes.data.files : [];
              if (
                !editingFileName &&
                !openMenuForFile &&
                haveFilesListChanged(filesList, nextFiles)
              ) {
                filesList = nextFiles;
                renderFiles();
              }
            }
          }
        } catch (err) {
          anyFailed = true;
          console.error('Failed to refresh files:', err);
        }
      })();

      const scratchpadParams = targetUri ? new URLSearchParams({ workspaceUri: targetUri }) : null;
      if (scratchpadParams && reqScratchpadVersion) {
        scratchpadParams.set('version', reqScratchpadVersion);
      }

      const scratchpadRefresh =
        targetUri && targetUri === activeWorkspaceUri && startLoadSeq === loadSeq
          ? (async () => {
              try {
                const scratchpadRes = await sidecarConditionalRequest(
                  `/api/scratchpad?${scratchpadParams.toString()}`,
                  { version: reqScratchpadVersion },
                );
                anySucceeded = true;
                if (targetUri === activeWorkspaceUri && startLoadSeq === loadSeq) {
                  if (scratchpadRes.version) {
                    lastScratchpadVersion = scratchpadRes.version;
                  }
                  if (!scratchpadRes.unchanged && scratchpadRes.data) {
                    const nextScratchpad = scratchpadRes.data;
                    const nextSig = scratchpadRenderSignature(nextScratchpad);
                    scratchpad = nextScratchpad;
                    notesEditor.setDisabled(false);
                    if (nextSig !== lastRenderedScratchpadSig) {
                      renderHeader();
                      renderLinks();
                      if (!editingTodoId && !kanbanBoard?.isInteractionActive()) {
                        todosRenderDeferred = false;
                        renderTodos();
                      } else {
                        todosRenderDeferred = true;
                      }
                      lastRenderedScratchpadSig = nextSig;
                    }
                    if (
                      shouldApplyNotesRefresh({
                        isFocused: notesEditor.isFocused(),
                        hasPending: autosaver.hasPending(),
                      })
                    ) {
                      renderNotes();
                    }
                  }
                }
              } catch (err) {
                anyFailed = true;
                console.error('Failed to refresh scratchpad:', err);
              }
            })()
          : Promise.resolve();

      await Promise.all([filesRefresh, scratchpadRefresh]);

      if (!isHidden()) {
        if (!anyFailed && anySucceeded) {
          lastOkAt = Date.now();
          setLiveStale(false);
        } else if (anyFailed) {
          evaluateStaleState();
        }
      }
    } finally {
      refreshInFlight = false;
    }
  }

  function enqueueWorkspaceUris(rawUris) {
    workspaceQueue = workspaceQueue
      .catch(() => {})
      .then(async () => {
        const nextList = Array.isArray(rawUris) ? rawUris.filter(Boolean) : [];
        workspaceUris = nextList;

        if (nextList.length === 0) {
          await autosaver.flush().catch((err) => {
            console.error('Failed to flush notes before clearing workspace:', err);
          });
          loadSeq++;
          filesLoadSeq++;
          activeWorkspaceUri = null;
          resetWorkspaceState();
          setViewState('empty');
          return;
        }

        const targetUri = nextList.includes(activeWorkspaceUri) ? activeWorkspaceUri : nextList[0];

        if (targetUri !== activeWorkspaceUri) {
          await switchWorkspace(targetUri);
        } else {
          renderWorkspaceSelector();
        }
      });
    return workspaceQueue;
  }

  workspaceSelectEl.addEventListener('change', () => {
    const chosen = workspaceSelectEl.value;
    if (chosen && chosen !== activeWorkspaceUri) {
      workspaceQueue = workspaceQueue.catch(() => {}).then(() => switchWorkspace(chosen));
    }
  });

  toggleLinkFormBtnEl.addEventListener('click', () => {
    if (linkFormEl.hidden) {
      openLinkForm();
    } else {
      closeLinkForm();
    }
  });

  linkCancelBtnEl.addEventListener('click', () => {
    closeLinkForm({ restoreFocus: true });
  });

  linkFormEl.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeLinkForm({ restoreFocus: true });
    }
  });

  linkFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!activeWorkspaceUri) return;

    const label = linkLabelInputEl.value.trim();
    const url = linkUrlInputEl.value.trim();
    if (!url) return;

    linkErrorEl.hidden = true;
    linkErrorEl.textContent = '';

    try {
      await applyMutation((uri) => postJson('/api/links/add', { workspaceUri: uri, label, url }));
      closeLinkForm({ restoreFocus: true });
    } catch (err) {
      linkErrorEl.textContent = err.message || 'Invalid link URL';
      linkErrorEl.hidden = false;
    }
  });

  async function selectTodosMode(mode, { moveFocus = false } = {}) {
    const nextMode = mode === 'kanban' ? 'kanban' : 'list';
    if (moveFocus) {
      const targetTab = nextMode === 'kanban' ? todosModeKanbanEl : todosModeListEl;
      if (targetTab && typeof targetTab.focus === 'function') {
        targetTab.focus();
      }
    }
    if (nextMode === currentTodosMode) {
      syncTodosModeUi(nextMode);
      return;
    }
    if (!activeWorkspaceUri) {
      syncTodosModeUi(nextMode);
      return;
    }
    if (nextMode === 'kanban') {
      editingTodoId = null;
      destroyInlineTodoEditor();
      todosRenderDeferred = false;
    } else {
      kanbanBoard?.resetTransientState({ closeDrawer: true });
      if (lanesToggleBtnEl) {
        lanesToggleBtnEl.setAttribute('aria-expanded', 'false');
      }
    }
    try {
      await applyMutation((uri) =>
        postJson('/api/board/configure', { workspaceUri: uri, mode: nextMode }),
      );
    } catch (err) {
      console.error('Failed to switch todo view mode:', err);
      showToast(err?.message || 'Failed to switch view mode');
      renderTodos();
    }
  }

  if (todosModeListEl) {
    todosModeListEl.addEventListener('click', () => {
      void selectTodosMode('list');
    });
  }

  if (todosModeKanbanEl) {
    todosModeKanbanEl.addEventListener('click', () => {
      void selectTodosMode('kanban');
    });
  }

  function bindRovingTablist(tablistEl, tabs, getActiveValue, onSelect) {
    if (!tablistEl) return;
    tablistEl.addEventListener('keydown', (event) => {
      const targetIndex =
        event.target != null ? tabs.findIndex((tab) => tab.el === event.target) : -1;
      const currentIndex =
        targetIndex !== -1
          ? targetIndex
          : Math.max(
              0,
              tabs.findIndex((tab) => tab.value === getActiveValue()),
            );
      let nextIndex = null;
      if (event.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % tabs.length;
      } else if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = tabs.length - 1;
      }
      if (nextIndex !== null) {
        event.preventDefault();
        event.stopPropagation();
        onSelect(tabs[nextIndex].value, { moveFocus: true });
      }
    });
  }

  bindRovingTablist(
    todosModeTabsEl,
    [
      { value: 'list', el: todosModeListEl },
      { value: 'kanban', el: todosModeKanbanEl },
    ],
    () => currentTodosMode,
    (mode, opts) => {
      void selectTodosMode(mode, opts);
    },
  );

  if (lanesToggleBtnEl && kanbanBoard) {
    lanesToggleBtnEl.addEventListener('click', () => {
      kanbanBoard.toggleLanesDrawer();
      lanesToggleBtnEl.setAttribute(
        'aria-expanded',
        kanbanBoard.isLanesDrawerOpen() ? 'true' : 'false',
      );
    });
  }

  function closeTodoDetails() {
    if (todoDescWrapEl) {
      todoDescWrapEl.hidden = true;
    }
    if (todoDetailsToggleEl) {
      todoDetailsToggleEl.setAttribute('aria-expanded', 'false');
    }
  }

  if (todoDetailsToggleEl && todoDescWrapEl) {
    todoDetailsToggleEl.addEventListener('click', () => {
      const willOpen = todoDescWrapEl.hidden;
      todoDescWrapEl.hidden = !willOpen;
      todoDetailsToggleEl.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (willOpen && todoDescInputEl && typeof todoDescInputEl.focus === 'function') {
        todoDescInputEl.focus();
      }
    });
  }

  async function submitTodoAddForm() {
    const targetUri = activeWorkspaceUri;
    if (!targetUri) return;

    const text = todoInputEl.value.trim();
    if (!text) return;
    const description = todoDescInputEl ? todoDescInputEl.value.trim() : '';

    todoInputEl.value = '';
    if (todoDescInputEl) {
      todoDescInputEl.value = '';
    }
    try {
      const payload = description ? { text, description } : { text };
      await applyMutation((uri) => postJson('/api/todos/add', { workspaceUri: uri, ...payload }));
      closeTodoDetails();
    } catch (err) {
      if (activeWorkspaceUri === targetUri) {
        todoInputEl.value = text;
        if (todoDescInputEl) {
          todoDescInputEl.value = description;
        }
      }
      console.error('Failed to add todo:', err);
      showToast(err?.message || 'Failed to add todo');
    }
  }

  todoAddFormEl.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitTodoAddForm();
  });

  if (todoDescInputEl) {
    todoDescInputEl.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        void submitTodoAddForm();
      }
    });
  }

  clearDoneBtnEl.addEventListener('click', async () => {
    try {
      await applyMutation(async (uri) => {
        const updated = await postJson('/api/todos/clear-done', { workspaceUri: uri });
        if (
          editingTodoId !== null &&
          Array.isArray(updated?.todos) &&
          !updated.todos.some((todo) => todo.id === editingTodoId)
        ) {
          editingTodoId = null;
        }
        return updated;
      });
    } catch (err) {
      console.error('Failed to clear completed todos:', err);
      showToast(err?.message || 'Failed to clear completed todos');
    }
  });

  filesTabProjectEl.addEventListener('click', () => {
    selectFilesScope('project');
  });

  filesTabGlobalEl.addEventListener('click', () => {
    selectFilesScope('global');
  });

  bindRovingTablist(
    filesTabListEl,
    [
      { value: 'project', el: filesTabProjectEl },
      { value: 'global', el: filesTabGlobalEl },
    ],
    () => activeFilesScope,
    (scope, opts) => {
      selectFilesScope(scope, opts);
    },
  );

  fileNewBtnEl.addEventListener('click', () => {
    if (fileNewFormEl.hidden) {
      openNewFileForm();
    } else {
      closeNewFileForm();
    }
  });

  fileNewCancelBtnEl.addEventListener('click', () => {
    closeNewFileForm({ restoreFocus: true });
  });

  fileNewFormEl.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeNewFileForm({ restoreFocus: true });
    }
  });

  fileNewFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    const targetScope = activeFilesScope;
    const targetUri = activeWorkspaceUri;
    if (targetScope === 'project' && !targetUri) return;

    const filename = normalizeNewMarkdownFilename(fileNewNameInputEl.value);
    if (!filename) {
      fileNewErrorEl.textContent = 'Filename is required';
      fileNewErrorEl.hidden = false;
      return;
    }

    const content = fileNewContentInputEl.value || '';
    fileNewErrorEl.hidden = true;
    fileNewErrorEl.textContent = '';

    try {
      const res = await postJson('/api/files/save', {
        ...fileScopePayload(targetScope, targetUri),
        filename,
        content,
        encoding: 'utf8',
      });
      if (
        targetScope === activeFilesScope &&
        (targetScope !== 'project' || targetUri === activeWorkspaceUri)
      ) {
        filesList = Array.isArray(res?.files) ? res.files : filesList;
        renderFiles();
      }
      closeNewFileForm({ restoreFocus: true });
    } catch (err) {
      fileNewErrorEl.textContent = err.message || 'Failed to save file';
      fileNewErrorEl.hidden = false;
    }
  });

  fileUploadBtnEl.addEventListener('click', () => {
    fileUploadInputEl.click();
  });

  fileUploadInputEl.addEventListener('change', async () => {
    const files = fileUploadInputEl.files;
    await handleUploadFiles(files);
    fileUploadInputEl.value = '';
  });

  filePathBtnEl.addEventListener('click', () => {
    if (filePathFormEl.hidden) {
      openPathImportForm();
    } else {
      closePathImportForm();
    }
  });

  filePathCancelBtnEl.addEventListener('click', () => {
    closePathImportForm({ restoreFocus: true });
  });

  filePathFormEl.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePathImportForm({ restoreFocus: true });
    }
  });

  filePathFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    const targetScope = activeFilesScope;
    const targetUri = activeWorkspaceUri;
    if (targetScope === 'project' && !targetUri) return;

    const sourcePath = filePathInputEl.value.trim();
    if (!sourcePath) {
      filePathErrorEl.textContent = 'Source file path is required';
      filePathErrorEl.hidden = false;
      return;
    }

    filePathErrorEl.hidden = true;
    filePathErrorEl.textContent = '';

    try {
      const res = await postJson('/api/files/import', {
        ...fileScopePayload(targetScope, targetUri),
        sourcePath,
      });
      if (
        targetScope === activeFilesScope &&
        (targetScope !== 'project' || targetUri === activeWorkspaceUri)
      ) {
        filesList = Array.isArray(res?.files) ? res.files : filesList;
        renderFiles();
      }
      closePathImportForm({ restoreFocus: true });
    } catch (err) {
      filePathErrorEl.textContent = err.message || 'Failed to import file';
      filePathErrorEl.hidden = false;
    }
  });

  editorSettingsBtnEl.addEventListener('click', () => {
    if (editorSettingsPanelEl.hidden) {
      openEditorSettingsPanel();
    } else {
      closeEditorSettingsPanel();
    }
  });

  editorSettingsPanelEl.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeEditorSettingsPanel({ restoreFocus: true });
    }
  });

  editorDefaultSelectEl.addEventListener('change', () => {
    const chosen = editorDefaultSelectEl.value;
    editorSettingsErrorEl.hidden = true;
    editorSettingsErrorEl.textContent = '';

    if (chosen === 'custom') {
      editorCustomFormEl.hidden = false;
      editorCustomInputEl.value = editorSettings?.customEditorCommand || '';
      editorCustomInputEl.focus();
      return;
    }

    editorCustomFormEl.hidden = true;
    void saveEditorSettings(chosen, editorSettings?.customEditorCommand || '');
  });

  editorCustomFormEl.addEventListener('submit', (event) => {
    event.preventDefault();
    const cmd = editorCustomInputEl.value.trim();
    if (!cmd) {
      editorSettingsErrorEl.textContent = 'Custom editor command is required';
      editorSettingsErrorEl.hidden = false;
      return;
    }
    void saveEditorSettings('custom', cmd);
  });

  function hasFileTransfer(event) {
    const types = event?.dataTransfer?.types;
    return Boolean(types && Array.from(types).includes('Files'));
  }

  filesSectionEl.addEventListener('dragenter', (event) => {
    if (!hasFileTransfer(event)) return;
    event.preventDefault();
    dragDepth += 1;
    filesSectionEl.classList.add('is-drag-over');
    filesDropHintEl.hidden = false;
  });

  filesSectionEl.addEventListener('dragover', (event) => {
    if (!hasFileTransfer(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  });

  filesSectionEl.addEventListener('dragleave', (event) => {
    if (!hasFileTransfer(event)) return;
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      filesSectionEl.classList.remove('is-drag-over');
      filesDropHintEl.hidden = true;
    }
  });

  filesSectionEl.addEventListener('drop', (event) => {
    if (!hasFileTransfer(event)) return;
    event.preventDefault();
    dragDepth = 0;
    filesSectionEl.classList.remove('is-drag-over');
    filesDropHintEl.hidden = true;
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      void handleUploadFiles(files);
    }
  });

  document.addEventListener('click', (event) => {
    if (!openMenuForFile) return;
    if (event.target instanceof Element && event.target.closest('.open-split')) {
      return;
    }
    openMenuForFile = null;
    renderFiles();
  });

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && openMenuForFile !== null) {
        event.preventDefault();
        event.stopPropagation();
        const targetFile = openMenuForFile;
        openMenuForFile = null;
        renderFiles();
        restoreOpenMenuFocus(targetFile);
      }
    },
    true,
  );

  filesListEl.addEventListener('scroll', () => {
    if (openMenuForFile !== null) {
      openMenuForFile = null;
      renderFiles();
    }
  });

  appShellEl.addEventListener('scroll', () => {
    if (openMenuForFile !== null) {
      openMenuForFile = null;
      renderFiles();
    }
  });

  window.addEventListener(
    'scroll',
    () => {
      updateHeaderStuck();
      if (openMenuForFile !== null) {
        openMenuForFile = null;
        renderFiles();
      }
    },
    { passive: true },
  );

  if (errorRetryBtnEl) {
    errorRetryBtnEl.addEventListener('click', () => {
      if (activeWorkspaceUri) {
        void switchWorkspace(activeWorkspaceUri);
      }
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || document.visibilityState === 'hidden') {
      void autosaver.flush().catch((err) => {
        console.error('Failed to flush notes on visibilitychange:', err);
      });
    }
    handleVisibilityWake();
  });

  window.addEventListener('resize', () => {
    if (isHidden()) {
      wasHidden = true;
      scheduleNextPoll();
    }
    if (resizeRafId !== null || resizeFallbackTimer !== null) {
      return;
    }
    const run = () => {
      resizeRafId = null;
      resizeFallbackTimer = null;
      handleVisibilityWake();
    };
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : null;
    if (raf) {
      resizeRafId = raf(run);
    } else {
      resizeFallbackTimer = setTimeout(run, 16);
    }
  });

  window.addEventListener('focus', () => {
    if (isHidden()) {
      wasHidden = true;
      return;
    }
    if (wasHidden) {
      handleVisibilityWake();
      return;
    }
    void refreshActiveWorkspace().finally(() => {
      scheduleNextPoll();
    });
  });

  scheduleNextPoll();

  window.addEventListener('beforeunload', () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (deferredFlushTimer !== null) {
      clearTimeout(deferredFlushTimer);
      deferredFlushTimer = null;
    }
    if (resizeRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = null;
    }
    if (resizeFallbackTimer !== null) {
      clearTimeout(resizeFallbackTimer);
      resizeFallbackTimer = null;
    }
    closeExportModal();
    void autosaver.flush();
  });

  exportBtnEl.addEventListener('click', async () => {
    if (!scratchpad) return;
    const current = {
      ...scratchpad,
      notes: notesEditor.getValue(),
    };
    const markdown = formatMarkdown(current);
    const safeBase =
      (current.displayName || 'scratchpad')
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'scratchpad';

    const copied = await copyTextToClipboard(markdown);
    if (!copied) {
      openExportModal(markdown, safeBase);
      showToast('Clipboard unavailable — copy or download Markdown');
      return;
    }

    exportBtnEl.textContent = 'Copied!';
    showToast('Copied Markdown to clipboard');
    if (exportResetTimer) {
      clearTimeout(exportResetTimer);
    }
    exportResetTimer = setTimeout(() => {
      exportBtnEl.textContent = 'Export .md';
      exportResetTimer = null;
    }, 1500);
  });

  let hasHostWorkspace = false;

  function showEmptyStateDetail(message) {
    const descEl = emptyStateEl?.querySelector('.empty-description');
    if (descEl) {
      descEl.textContent = message;
    }
  }

  async function resolveWorkspaceFromConversation() {
    const cid =
      window.sidecar?.conversationId ||
      new URLSearchParams(window.location?.search || '').get('conversationId') ||
      '';
    const getMeta = window.sidecar?.agent?.getConversationMetadata;
    if (!cid || typeof getMeta !== 'function') {
      return [];
    }
    try {
      const data = await getMeta(cid);
      return extractWorkspaceUrisFromMetadata(data);
    } catch (err) {
      console.error('Failed to resolve workspace from conversation metadata:', err);
      if (workspaceUris.length === 0) {
        const detail = err instanceof Error ? err.message : String(err);
        showEmptyStateDetail(
          `Unable to read workspace metadata (${detail}). Try toggling the plugin or reopening the pane.`,
        );
      }
      return [];
    }
  }

  if (window.sidecar?.onWorkspaceChange) {
    window.sidecar.onWorkspaceChange((uris) => {
      const list = Array.isArray(uris) ? uris.filter(Boolean) : [];
      if (list.length > 0 || hasHostWorkspace) {
        hasHostWorkspace = true;
        void enqueueWorkspaceUris(list);
      }
    });
  }

  if (window.sidecar?.getWorkspaceUris) {
    window.sidecar.getWorkspaceUris().then((uris) => {
      const list = Array.isArray(uris) ? uris.filter(Boolean) : [];
      if (list.length > 0) {
        hasHostWorkspace = true;
        void enqueueWorkspaceUris(list);
      } else if (workspaceUris.length === 0) {
        void enqueueWorkspaceUris([]);
      }
    });
  }

  void resolveWorkspaceFromConversation().then((uris) => {
    if (uris.length > 0 && workspaceUris.length === 0) {
      void enqueueWorkspaceUris(uris);
    } else if (!window.sidecar?.getWorkspaceUris && uris.length === 0) {
      void enqueueWorkspaceUris([]);
    }
  });
})();
