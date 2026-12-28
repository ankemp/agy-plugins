/**
 * Modular Kanban board component for AGY Todo auxiliary pane (and future sidebar reuse).
 * Exposed as window.AGYTodoBoard in classic script tags and CommonJS module.exports in Node.
 */
((root, factory) => {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else {
    const api = factory(root);
    root.AGYTodoBoard = api;
    if (root?.window && root.window !== root) {
      root.window.AGYTodoBoard = api;
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, (root) => {
  const EDGE_SCROLL_ZONE_PX = 40;
  const EDGE_SCROLL_STEP_PX = 14;
  let modalIdSeq = 0;

  function clearChildren(el) {
    if (!el) {
      return;
    }
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function makeEl(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) {
      el.className = className;
    }
    if (text !== undefined && text !== null) {
      el.textContent = String(text);
    }
    return el;
  }

  function setDataAttr(el, datasetKey, attrName, value) {
    const str = String(value);
    if (el.dataset) {
      el.dataset[datasetKey] = str;
    }
    if (typeof el.setAttribute === 'function') {
      el.setAttribute(attrName, str);
    }
  }

  function isElementConnected(el) {
    return Boolean(el && el.isConnected !== false);
  }

  function isInteractiveTarget(target, boundaryEl) {
    if (!target) {
      return false;
    }
    if (typeof target.closest === 'function') {
      return Boolean(target.closest('button, select, input, textarea, a'));
    }
    let cur = target;
    while (cur && cur !== boundaryEl) {
      const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (
        tag === 'BUTTON' ||
        tag === 'SELECT' ||
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'A'
      ) {
        return true;
      }
      cur = cur.parentNode || cur.parentElement || null;
    }
    return false;
  }

  function invokeAction(fn) {
    try {
      return Promise.resolve(fn());
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /**
   * Creates a Kanban board controller mounted into host containers owned by the caller.
   * @param {object} opts
   */
  function createKanbanBoard(opts) {
    const options = opts || {};
    const win = options.window || (root?.window ? root.window : root) || null;
    const doc = options.document || win?.document || null;
    const jumpPillsEl = options.jumpPillsEl || null;
    const drawerEl = options.drawerEl || null;
    const boardEl = options.boardEl || null;
    const notesEditorFactory =
      typeof options.notesEditorFactory === 'function' ? options.notesEditorFactory : null;
    const openUrl = typeof options.openUrl === 'function' ? options.openUrl : undefined;
    const onAddCard = typeof options.onAddCard === 'function' ? options.onAddCard : null;
    const onUpdateCard = typeof options.onUpdateCard === 'function' ? options.onUpdateCard : null;
    const onMoveCard = typeof options.onMoveCard === 'function' ? options.onMoveCard : null;
    const onDeleteCard = typeof options.onDeleteCard === 'function' ? options.onDeleteCard : null;
    const onConfigureBoard =
      typeof options.onConfigureBoard === 'function' ? options.onConfigureBoard : null;
    const onToast = typeof options.onToast === 'function' ? options.onToast : null;
    const onInteractionChange =
      typeof options.onInteractionChange === 'function' ? options.onInteractionChange : null;

    let destroyed = false;
    let drawerOpen = false;
    let lastScratchpad = null;
    let lastBoard = null;
    let lastGrouped = {};
    let activeJumpLaneId = null;
    let openComposerLaneId = null;
    let shouldFocusComposer = false;
    let focusedDrawerEl = null;
    let drawerBusy = false;
    let activeDrag = null;
    let autoScrollDir = 0;
    let autoScrollHandle = null;
    let modalState = null;
    let lastReportedInteraction = false;

    const pillElsById = new Map();
    const laneElsById = new Map();
    const cardElsById = new Map();
    let dragOverLaneId = null;
    let dragOverCardId = null;
    let dragOverPosition = null;

    function getHelpers() {
      if (options.helpers) {
        return options.helpers;
      }
      if (win?.AGYTodoHelpers) {
        return win.AGYTodoHelpers;
      }
      if (root?.AGYTodoHelpers) {
        return root.AGYTodoHelpers;
      }
      return null;
    }

    function notifyToast(message) {
      if (onToast) {
        onToast(message ? String(message) : 'Action failed');
      }
    }

    function extractErrorMessage(err) {
      if (err && typeof err.message === 'string' && err.message.trim()) {
        return err.message;
      }
      return 'Action failed';
    }

    function prefersReducedMotion() {
      try {
        if (win && typeof win.matchMedia === 'function') {
          const mql = win.matchMedia('(prefers-reduced-motion: reduce)');
          return Boolean(mql?.matches);
        }
      } catch (_err) {
        // Ignore matchMedia errors in restricted contexts.
      }
      return false;
    }

    function scheduleFrame(cb) {
      if (win && typeof win.requestAnimationFrame === 'function') {
        return { type: 'raf', id: win.requestAnimationFrame(cb) };
      }
      const timerFn = win && typeof win.setTimeout === 'function' ? win.setTimeout : setTimeout;
      return { type: 'timeout', id: timerFn(cb, 16) };
    }

    function cancelFrame(handle) {
      if (!handle) {
        return;
      }
      if (handle.type === 'raf' && win && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(handle.id);
      } else if (handle.type === 'timeout') {
        const clearFn =
          win && typeof win.clearTimeout === 'function' ? win.clearTimeout : clearTimeout;
        clearFn(handle.id);
      }
    }

    function isInteractionActive() {
      return Boolean(
        activeDrag || modalState || openComposerLaneId !== null || focusedDrawerEl !== null,
      );
    }

    function syncInteractionState() {
      const active = isInteractionActive();
      if (active !== lastReportedInteraction) {
        lastReportedInteraction = active;
        if (onInteractionChange) {
          onInteractionChange(active);
        }
      }
    }

    function applyAutoScrollStep(dir) {
      if (!boardEl || dir === 0) {
        return false;
      }
      const current = typeof boardEl.scrollLeft === 'number' ? boardEl.scrollLeft : 0;
      const scrollWidth = typeof boardEl.scrollWidth === 'number' ? boardEl.scrollWidth : 0;
      const clientWidth = typeof boardEl.clientWidth === 'number' ? boardEl.clientWidth : 0;
      const maxScroll = Math.max(0, scrollWidth - clientWidth);
      let next = current + dir * EDGE_SCROLL_STEP_PX;
      if (next < 0) {
        next = 0;
      } else if (next > maxScroll) {
        next = maxScroll;
      }
      boardEl.scrollLeft = next;
      return next !== current;
    }

    function stopAutoScroll() {
      autoScrollDir = 0;
      if (autoScrollHandle) {
        cancelFrame(autoScrollHandle);
        autoScrollHandle = null;
      }
    }

    function tickAutoScroll() {
      autoScrollHandle = null;
      if (!activeDrag || autoScrollDir === 0 || destroyed) {
        return;
      }
      if (!applyAutoScrollStep(autoScrollDir)) {
        autoScrollDir = 0;
        return;
      }
      autoScrollHandle = scheduleFrame(tickAutoScroll);
    }

    function updateAutoScroll(event) {
      if (!activeDrag || !boardEl || !event || typeof event.clientX !== 'number') {
        stopAutoScroll();
        return;
      }
      if (typeof boardEl.getBoundingClientRect !== 'function') {
        stopAutoScroll();
        return;
      }
      const rect = boardEl.getBoundingClientRect();
      if (!rect || typeof rect.left !== 'number' || typeof rect.right !== 'number') {
        stopAutoScroll();
        return;
      }
      const x = event.clientX;
      let dir = 0;
      if (x >= rect.left && x < rect.left + EDGE_SCROLL_ZONE_PX) {
        dir = -1;
      } else if (x <= rect.right && x > rect.right - EDGE_SCROLL_ZONE_PX) {
        dir = 1;
      }

      if (dir === 0) {
        stopAutoScroll();
        return;
      }
      if (prefersReducedMotion()) {
        stopAutoScroll();
        applyAutoScrollStep(dir);
        return;
      }
      autoScrollDir = dir;
      if (!autoScrollHandle) {
        autoScrollHandle = scheduleFrame(tickAutoScroll);
      }
    }

    function clearDropIndicators() {
      if (dragOverLaneId && laneElsById.has(dragOverLaneId)) {
        laneElsById.get(dragOverLaneId).classList.remove('kanban-drop-target');
      }
      if (dragOverCardId && cardElsById.has(dragOverCardId)) {
        const prevCard = cardElsById.get(dragOverCardId);
        prevCard.classList.remove('kanban-drop-before');
        prevCard.classList.remove('kanban-drop-after');
      }
      dragOverLaneId = null;
      dragOverCardId = null;
      dragOverPosition = null;
    }

    function setDropIndicator(laneId, cardId, position) {
      if (dragOverLaneId === laneId && dragOverCardId === cardId && dragOverPosition === position) {
        return;
      }
      clearDropIndicators();
      dragOverLaneId = laneId || null;
      dragOverCardId = cardId || null;
      dragOverPosition = position || null;
      if (dragOverLaneId && laneElsById.has(dragOverLaneId)) {
        laneElsById.get(dragOverLaneId).classList.add('kanban-drop-target');
      }
      if (dragOverCardId && cardElsById.has(dragOverCardId) && dragOverPosition) {
        const targetCardEl = cardElsById.get(dragOverCardId);
        targetCardEl.classList.add(
          dragOverPosition === 'after' ? 'kanban-drop-after' : 'kanban-drop-before',
        );
      }
    }

    function endDrag() {
      stopAutoScroll();
      clearDropIndicators();
      if (activeDrag?.cardEl) {
        activeDrag.cardEl.classList.remove('kanban-card-dragging');
      }
      const hadDrag = Boolean(activeDrag);
      activeDrag = null;
      if (hadDrag) {
        syncInteractionState();
      }
    }

    function resolveDropPosition(cardEl, event) {
      if (
        event &&
        typeof event.clientY === 'number' &&
        cardEl &&
        typeof cardEl.getBoundingClientRect === 'function'
      ) {
        const rect = cardEl.getBoundingClientRect();
        if (
          rect &&
          typeof rect.top === 'number' &&
          typeof rect.height === 'number' &&
          rect.height > 0
        ) {
          return event.clientY >= rect.top + rect.height / 2 ? 'after' : 'before';
        }
      }
      return 'before';
    }

    function computePostRemovalIndex(draggedTodoId, targetLaneId, targetCardId, position) {
      const laneTodos = Array.isArray(lastGrouped[targetLaneId]) ? lastGrouped[targetLaneId] : [];
      if (targetCardId && targetCardId === draggedTodoId) {
        for (let i = 0; i < laneTodos.length; i += 1) {
          if (laneTodos[i]?.id === draggedTodoId) {
            return i;
          }
        }
      }
      const remainingIds = [];
      for (const item of laneTodos) {
        if (item && item.id !== draggedTodoId) {
          remainingIds.push(item.id);
        }
      }
      if (targetCardId) {
        const idx = remainingIds.indexOf(targetCardId);
        if (idx !== -1) {
          return position === 'after' ? idx + 1 : idx;
        }
      }
      return remainingIds.length;
    }

    function getDraggedTodoId(event) {
      if (typeof event?.dataTransfer?.getData === 'function') {
        const fromDt = event.dataTransfer.getData('text/plain');
        if (fromDt) {
          return fromDt;
        }
      }
      return activeDrag ? activeDrag.todoId : '';
    }

    function handleDrop(targetLaneId, targetCardId, position, event) {
      if (!activeDrag) {
        return;
      }
      if (event) {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        if (typeof event.stopPropagation === 'function') {
          event.stopPropagation();
        }
      }
      const draggedTodoId = getDraggedTodoId(event);
      if (!draggedTodoId || !onMoveCard) {
        endDrag();
        return;
      }
      const dropIndex = computePostRemovalIndex(
        draggedTodoId,
        targetLaneId,
        targetCardId,
        position,
      );
      endDrag();
      invokeAction(() => onMoveCard(draggedTodoId, targetLaneId, dropIndex)).catch((err) => {
        notifyToast(extractErrorMessage(err));
      });
    }

    function setActiveJumpPill(laneId) {
      activeJumpLaneId = laneId;
      pillElsById.forEach((pillEl, id) => {
        pillEl.classList.toggle('is-active', id === laneId);
      });
    }

    function scrollToLane(laneId) {
      setActiveJumpPill(laneId);
      const laneEl = laneElsById.get(laneId);
      if (!laneEl) {
        return;
      }
      const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
      if (typeof laneEl.scrollIntoView === 'function') {
        laneEl.scrollIntoView({ behavior, block: 'nearest', inline: 'start' });
      } else if (boardEl && typeof laneEl.offsetLeft === 'number') {
        boardEl.scrollLeft = laneEl.offsetLeft;
      }
    }

    function onBoardDragOver(event) {
      if (!activeDrag) {
        return;
      }
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      updateAutoScroll(event);
    }

    function onBoardDragLeave(event) {
      if (!activeDrag || !boardEl) {
        return;
      }
      const related = event?.relatedTarget || null;
      if (!related || (typeof boardEl.contains === 'function' && !boardEl.contains(related))) {
        stopAutoScroll();
      }
    }

    function onWindowDragEnd() {
      if (activeDrag) {
        endDrag();
      }
    }

    if (boardEl && typeof boardEl.addEventListener === 'function') {
      boardEl.addEventListener('dragover', onBoardDragOver);
      boardEl.addEventListener('dragleave', onBoardDragLeave);
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('dragend', onWindowDragEnd);
    }

    function closeCardModal(closeOpts) {
      if (!modalState) {
        return;
      }
      const state = modalState;
      modalState = null;

      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('keydown', state.onKeyDown, true);
      }
      if (state.editor && typeof state.editor.destroy === 'function') {
        try {
          state.editor.destroy();
        } catch (_err) {
          // Ignore teardown errors so modal cleanup always finishes.
        }
      }
      if (state.backdropEl) {
        if (typeof state.backdropEl.remove === 'function') {
          state.backdropEl.remove();
        } else if (state.backdropEl.parentNode) {
          state.backdropEl.parentNode.removeChild(state.backdropEl);
        }
      }

      syncInteractionState();

      const restoreFocus = closeOpts?.restoreFocus !== false;
      if (restoreFocus) {
        const target = isElementConnected(state.returnFocusEl)
          ? state.returnFocusEl
          : cardElsById.get(state.todoId) || boardEl;
        if (target && typeof target.focus === 'function') {
          target.focus();
        }
      }
    }

    function openCardModal(todo, board, triggerEl) {
      if (!doc?.body || !todo) {
        return;
      }
      closeCardModal({ restoreFocus: false });

      const currentTodo = (lastScratchpad?.todos || []).find((t) => t.id === todo.id) || todo;
      const h = getHelpers();
      const effectiveBoard =
        board && Array.isArray(board.lanes) && board.lanes.length > 0
          ? board
          : lastBoard || (h ? h.getEffectiveBoard(lastScratchpad) : { mode: 'kanban', lanes: [] });
      const lanes = effectiveBoard.lanes || [];
      const currentLaneId = h ? h.resolveTodoLaneId(currentTodo, lanes) : currentTodo.laneId || '';
      const returnFocusEl = triggerEl || doc.activeElement || null;
      const initialDesc =
        typeof currentTodo.description === 'string' ? currentTodo.description : '';

      modalIdSeq += 1;
      const titleId = `kanban-modal-title-${modalIdSeq}`;

      const backdropEl = makeEl(doc, 'div', 'kanban-modal-backdrop');
      const modalEl = makeEl(doc, 'div', 'kanban-modal');
      modalEl.setAttribute('role', 'dialog');
      modalEl.setAttribute('aria-modal', 'true');
      modalEl.setAttribute('aria-labelledby', titleId);
      modalEl.setAttribute('tabindex', '-1');

      // Header
      const headerEl = makeEl(doc, 'div', 'kanban-modal-header');
      const headingEl = makeEl(doc, 'h3', 'kanban-modal-title', 'Edit card');
      headingEl.id = titleId;
      const closeBtn = makeEl(doc, 'button', 'icon-btn', '×');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', 'Close');
      headerEl.appendChild(headingEl);
      headerEl.appendChild(closeBtn);

      // Body
      const bodyEl = makeEl(doc, 'div', 'kanban-modal-body');

      const titleLabel = makeEl(doc, 'label', 'kanban-modal-label', 'Title');
      const titleInput = makeEl(doc, 'input', 'kanban-modal-title-input');
      titleInput.type = 'text';
      titleInput.value = typeof currentTodo.text === 'string' ? currentTodo.text : '';
      titleInput.setAttribute('aria-label', 'Card title');
      titleLabel.appendChild(titleInput);
      bodyEl.appendChild(titleLabel);

      const laneLabel = makeEl(doc, 'label', 'kanban-modal-label', 'Lane');
      const laneSelect = makeEl(doc, 'select', 'kanban-modal-lane-select');
      laneSelect.setAttribute('aria-label', 'Card lane');
      for (const lane of lanes) {
        const opt = makeEl(doc, 'option', '', lane.title);
        opt.value = lane.id;
        opt.selected = lane.id === currentLaneId;
        laneSelect.appendChild(opt);
      }
      laneSelect.value = currentLaneId;
      laneLabel.appendChild(laneSelect);
      bodyEl.appendChild(laneLabel);

      const descHeader = makeEl(doc, 'div', 'kanban-modal-desc-header');
      const descLabel = makeEl(doc, 'span', 'kanban-modal-label-text', 'Description');
      const modeToggleEl = makeEl(
        doc,
        'button',
        'btn btn-ghost btn-xs kanban-modal-mode-btn',
        'Source',
      );
      modeToggleEl.type = 'button';
      modeToggleEl.setAttribute('aria-pressed', 'false');
      descHeader.appendChild(descLabel);
      descHeader.appendChild(modeToggleEl);
      bodyEl.appendChild(descHeader);

      const mountEl = makeEl(doc, 'div', 'notes-editor kanban-modal-editor');
      const fallbackEl = makeEl(doc, 'textarea', 'kanban-modal-fallback');
      fallbackEl.setAttribute('aria-label', 'Card description');
      fallbackEl.placeholder = 'Add description (Markdown supported)…';
      fallbackEl.value = initialDesc;
      bodyEl.appendChild(mountEl);
      bodyEl.appendChild(fallbackEl);

      // Footer
      const footerEl = makeEl(doc, 'div', 'kanban-modal-footer');
      const deleteBtn = makeEl(
        doc,
        'button',
        'btn btn-ghost btn-xs kanban-modal-delete-btn',
        'Delete',
      );
      deleteBtn.type = 'button';
      const spacerEl = makeEl(doc, 'span', 'spacer');
      const cancelBtn = makeEl(doc, 'button', 'btn btn-ghost btn-xs', 'Cancel');
      cancelBtn.type = 'button';
      const saveBtn = makeEl(doc, 'button', 'btn btn-primary btn-xs', 'Save');
      saveBtn.type = 'button';
      footerEl.appendChild(deleteBtn);
      footerEl.appendChild(spacerEl);
      footerEl.appendChild(cancelBtn);
      footerEl.appendChild(saveBtn);

      modalEl.appendChild(headerEl);
      modalEl.appendChild(bodyEl);
      modalEl.appendChild(footerEl);
      backdropEl.appendChild(modalEl);
      doc.body.appendChild(backdropEl);

      let editor = null;
      let saving = false;

      function setModalBusy(busy) {
        saving = busy;
        titleInput.disabled = busy;
        laneSelect.disabled = busy;
        modeToggleEl.disabled = busy;
        deleteBtn.disabled = busy;
        cancelBtn.disabled = busy;
        saveBtn.disabled = busy;
        closeBtn.disabled = busy;
        if (editor && typeof editor.setDisabled === 'function') {
          editor.setDisabled(busy);
        } else {
          fallbackEl.disabled = busy;
        }
      }

      function onKeyDown(event) {
        if (event && event.key === 'Tab') {
          const modalHelpers = getHelpers();
          if (modalHelpers && typeof modalHelpers.trapModalFocus === 'function') {
            modalHelpers.trapModalFocus(modalEl, event, doc);
          }
          return;
        }
        if (event && event.key === 'Escape') {
          if (saving) {
            return;
          }
          if (typeof event.preventDefault === 'function') {
            event.preventDefault();
          }
          if (typeof event.stopPropagation === 'function') {
            event.stopPropagation();
          }
          closeCardModal();
        }
      }

      closeBtn.addEventListener('click', () => {
        closeCardModal();
      });
      cancelBtn.addEventListener('click', () => {
        closeCardModal();
      });
      backdropEl.addEventListener('click', (event) => {
        if (event && event.target === backdropEl && !saving) {
          closeCardModal();
        }
      });

      saveBtn.addEventListener('click', () => {
        if (saving || !onUpdateCard) {
          return;
        }
        const nextText = String(titleInput.value || '').trim();
        if (!nextText) {
          notifyToast('Card title cannot be empty');
          if (typeof titleInput.focus === 'function') {
            titleInput.focus();
          }
          return;
        }
        const nextDescription =
          editor && typeof editor.getValue === 'function'
            ? String(editor.getValue() || '')
            : String(fallbackEl.value || '');
        const nextLaneId = laneSelect.value || currentLaneId;
        const patch = {
          text: nextText,
          description: nextDescription,
        };
        if (nextLaneId !== currentLaneId) {
          patch.laneId = nextLaneId;
        }
        setModalBusy(true);
        const currentState = modalState;
        invokeAction(() => onUpdateCard(currentTodo.id, patch))
          .then(() => {
            if (modalState === currentState) {
              closeCardModal();
            }
          })
          .catch((err) => {
            if (modalState === currentState) {
              setModalBusy(false);
            }
            notifyToast(extractErrorMessage(err));
          });
      });

      deleteBtn.addEventListener('click', () => {
        if (saving || !onDeleteCard) {
          return;
        }
        setModalBusy(true);
        const currentState = modalState;
        invokeAction(() => onDeleteCard(currentTodo.id))
          .then(() => {
            if (modalState === currentState) {
              closeCardModal();
            }
          })
          .catch((err) => {
            if (modalState === currentState) {
              setModalBusy(false);
            }
            notifyToast(extractErrorMessage(err));
          });
      });

      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener('keydown', onKeyDown, true);
      }

      modalState = {
        backdropEl,
        editor: null,
        onKeyDown,
        returnFocusEl,
        todoId: currentTodo.id,
      };
      syncInteractionState();

      if (notesEditorFactory) {
        try {
          editor = notesEditorFactory({
            mountEl,
            fallbackEl,
            modeToggleEl,
            initialValue: initialDesc,
            placeholderText: 'Add description (Markdown supported)…',
            ariaLabel: 'Card description',
            storage: null,
            openUrl,
          });
          if (editor && typeof editor.setValue === 'function') {
            editor.setValue(initialDesc);
          }
          if (modalState && modalState.backdropEl === backdropEl) {
            modalState.editor = editor;
          }
        } catch (_err) {
          editor = null;
          fallbackEl.hidden = false;
        }
      }

      if (typeof titleInput.focus === 'function') {
        titleInput.focus();
      }
    }

    function runConfigureBoard(config, onSuccess, onError) {
      if (!onConfigureBoard || drawerBusy) {
        return;
      }
      drawerBusy = true;
      invokeAction(() => onConfigureBoard(config))
        .then((result) => {
          drawerBusy = false;
          if (typeof onSuccess === 'function') {
            onSuccess(result);
          }
        })
        .catch((err) => {
          drawerBusy = false;
          if (typeof onError === 'function') {
            onError(err);
          }
          notifyToast(extractErrorMessage(err));
        });
    }

    function renderJumpPills(lanes, grouped) {
      if (!jumpPillsEl || !doc) {
        return;
      }
      clearChildren(jumpPillsEl);
      pillElsById.clear();

      if (lanes.length === 0) {
        return;
      }
      if (!activeJumpLaneId || !lanes.some((l) => l.id === activeJumpLaneId)) {
        activeJumpLaneId = lanes[0].id;
      }

      for (const lane of lanes) {
        const count = Array.isArray(grouped[lane.id]) ? grouped[lane.id].length : 0;
        const pill = makeEl(
          doc,
          'button',
          `kanban-jump-pill${lane.id === activeJumpLaneId ? ' is-active' : ''}`,
        );
        pill.type = 'button';
        setDataAttr(pill, 'laneId', 'data-lane-id', lane.id);
        pill.appendChild(makeEl(doc, 'span', '', lane.title));
        pill.appendChild(makeEl(doc, 'span', 'kanban-lane-count', String(count)));
        pill.addEventListener('click', () => {
          scrollToLane(lane.id);
        });
        pillElsById.set(lane.id, pill);
        jumpPillsEl.appendChild(pill);
      }
    }

    function bindDrawerInputFocus(inputEl) {
      inputEl.addEventListener('focus', () => {
        focusedDrawerEl = inputEl;
        syncInteractionState();
      });
      inputEl.addEventListener('blur', () => {
        if (focusedDrawerEl === inputEl) {
          focusedDrawerEl = null;
          syncInteractionState();
        }
      });
    }

    function renderDrawer(lanes) {
      if (!drawerEl || !doc) {
        return;
      }
      if (!drawerOpen) {
        drawerEl.hidden = true;
        if (focusedDrawerEl !== null) {
          focusedDrawerEl = null;
          syncInteractionState();
        }
        return;
      }
      drawerEl.hidden = false;
      if (focusedDrawerEl !== null) {
        focusedDrawerEl = null;
        syncInteractionState();
      }
      clearChildren(drawerEl);

      for (let index = 0; index < lanes.length; index += 1) {
        const lane = lanes[index];
        const row = makeEl(doc, 'div', 'kanban-lane-row');
        setDataAttr(row, 'laneId', 'data-lane-id', lane.id);

        const renameInput = makeEl(doc, 'input', 'kanban-lane-rename-input');
        renameInput.type = 'text';
        renameInput.value = lane.title;
        renameInput.setAttribute('aria-label', `Rename lane ${lane.title}`);
        bindDrawerInputFocus(renameInput);

        let lastCommittedTitle = lane.title;
        const commitRename = () => {
          if (drawerBusy) {
            return;
          }
          const nextTitle = String(renameInput.value || '').trim();
          if (!nextTitle) {
            notifyToast('Lane title cannot be empty');
            renameInput.value = lastCommittedTitle;
            return;
          }
          if (nextTitle === lastCommittedTitle) {
            return;
          }
          const prevTitle = lastCommittedTitle;
          lastCommittedTitle = nextTitle;
          renameInput.disabled = true;
          runConfigureBoard(
            { renameLane: { lane: lane.id, title: nextTitle } },
            () => {
              renameInput.disabled = false;
            },
            () => {
              lastCommittedTitle = prevTitle;
              renameInput.value = prevTitle;
              renameInput.disabled = false;
            },
          );
        };

        renameInput.addEventListener('keydown', (event) => {
          if (event && event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') {
              event.preventDefault();
            }
            commitRename();
          } else if (event && event.key === 'Escape') {
            if (typeof event.preventDefault === 'function') {
              event.preventDefault();
            }
            renameInput.value = lastCommittedTitle;
          }
        });
        renameInput.addEventListener('blur', () => {
          commitRename();
        });

        const doneLabel = makeEl(doc, 'label', 'kanban-lane-done-label');
        const doneRadio = makeEl(doc, 'input', '');
        doneRadio.type = 'radio';
        doneRadio.name = 'kanban-done-lane';
        doneRadio.checked = lane.role === 'done';
        doneRadio.disabled = lanes.length <= 1;
        doneRadio.setAttribute('aria-label', `Set ${lane.title} as Done lane`);
        doneRadio.addEventListener('change', () => {
          if (doneRadio.checked) {
            runConfigureBoard({ setDoneLane: lane.id }, undefined, () => {
              renderDrawer(lastBoard?.lanes || []);
            });
          }
        });
        doneLabel.appendChild(doneRadio);
        doneLabel.appendChild(makeEl(doc, 'span', '', 'Done'));

        const actions = makeEl(doc, 'div', 'kanban-lane-actions');
        const leftBtn = makeEl(doc, 'button', 'icon-btn', '←');
        leftBtn.type = 'button';
        leftBtn.disabled = index === 0;
        leftBtn.setAttribute('aria-label', `Move ${lane.title} left`);
        leftBtn.addEventListener('click', () => {
          if (index === 0 || drawerBusy) {
            return;
          }
          const ids = lanes.map((l) => l.id);
          const tmp = ids[index - 1];
          ids[index - 1] = ids[index];
          ids[index] = tmp;
          runConfigureBoard({ reorderLanes: ids });
        });

        const rightBtn = makeEl(doc, 'button', 'icon-btn', '→');
        rightBtn.type = 'button';
        rightBtn.disabled = index === lanes.length - 1;
        rightBtn.setAttribute('aria-label', `Move ${lane.title} right`);
        rightBtn.addEventListener('click', () => {
          if (index >= lanes.length - 1 || drawerBusy) {
            return;
          }
          const ids = lanes.map((l) => l.id);
          const tmp = ids[index + 1];
          ids[index + 1] = ids[index];
          ids[index] = tmp;
          runConfigureBoard({ reorderLanes: ids });
        });

        const deleteBtn = makeEl(doc, 'button', 'btn btn-ghost btn-xs', 'Delete');
        deleteBtn.type = 'button';
        deleteBtn.disabled = lanes.length <= 1;
        deleteBtn.setAttribute('aria-label', `Delete lane ${lane.title}`);
        deleteBtn.addEventListener('click', () => {
          if (lanes.length <= 1 || drawerBusy) {
            return;
          }
          runConfigureBoard({ deleteLane: lane.id });
        });

        actions.appendChild(leftBtn);
        actions.appendChild(rightBtn);
        actions.appendChild(deleteBtn);

        row.appendChild(renameInput);
        row.appendChild(doneLabel);
        row.appendChild(actions);
        drawerEl.appendChild(row);
      }

      const addForm = makeEl(doc, 'form', 'kanban-lane-add-form');
      const addInput = makeEl(doc, 'input', '');
      addInput.type = 'text';
      addInput.placeholder = 'New lane title…';
      addInput.setAttribute('aria-label', 'New lane title');
      bindDrawerInputFocus(addInput);

      const addBtn = makeEl(doc, 'button', 'btn btn-secondary btn-xs', 'Add lane');
      addBtn.type = 'submit';

      addForm.addEventListener('submit', (event) => {
        if (event && typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        if (drawerBusy) {
          return;
        }
        const title = String(addInput.value || '').trim();
        if (!title) {
          notifyToast('Lane title cannot be empty');
          if (typeof addInput.focus === 'function') {
            addInput.focus();
          }
          return;
        }
        addInput.disabled = true;
        addBtn.disabled = true;
        runConfigureBoard(
          { addLane: title },
          () => {
            addInput.value = '';
            addInput.disabled = false;
            addBtn.disabled = false;
          },
          () => {
            addInput.disabled = false;
            addBtn.disabled = false;
          },
        );
      });

      addForm.appendChild(addInput);
      addForm.appendChild(addBtn);
      drawerEl.appendChild(addForm);
    }

    function createCardElement(todo, lane, lanes, board, helpers) {
      const cardEl = makeEl(doc, 'div', `kanban-card${todo.done ? ' is-done' : ''}`);
      cardEl.tabIndex = -1;
      cardEl.draggable = true;
      cardEl.setAttribute('draggable', 'true');
      setDataAttr(cardEl, 'todoId', 'data-todo-id', todo.id);
      setDataAttr(cardEl, 'laneId', 'data-lane-id', lane.id);

      const titleEl = makeEl(doc, 'div', 'kanban-card-title', todo.text || '');
      cardEl.appendChild(titleEl);

      const previewText = helpers ? helpers.stripMarkdownPreview(todo.description) : '';
      if (previewText) {
        cardEl.appendChild(makeEl(doc, 'div', 'kanban-card-desc', previewText));
      }

      const footerEl = makeEl(doc, 'div', 'kanban-card-footer');
      const selectEl = makeEl(doc, 'select', 'kanban-card-lane-select');
      selectEl.setAttribute('aria-label', 'Move card to lane');
      for (const optLane of lanes) {
        const opt = makeEl(doc, 'option', '', optLane.title);
        opt.value = optLane.id;
        opt.selected = optLane.id === lane.id;
        selectEl.appendChild(opt);
      }
      selectEl.value = lane.id;
      selectEl.addEventListener('change', () => {
        const targetLaneId = selectEl.value;
        if (!targetLaneId || targetLaneId === lane.id || !onMoveCard) {
          return;
        }
        invokeAction(() => onMoveCard(todo.id, targetLaneId)).catch((err) => {
          selectEl.value = lane.id;
          notifyToast(extractErrorMessage(err));
        });
      });

      const editBtn = makeEl(doc, 'button', 'btn btn-ghost btn-xs', 'Edit');
      editBtn.type = 'button';
      editBtn.setAttribute('aria-label', 'Edit card');
      editBtn.addEventListener('click', () => {
        openCardModal(todo, board, editBtn);
      });

      const deleteBtn = makeEl(doc, 'button', 'btn btn-ghost btn-xs', 'Delete');
      deleteBtn.type = 'button';
      deleteBtn.setAttribute('aria-label', 'Delete card');
      deleteBtn.addEventListener('click', () => {
        if (!onDeleteCard) {
          return;
        }
        invokeAction(() => onDeleteCard(todo.id)).catch((err) => {
          notifyToast(extractErrorMessage(err));
        });
      });

      footerEl.appendChild(selectEl);
      footerEl.appendChild(editBtn);
      footerEl.appendChild(deleteBtn);
      cardEl.appendChild(footerEl);

      cardEl.addEventListener('click', (event) => {
        if (isInteractiveTarget(event?.target, cardEl)) {
          return;
        }
        if (String(win?.getSelection?.()?.toString?.() || '').length > 0) {
          return;
        }
        openCardModal(todo, board, cardEl);
      });

      cardEl.addEventListener('dragstart', (event) => {
        activeDrag = { todoId: todo.id, fromLaneId: lane.id, cardEl };
        cardEl.classList.add('kanban-card-dragging');
        if (event?.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          if (typeof event.dataTransfer.setData === 'function') {
            event.dataTransfer.setData('text/plain', todo.id);
          }
        }
        syncInteractionState();
      });

      cardEl.addEventListener('dragover', (event) => {
        if (!activeDrag) {
          return;
        }
        if (event) {
          if (typeof event.preventDefault === 'function') {
            event.preventDefault();
          }
          if (typeof event.stopPropagation === 'function') {
            event.stopPropagation();
          }
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = 'move';
          }
        }
        updateAutoScroll(event);
        const pos = resolveDropPosition(cardEl, event);
        setDropIndicator(lane.id, todo.id, pos);
      });

      cardEl.addEventListener('drop', (event) => {
        const pos = resolveDropPosition(cardEl, event);
        handleDrop(lane.id, todo.id, pos, event);
      });

      cardEl.addEventListener('dragend', () => {
        endDrag();
      });

      return cardEl;
    }

    function createAddCardComposer(lane) {
      const form = makeEl(doc, 'form', 'kanban-add-form');
      const titleInput = makeEl(doc, 'input', '');
      titleInput.type = 'text';
      titleInput.placeholder = 'Card title…';
      titleInput.setAttribute('aria-label', 'New card title');

      const descInput = makeEl(doc, 'textarea', '');
      descInput.placeholder = 'Description (optional)…';
      descInput.setAttribute('aria-label', 'New card description');

      const actions = makeEl(doc, 'div', 'kanban-add-actions');
      const submitBtn = makeEl(doc, 'button', 'btn btn-primary btn-xs', 'Add card');
      submitBtn.type = 'submit';
      const cancelBtn = makeEl(doc, 'button', 'btn btn-ghost btn-xs', 'Cancel');
      cancelBtn.type = 'button';

      let submitting = false;

      cancelBtn.addEventListener('click', () => {
        if (submitting) {
          return;
        }
        openComposerLaneId = null;
        syncInteractionState();
        renderInternal();
      });

      form.addEventListener('submit', (event) => {
        if (event && typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        if (submitting || !onAddCard) {
          return;
        }
        const title = String(titleInput.value || '').trim();
        const description = String(descInput.value || '');
        if (!title) {
          notifyToast('Card title cannot be empty');
          if (typeof titleInput.focus === 'function') {
            titleInput.focus();
          }
          return;
        }
        submitting = true;
        titleInput.disabled = true;
        descInput.disabled = true;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;

        invokeAction(() => onAddCard(title, description, lane.id))
          .then(() => {
            if (openComposerLaneId === lane.id) {
              openComposerLaneId = null;
              syncInteractionState();
              renderInternal();
            }
          })
          .catch((err) => {
            submitting = false;
            titleInput.disabled = false;
            descInput.disabled = false;
            submitBtn.disabled = false;
            cancelBtn.disabled = false;
            notifyToast(extractErrorMessage(err));
          });
      });

      actions.appendChild(submitBtn);
      actions.appendChild(cancelBtn);
      form.appendChild(titleInput);
      form.appendChild(descInput);
      form.appendChild(actions);
      return form;
    }

    function renderBoardTrack(board, lanes, grouped, helpers) {
      if (!boardEl || !doc) {
        return;
      }
      if (activeDrag) {
        endDrag();
      }
      const prevScrollLeft = boardEl.scrollLeft;
      clearChildren(boardEl);
      laneElsById.clear();
      cardElsById.clear();

      for (const lane of lanes) {
        const laneTodos = Array.isArray(grouped[lane.id]) ? grouped[lane.id] : [];
        const laneEl = makeEl(doc, 'section', 'kanban-lane');
        setDataAttr(laneEl, 'laneId', 'data-lane-id', lane.id);

        const headerEl = makeEl(doc, 'div', 'kanban-lane-header');
        headerEl.appendChild(makeEl(doc, 'span', 'kanban-lane-title', lane.title));
        if (lane.role === 'default') {
          headerEl.appendChild(makeEl(doc, 'span', 'kanban-lane-role', 'Default'));
        } else if (lane.role === 'done') {
          headerEl.appendChild(makeEl(doc, 'span', 'kanban-lane-role', 'Done'));
        }
        headerEl.appendChild(makeEl(doc, 'span', 'kanban-lane-count', String(laneTodos.length)));
        laneEl.appendChild(headerEl);

        const cardsEl = makeEl(doc, 'div', 'kanban-lane-cards');
        setDataAttr(cardsEl, 'laneId', 'data-lane-id', lane.id);

        if (laneTodos.length === 0) {
          cardsEl.appendChild(makeEl(doc, 'div', 'feed-empty', 'No cards'));
        } else {
          for (const todo of laneTodos) {
            const cardEl = createCardElement(todo, lane, lanes, board, helpers);
            cardElsById.set(todo.id, cardEl);
            cardsEl.appendChild(cardEl);
          }
        }
        laneEl.appendChild(cardsEl);

        if (openComposerLaneId === lane.id) {
          const composerForm = createAddCardComposer(lane);
          laneEl.appendChild(composerForm);
          if (shouldFocusComposer) {
            shouldFocusComposer = false;
            const composerTitle = composerForm.firstChild;
            if (composerTitle && typeof composerTitle.focus === 'function') {
              composerTitle.focus();
            }
          }
        } else {
          const addBtn = makeEl(doc, 'button', 'kanban-add-btn', '+ Add card');
          addBtn.type = 'button';
          addBtn.addEventListener('click', () => {
            openComposerLaneId = lane.id;
            shouldFocusComposer = true;
            syncInteractionState();
            renderInternal();
          });
          laneEl.appendChild(addBtn);
        }

        laneEl.addEventListener('dragover', (event) => {
          if (!activeDrag) {
            return;
          }
          if (event) {
            if (typeof event.preventDefault === 'function') {
              event.preventDefault();
            }
            if (typeof event.stopPropagation === 'function') {
              event.stopPropagation();
            }
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = 'move';
            }
          }
          updateAutoScroll(event);
          setDropIndicator(lane.id, null, null);
        });

        laneEl.addEventListener('drop', (event) => {
          handleDrop(lane.id, null, null, event);
        });

        laneElsById.set(lane.id, laneEl);
        boardEl.appendChild(laneEl);
      }
      boardEl.scrollLeft = prevScrollLeft;
    }

    function renderInternal() {
      if (destroyed || !lastScratchpad) {
        return;
      }
      const h = getHelpers();
      const board = h ? h.getEffectiveBoard(lastScratchpad) : { mode: 'kanban', lanes: [] };
      const lanes = board.lanes || [];
      const todos = Array.isArray(lastScratchpad.todos) ? lastScratchpad.todos : [];
      const grouped = h ? h.groupTodosByLane(todos, lanes) : {};

      lastBoard = board;
      lastGrouped = grouped;

      if (openComposerLaneId !== null && !lanes.some((l) => l.id === openComposerLaneId)) {
        openComposerLaneId = null;
        syncInteractionState();
      }

      renderJumpPills(lanes, grouped);
      renderDrawer(lanes);
      renderBoardTrack(board, lanes, grouped, h);
    }

    function render(scratchpad) {
      if (destroyed) {
        return;
      }
      lastScratchpad = scratchpad || { todos: [] };
      renderInternal();
    }

    function toggleLanesDrawer(forceOpen) {
      const nextOpen = forceOpen === undefined ? !drawerOpen : Boolean(forceOpen);
      if (nextOpen === drawerOpen && drawerEl && drawerEl.hidden === !nextOpen) {
        return;
      }
      drawerOpen = nextOpen;
      if (drawerEl) {
        drawerEl.hidden = !drawerOpen;
      }
      if (!drawerOpen && focusedDrawerEl !== null) {
        focusedDrawerEl = null;
        syncInteractionState();
      }
      if (drawerOpen && lastBoard) {
        renderDrawer(lastBoard.lanes || []);
      }
    }

    function isLanesDrawerOpen() {
      return drawerOpen;
    }

    function resetTransientState(resetOpts) {
      const shouldCloseDrawer = Boolean(resetOpts?.closeDrawer);
      const hadComposer = openComposerLaneId !== null;
      openComposerLaneId = null;
      shouldFocusComposer = false;
      focusedDrawerEl = null;
      closeCardModal({ restoreFocus: false });
      endDrag();
      if (shouldCloseDrawer) {
        drawerOpen = false;
        if (drawerEl) {
          drawerEl.hidden = true;
        }
      }
      syncInteractionState();
      if (hadComposer && lastScratchpad && !destroyed) {
        renderInternal();
      }
    }

    function destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      resetTransientState({ closeDrawer: true });
      if (boardEl && typeof boardEl.removeEventListener === 'function') {
        boardEl.removeEventListener('dragover', onBoardDragOver);
        boardEl.removeEventListener('dragleave', onBoardDragLeave);
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('dragend', onWindowDragEnd);
      }
      pillElsById.clear();
      laneElsById.clear();
      cardElsById.clear();
    }

    return {
      render,
      toggleLanesDrawer,
      isLanesDrawerOpen,
      openCardModal,
      closeCardModal,
      resetTransientState,
      isInteractionActive,
      destroy,
    };
  }

  return {
    createKanbanBoard,
  };
});
