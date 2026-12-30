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

  function insertChildBefore(parent, child, refChild) {
    if (!parent || !child) {
      return;
    }
    if (typeof parent.insertBefore === 'function') {
      parent.insertBefore(child, refChild || null);
      return;
    }
    if (!refChild) {
      parent.appendChild(child);
      return;
    }
    const children = Array.from(parent.children || []);
    const refIdx = children.indexOf(refChild);
    if (refIdx === -1) {
      parent.appendChild(child);
      return;
    }
    const toReappend = children.slice(refIdx).filter((node) => node !== child);
    for (const node of toReappend) {
      parent.removeChild(node);
    }
    parent.appendChild(child);
    for (const node of toReappend) {
      parent.appendChild(node);
    }
  }

  function replaceChildNode(parent, newChild, oldChild) {
    if (!parent || !newChild) {
      return;
    }
    if (!oldChild || oldChild.parentNode !== parent) {
      parent.appendChild(newChild);
      return;
    }
    if (typeof parent.replaceChild === 'function') {
      parent.replaceChild(newChild, oldChild);
      return;
    }
    insertChildBefore(parent, newChild, oldChild);
    parent.removeChild(oldChild);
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

  function matchesSelector(el, selector) {
    if (!el) {
      return false;
    }
    if (selector.startsWith('.')) {
      return Boolean(el.classList && el.classList.contains(selector.slice(1)));
    }
    if (selector.startsWith('[')) {
      const eqIdx = selector.indexOf('=');
      if (eqIdx === -1) {
        const attr = selector.slice(1, -1);
        return typeof el.hasAttribute === 'function'
          ? el.hasAttribute(attr)
          : el.getAttribute?.(attr) != null;
      }
      const attr = selector.slice(1, eqIdx);
      const expected = selector.slice(eqIdx + 2, -2);
      return typeof el.getAttribute === 'function' && el.getAttribute(attr) === expected;
    }
    return typeof el.tagName === 'string' && el.tagName.toUpperCase() === selector.toUpperCase();
  }

  function closestWithin(target, selector, boundaryEl) {
    if (!target) {
      return null;
    }
    if (typeof target.closest === 'function') {
      const found = target.closest(selector);
      if (!found) {
        return null;
      }
      if (
        !boundaryEl ||
        found === boundaryEl ||
        typeof boundaryEl.contains !== 'function' ||
        boundaryEl.contains(found)
      ) {
        return found;
      }
      return null;
    }
    let cur = target;
    while (cur) {
      if (matchesSelector(cur, selector)) {
        return cur;
      }
      if (cur === boundaryEl) {
        break;
      }
      cur = cur.parentNode || cur.parentElement || null;
    }
    return null;
  }

  function getDataAttr(el, datasetKey, attrName) {
    if (!el) {
      return '';
    }
    if (el.dataset && el.dataset[datasetKey]) {
      return String(el.dataset[datasetKey]);
    }
    if (typeof el.getAttribute === 'function') {
      return String(el.getAttribute(attrName) || '');
    }
    return '';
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
    let isRenderingDrawer = false;
    let drawerBusy = false;
    let activeDrag = null;
    let autoScrollDir = 0;
    let autoScrollHandle = null;
    let modalState = null;
    let lastReportedInteraction = false;

    const pillElsById = new Map();
    const pillRecordsById = new Map();
    const laneElsById = new Map();
    const laneRecordsById = new Map();
    const cardElsById = new Map();
    const cardRecordsById = new Map();
    const todosById = new Map();
    let dragOverLaneId = null;
    let dragOverCardId = null;
    let dragOverPosition = null;
    let dragBoardRectCache = null;
    let dragReducedMotionCache = null;
    const dragCardRectCache = new Map();
    let pendingDragOver = null;
    let dragOverFrameHandle = null;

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

    function invalidateDragGeometry() {
      dragBoardRectCache = null;
      dragCardRectCache.clear();
    }

    function getCachedBoardRect() {
      if (dragBoardRectCache !== null) {
        return dragBoardRectCache;
      }
      if (!boardEl || typeof boardEl.getBoundingClientRect !== 'function') {
        return null;
      }
      const rect = boardEl.getBoundingClientRect();
      if (!rect || typeof rect.left !== 'number' || typeof rect.right !== 'number') {
        return null;
      }
      dragBoardRectCache = rect;
      return rect;
    }

    function getCachedPrefersReducedMotion() {
      if (dragReducedMotionCache === null) {
        dragReducedMotionCache = prefersReducedMotion();
      }
      return dragReducedMotionCache;
    }

    function getCachedCardRect(cardEl) {
      if (!cardEl || typeof cardEl.getBoundingClientRect !== 'function') {
        return null;
      }
      if (dragCardRectCache.has(cardEl)) {
        return dragCardRectCache.get(cardEl);
      }
      const rect = cardEl.getBoundingClientRect();
      dragCardRectCache.set(cardEl, rect || null);
      return rect || null;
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
      if (next !== current) {
        dragCardRectCache.clear();
      }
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

    function updateAutoScrollWithCoords(clientX, rect, reducedMotion) {
      if (!activeDrag || !boardEl || typeof clientX !== 'number' || !rect) {
        stopAutoScroll();
        return;
      }
      let dir = 0;
      if (clientX >= rect.left && clientX < rect.left + EDGE_SCROLL_ZONE_PX) {
        dir = -1;
      } else if (clientX <= rect.right && clientX > rect.right - EDGE_SCROLL_ZONE_PX) {
        dir = 1;
      }

      if (dir === 0) {
        stopAutoScroll();
        return;
      }
      if (reducedMotion) {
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

    function cancelPendingDragOver() {
      pendingDragOver = null;
      if (dragOverFrameHandle) {
        cancelFrame(dragOverFrameHandle);
        dragOverFrameHandle = null;
      }
    }

    function endDrag() {
      cancelPendingDragOver();
      stopAutoScroll();
      clearDropIndicators();
      invalidateDragGeometry();
      dragReducedMotionCache = null;
      if (activeDrag?.cardEl) {
        activeDrag.cardEl.classList.remove('kanban-card-dragging');
      }
      const hadDrag = Boolean(activeDrag);
      activeDrag = null;
      if (hadDrag) {
        syncInteractionState();
      }
    }

    function resolveDropPositionFromClientY(cardEl, clientY) {
      if (typeof clientY === 'number' && cardEl) {
        const rect = getCachedCardRect(cardEl);
        if (
          rect &&
          typeof rect.top === 'number' &&
          typeof rect.height === 'number' &&
          rect.height > 0
        ) {
          return clientY >= rect.top + rect.height / 2 ? 'after' : 'before';
        }
      }
      return 'before';
    }

    function flushPendingDragOver() {
      dragOverFrameHandle = null;
      if (!activeDrag || destroyed || !pendingDragOver) {
        pendingDragOver = null;
        return;
      }
      const pending = pendingDragOver;
      pendingDragOver = null;

      // Read phase: use drag-session cached geometry before any class mutations.
      const boardRect = getCachedBoardRect();
      const reducedMotion = getCachedPrefersReducedMotion();
      const pos =
        pending.cardEl && pending.cardId
          ? resolveDropPositionFromClientY(pending.cardEl, pending.clientY)
          : null;

      // Write phase: update drop indicators and auto-scroll state.
      if (pending.laneId) {
        setDropIndicator(pending.laneId, pending.cardId, pos);
      }
      updateAutoScrollWithCoords(pending.clientX, boardRect, reducedMotion);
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
        const isActive = id === laneId;
        pillEl.classList.toggle('is-active', isActive);
        const rec = pillRecordsById.get(id);
        if (rec) {
          rec.active = isActive;
        }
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

    function onJumpPillsClick(event) {
      const pill = closestWithin(event?.target, '.kanban-jump-pill', jumpPillsEl);
      if (!pill) {
        return;
      }
      const laneId = getDataAttr(pill, 'laneId', 'data-lane-id');
      if (laneId) {
        scrollToLane(laneId);
      }
    }

    function onBoardClick(event) {
      const target = event?.target;
      if (!target) {
        return;
      }
      const addBtn = closestWithin(target, '.kanban-add-btn', boardEl);
      if (addBtn) {
        const laneEl = closestWithin(addBtn, '.kanban-lane', boardEl);
        const laneId = getDataAttr(laneEl, 'laneId', 'data-lane-id');
        if (laneId) {
          const prevLaneId = openComposerLaneId;
          openComposerLaneId = laneId;
          shouldFocusComposer = true;
          syncInteractionState();
          if (prevLaneId && prevLaneId !== laneId) {
            syncLaneFooter(prevLaneId);
          }
          syncLaneFooter(laneId);
        }
        return;
      }

      const cardEl = closestWithin(target, '.kanban-card', boardEl);
      if (!cardEl) {
        return;
      }
      const todoId = getDataAttr(cardEl, 'todoId', 'data-todo-id');
      const todo = todosById.get(todoId);
      if (!todo) {
        return;
      }

      const editBtn = closestWithin(target, '[aria-label="Edit card"]', cardEl);
      if (editBtn) {
        openCardModal(todo, lastBoard, editBtn);
        return;
      }

      const deleteBtn = closestWithin(target, '[aria-label="Delete card"]', cardEl);
      if (deleteBtn) {
        if (!onDeleteCard) {
          return;
        }
        invokeAction(() => onDeleteCard(todo.id)).catch((err) => {
          notifyToast(extractErrorMessage(err));
        });
        return;
      }

      if (isInteractiveTarget(target, cardEl)) {
        return;
      }
      if (String(win?.getSelection?.()?.toString?.() || '').length > 0) {
        return;
      }
      openCardModal(todo, lastBoard, cardEl);
    }

    function onBoardChange(event) {
      const selectEl = closestWithin(event?.target, '.kanban-card-lane-select', boardEl);
      if (!selectEl) {
        return;
      }
      const cardEl = closestWithin(selectEl, '.kanban-card', boardEl);
      if (!cardEl) {
        return;
      }
      const todoId = getDataAttr(cardEl, 'todoId', 'data-todo-id');
      const currentLaneId = getDataAttr(cardEl, 'laneId', 'data-lane-id');
      const targetLaneId = selectEl.value;
      if (!todoId || !targetLaneId || targetLaneId === currentLaneId || !onMoveCard) {
        return;
      }
      invokeAction(() => onMoveCard(todoId, targetLaneId)).catch((err) => {
        selectEl.value = currentLaneId;
        notifyToast(extractErrorMessage(err));
      });
    }

    function onBoardDragStart(event) {
      const cardEl = closestWithin(event?.target, '.kanban-card', boardEl);
      if (!cardEl) {
        return;
      }
      const todoId = getDataAttr(cardEl, 'todoId', 'data-todo-id');
      const fromLaneId = getDataAttr(cardEl, 'laneId', 'data-lane-id');
      if (!todoId) {
        return;
      }
      invalidateDragGeometry();
      dragReducedMotionCache = null;
      activeDrag = { todoId, fromLaneId, cardEl };
      cardEl.classList.add('kanban-card-dragging');
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        if (typeof event.dataTransfer.setData === 'function') {
          event.dataTransfer.setData('text/plain', todoId);
        }
      }
      syncInteractionState();
    }

    function onBoardDragOver(event) {
      if (!activeDrag) {
        return;
      }
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      const cardEl = closestWithin(event?.target, '.kanban-card', boardEl);
      const laneEl = cardEl
        ? closestWithin(cardEl, '.kanban-lane', boardEl)
        : closestWithin(event?.target, '.kanban-lane', boardEl);
      if (laneEl && event?.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      const laneId = laneEl ? getDataAttr(laneEl, 'laneId', 'data-lane-id') : null;
      const cardId = cardEl ? getDataAttr(cardEl, 'todoId', 'data-todo-id') : null;
      pendingDragOver = {
        laneId: laneId || null,
        cardId: cardId || null,
        cardEl: cardEl || null,
        clientX: event?.clientX,
        clientY: event?.clientY,
      };
      if (!dragOverFrameHandle) {
        dragOverFrameHandle = scheduleFrame(flushPendingDragOver);
      }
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

    function onBoardDrop(event) {
      if (!activeDrag) {
        return;
      }
      const cardEl = closestWithin(event?.target, '.kanban-card', boardEl);
      const laneEl = cardEl
        ? closestWithin(cardEl, '.kanban-lane', boardEl)
        : closestWithin(event?.target, '.kanban-lane', boardEl);
      if (!laneEl) {
        return;
      }
      const laneId = getDataAttr(laneEl, 'laneId', 'data-lane-id');
      if (!laneId) {
        return;
      }
      if (cardEl) {
        const cardId = getDataAttr(cardEl, 'todoId', 'data-todo-id');
        const pos = resolveDropPositionFromClientY(cardEl, event?.clientY);
        handleDrop(laneId, cardId, pos, event);
      } else {
        handleDrop(laneId, null, null, event);
      }
    }

    function onBoardDragEnd() {
      if (activeDrag) {
        endDrag();
      }
    }

    function onBoardScroll() {
      if (activeDrag) {
        invalidateDragGeometry();
      }
    }

    function onWindowDragEnd() {
      if (activeDrag) {
        endDrag();
      }
    }

    function onWindowResize() {
      if (activeDrag) {
        invalidateDragGeometry();
      }
    }

    function onDrawerFocusIn(event) {
      if (destroyed || !drawerOpen || !drawerEl) {
        return;
      }
      const control = closestWithin(event?.target, '[data-drawer-role]', drawerEl);
      if (control) {
        focusedDrawerEl = control;
        syncInteractionState();
      }
    }

    function onDrawerFocusOut(event) {
      if (destroyed || isRenderingDrawer || !drawerEl) {
        return;
      }
      const related = event?.relatedTarget || null;
      if (related && typeof drawerEl.contains === 'function' && drawerEl.contains(related)) {
        return;
      }
      if (focusedDrawerEl !== null) {
        focusedDrawerEl = null;
        syncInteractionState();
      }
    }

    if (jumpPillsEl && typeof jumpPillsEl.addEventListener === 'function') {
      jumpPillsEl.addEventListener('click', onJumpPillsClick);
    }
    if (drawerEl && typeof drawerEl.addEventListener === 'function') {
      drawerEl.addEventListener('focusin', onDrawerFocusIn);
      drawerEl.addEventListener('focusout', onDrawerFocusOut);
      drawerEl.addEventListener('focus', onDrawerFocusIn, true);
      drawerEl.addEventListener('blur', onDrawerFocusOut, true);
    }
    if (boardEl && typeof boardEl.addEventListener === 'function') {
      boardEl.addEventListener('click', onBoardClick);
      boardEl.addEventListener('change', onBoardChange);
      boardEl.addEventListener('dragstart', onBoardDragStart);
      boardEl.addEventListener('dragover', onBoardDragOver);
      boardEl.addEventListener('dragleave', onBoardDragLeave);
      boardEl.addEventListener('drop', onBoardDrop);
      boardEl.addEventListener('dragend', onBoardDragEnd);
      boardEl.addEventListener('scroll', onBoardScroll);
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('dragend', onWindowDragEnd);
      win.addEventListener('resize', onWindowResize);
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

      function runModalAction(action) {
        setModalBusy(true);
        const currentState = modalState;
        invokeAction(action)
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
      }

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
        runModalAction(() => onUpdateCard(currentTodo.id, patch));
      });

      deleteBtn.addEventListener('click', () => {
        if (saving || !onDeleteCard) {
          return;
        }
        runModalAction(() => onDeleteCard(currentTodo.id));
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
      if (lanes.length === 0) {
        clearChildren(jumpPillsEl);
        pillElsById.clear();
        pillRecordsById.clear();
        return;
      }
      if (!activeJumpLaneId || !lanes.some((l) => l.id === activeJumpLaneId)) {
        activeJumpLaneId = lanes[0].id;
      }

      const nextLaneIds = new Set();
      for (const lane of lanes) {
        nextLaneIds.add(lane.id);
      }
      for (const [id, rec] of pillRecordsById.entries()) {
        if (!nextLaneIds.has(id)) {
          if (rec.el.parentNode === jumpPillsEl) {
            jumpPillsEl.removeChild(rec.el);
          }
          pillRecordsById.delete(id);
          pillElsById.delete(id);
        }
      }

      for (let i = 0; i < lanes.length; i += 1) {
        const lane = lanes[i];
        const count = Array.isArray(grouped[lane.id]) ? grouped[lane.id].length : 0;
        const isActive = lane.id === activeJumpLaneId;
        let rec = pillRecordsById.get(lane.id);
        if (!rec) {
          const pill = makeEl(doc, 'button', `kanban-jump-pill${isActive ? ' is-active' : ''}`);
          pill.type = 'button';
          setDataAttr(pill, 'laneId', 'data-lane-id', lane.id);
          const titleEl = makeEl(doc, 'span', '', lane.title);
          const countEl = makeEl(doc, 'span', 'kanban-lane-count', String(count));
          pill.appendChild(titleEl);
          pill.appendChild(countEl);
          rec = {
            el: pill,
            titleEl,
            countEl,
            title: lane.title,
            count,
            active: isActive,
          };
          pillRecordsById.set(lane.id, rec);
          pillElsById.set(lane.id, pill);
        } else {
          if (rec.title !== lane.title) {
            rec.titleEl.textContent = lane.title;
            rec.title = lane.title;
          }
          if (rec.count !== count) {
            rec.countEl.textContent = String(count);
            rec.count = count;
          }
          if (rec.active !== isActive) {
            rec.el.classList.toggle('is-active', isActive);
            rec.active = isActive;
          }
        }
        const currentAtIndex = jumpPillsEl.children[i] || null;
        if (currentAtIndex !== rec.el) {
          insertChildBefore(jumpPillsEl, rec.el, currentAtIndex);
        }
      }
    }

    function captureDrawerFocusState() {
      if (!drawerEl || !doc) {
        return null;
      }
      const containsFn = typeof drawerEl.contains === 'function';
      const activeInDrawer =
        doc.activeElement && containsFn && drawerEl.contains(doc.activeElement)
          ? doc.activeElement
          : null;
      const trackedInDrawer =
        focusedDrawerEl && containsFn && drawerEl.contains(focusedDrawerEl)
          ? focusedDrawerEl
          : null;
      const prevEl = activeInDrawer || trackedInDrawer;
      if (!prevEl) {
        return null;
      }
      const control = closestWithin(prevEl, '[data-drawer-role]', drawerEl);
      if (!control) {
        return null;
      }
      const role = getDataAttr(control, 'drawerRole', 'data-drawer-role');
      if (!role) {
        return null;
      }
      const row = closestWithin(control, '.kanban-lane-row', drawerEl);
      const laneId = row ? getDataAttr(row, 'laneId', 'data-lane-id') : '';
      let rowIndex = -1;
      if (row) {
        const rows = Array.from(drawerEl.children || []).filter((child) =>
          Boolean(child?.classList && child.classList.contains('kanban-lane-row')),
        );
        rowIndex = rows.indexOf(row);
      }
      let selectionStart = null;
      let selectionEnd = null;
      let selectionDirection;
      if (
        (role === 'rename' || role === 'add-input') &&
        typeof control.selectionStart === 'number' &&
        typeof control.selectionEnd === 'number'
      ) {
        selectionStart = control.selectionStart;
        selectionEnd = control.selectionEnd;
        selectionDirection = control.selectionDirection;
      }
      return {
        laneId,
        role,
        rowIndex,
        selectionStart,
        selectionEnd,
        selectionDirection,
      };
    }

    function resolveDrawerFocusTarget(
      savedFocus,
      rowControlsByLaneId,
      rowControlsList,
      addInput,
      addBtn,
    ) {
      if (!savedFocus) {
        return null;
      }
      const { laneId, role, rowIndex } = savedFocus;
      if (role === 'add-input') {
        return addInput && !addInput.disabled ? addInput : null;
      }
      if (role === 'add-submit') {
        if (addBtn && !addBtn.disabled) {
          return addBtn;
        }
        return addInput && !addInput.disabled ? addInput : null;
      }
      const controls = laneId ? rowControlsByLaneId.get(laneId) : null;
      if (controls) {
        const exact = controls[role];
        if (exact && !exact.disabled) {
          return exact;
        }
        if (role === 'move-left') {
          if (controls['move-right'] && !controls['move-right'].disabled) {
            return controls['move-right'];
          }
          if (controls.rename && !controls.rename.disabled) {
            return controls.rename;
          }
        } else if (role === 'move-right') {
          if (controls['move-left'] && !controls['move-left'].disabled) {
            return controls['move-left'];
          }
          if (controls.rename && !controls.rename.disabled) {
            return controls.rename;
          }
        } else if (controls.rename && !controls.rename.disabled) {
          return controls.rename;
        }
        return addInput && !addInput.disabled ? addInput : null;
      }
      if (rowControlsList.length > 0) {
        const fallbackIdx = rowIndex >= 0 ? Math.min(rowIndex, rowControlsList.length - 1) : 0;
        const fallbackDelete = rowControlsList[fallbackIdx]?.delete;
        if (fallbackDelete && !fallbackDelete.disabled) {
          return fallbackDelete;
        }
      }
      return addInput && !addInput.disabled ? addInput : null;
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
      const savedFocus = captureDrawerFocusState();
      isRenderingDrawer = true;
      clearChildren(drawerEl);

      const rowControlsByLaneId = new Map();
      const rowControlsList = [];

      for (let index = 0; index < lanes.length; index += 1) {
        const lane = lanes[index];
        const row = makeEl(doc, 'div', 'kanban-lane-row');
        setDataAttr(row, 'laneId', 'data-lane-id', lane.id);

        const renameInput = makeEl(doc, 'input', 'kanban-lane-rename-input');
        renameInput.type = 'text';
        renameInput.value = lane.title;
        renameInput.setAttribute('aria-label', `Rename lane ${lane.title}`);
        setDataAttr(renameInput, 'drawerRole', 'data-drawer-role', 'rename');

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
        setDataAttr(doneRadio, 'drawerRole', 'data-drawer-role', 'done');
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
        setDataAttr(leftBtn, 'drawerRole', 'data-drawer-role', 'move-left');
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
        setDataAttr(rightBtn, 'drawerRole', 'data-drawer-role', 'move-right');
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
        setDataAttr(deleteBtn, 'drawerRole', 'data-drawer-role', 'delete');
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

        const rowControls = {
          rename: renameInput,
          done: doneRadio,
          'move-left': leftBtn,
          'move-right': rightBtn,
          delete: deleteBtn,
        };
        rowControlsByLaneId.set(lane.id, rowControls);
        rowControlsList.push(rowControls);
      }

      const addForm = makeEl(doc, 'form', 'kanban-lane-add-form');
      const addInput = makeEl(doc, 'input', '');
      addInput.type = 'text';
      addInput.placeholder = 'New lane title…';
      addInput.setAttribute('aria-label', 'New lane title');
      setDataAttr(addInput, 'drawerRole', 'data-drawer-role', 'add-input');

      const addBtn = makeEl(doc, 'button', 'btn btn-secondary btn-xs', 'Add lane');
      addBtn.type = 'submit';
      setDataAttr(addBtn, 'drawerRole', 'data-drawer-role', 'add-submit');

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

      const nextFocusEl = resolveDrawerFocusTarget(
        savedFocus,
        rowControlsByLaneId,
        rowControlsList,
        addInput,
        addBtn,
      );
      isRenderingDrawer = false;

      if (nextFocusEl) {
        focusedDrawerEl = nextFocusEl;
        if (typeof nextFocusEl.focus === 'function') {
          nextFocusEl.focus();
        }
        if (
          savedFocus &&
          (savedFocus.role === 'rename' || savedFocus.role === 'add-input') &&
          getDataAttr(nextFocusEl, 'drawerRole', 'data-drawer-role') === savedFocus.role &&
          savedFocus.selectionStart !== null &&
          savedFocus.selectionEnd !== null &&
          typeof nextFocusEl.setSelectionRange === 'function'
        ) {
          try {
            nextFocusEl.setSelectionRange(
              savedFocus.selectionStart,
              savedFocus.selectionEnd,
              savedFocus.selectionDirection,
            );
          } catch (_err) {
            // Ignore selection restoration errors on unsupported inputs.
          }
        }
        syncInteractionState();
      } else if (focusedDrawerEl !== null) {
        focusedDrawerEl = null;
        syncInteractionState();
      }
    }

    function syncSelectOptions(selectEl, lanes, selectedLaneId) {
      clearChildren(selectEl);
      for (const optLane of lanes) {
        const opt = makeEl(doc, 'option', '', optLane.title);
        opt.value = optLane.id;
        opt.selected = optLane.id === selectedLaneId;
        selectEl.appendChild(opt);
      }
      selectEl.value = selectedLaneId;
    }

    function createCardRecord(todo, lane, lanes, laneOptionsSig, helpers) {
      const nextText = todo.text || '';
      const nextDesc = typeof todo.description === 'string' ? todo.description : '';
      const nextDone = Boolean(todo.done);
      const cardEl = makeEl(doc, 'div', `kanban-card${nextDone ? ' is-done' : ''}`);
      cardEl.tabIndex = -1;
      cardEl.draggable = true;
      cardEl.setAttribute('draggable', 'true');
      setDataAttr(cardEl, 'todoId', 'data-todo-id', todo.id);
      setDataAttr(cardEl, 'laneId', 'data-lane-id', lane.id);

      const titleEl = makeEl(doc, 'div', 'kanban-card-title', nextText);
      cardEl.appendChild(titleEl);

      let descEl = null;
      const previewText = helpers && nextDesc ? helpers.stripMarkdownPreview(nextDesc) : '';
      if (previewText) {
        descEl = makeEl(doc, 'div', 'kanban-card-desc', previewText);
        cardEl.appendChild(descEl);
      }

      const footerEl = makeEl(doc, 'div', 'kanban-card-footer');
      const selectEl = makeEl(doc, 'select', 'kanban-card-lane-select');
      selectEl.setAttribute('aria-label', 'Move card to lane');
      syncSelectOptions(selectEl, lanes, lane.id);

      const editBtn = makeEl(doc, 'button', 'btn btn-ghost btn-xs', 'Edit');
      editBtn.type = 'button';
      editBtn.setAttribute('aria-label', 'Edit card');

      const deleteBtn = makeEl(doc, 'button', 'btn btn-ghost btn-xs', 'Delete');
      deleteBtn.type = 'button';
      deleteBtn.setAttribute('aria-label', 'Delete card');

      footerEl.appendChild(selectEl);
      footerEl.appendChild(editBtn);
      footerEl.appendChild(deleteBtn);
      cardEl.appendChild(footerEl);

      return {
        cardEl,
        titleEl,
        descEl,
        footerEl,
        selectEl,
        text: nextText,
        description: nextDesc,
        done: nextDone,
        laneId: lane.id,
        laneOptionsSig,
      };
    }

    function reconcileCardElement(todo, lane, lanes, laneOptionsSig, helpers) {
      let rec = cardRecordsById.get(todo.id);
      if (!rec) {
        rec = createCardRecord(todo, lane, lanes, laneOptionsSig, helpers);
        cardRecordsById.set(todo.id, rec);
        cardElsById.set(todo.id, rec.cardEl);
        return rec.cardEl;
      }

      const nextText = todo.text || '';
      const nextDesc = typeof todo.description === 'string' ? todo.description : '';
      const nextDone = Boolean(todo.done);
      const nextLaneId = lane.id;

      if (
        rec.text === nextText &&
        rec.description === nextDesc &&
        rec.done === nextDone &&
        rec.laneId === nextLaneId &&
        rec.laneOptionsSig === laneOptionsSig
      ) {
        return rec.cardEl;
      }

      if (rec.done !== nextDone) {
        rec.cardEl.classList.toggle('is-done', nextDone);
        rec.done = nextDone;
      }
      if (rec.text !== nextText) {
        rec.titleEl.textContent = nextText;
        rec.text = nextText;
      }
      if (rec.description !== nextDesc) {
        const previewText = helpers && nextDesc ? helpers.stripMarkdownPreview(nextDesc) : '';
        if (previewText) {
          if (rec.descEl) {
            rec.descEl.textContent = previewText;
          } else {
            rec.descEl = makeEl(doc, 'div', 'kanban-card-desc', previewText);
            insertChildBefore(rec.cardEl, rec.descEl, rec.footerEl);
          }
        } else if (rec.descEl) {
          if (rec.descEl.parentNode === rec.cardEl) {
            rec.cardEl.removeChild(rec.descEl);
          }
          rec.descEl = null;
        }
        rec.description = nextDesc;
      }
      if (rec.laneOptionsSig !== laneOptionsSig) {
        syncSelectOptions(rec.selectEl, lanes, nextLaneId);
        rec.laneOptionsSig = laneOptionsSig;
      }
      if (rec.laneId !== nextLaneId) {
        setDataAttr(rec.cardEl, 'laneId', 'data-lane-id', nextLaneId);
        for (const opt of rec.selectEl.children) {
          opt.selected = opt.value === nextLaneId;
        }
        rec.selectEl.value = nextLaneId;
        rec.laneId = nextLaneId;
      }

      return rec.cardEl;
    }

    function createAddCardButton() {
      const addBtn = makeEl(doc, 'button', 'kanban-add-btn', '+ Add card');
      addBtn.type = 'button';
      return addBtn;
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

      const cancelComposer = () => {
        if (submitting) {
          return;
        }
        const prevLaneId = openComposerLaneId;
        openComposerLaneId = null;
        shouldFocusComposer = false;
        syncInteractionState();
        if (prevLaneId) {
          syncLaneFooter(prevLaneId, { focusButton: true });
        }
      };

      cancelBtn.addEventListener('click', () => {
        cancelComposer();
      });

      form.addEventListener('keydown', (event) => {
        if (event && event.key === 'Escape') {
          if (submitting) {
            return;
          }
          if (typeof event.preventDefault === 'function') {
            event.preventDefault();
          }
          if (typeof event.stopPropagation === 'function') {
            event.stopPropagation();
          }
          cancelComposer();
        }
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
              shouldFocusComposer = false;
              syncInteractionState();
              syncLaneFooter(lane.id);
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

    function syncLaneFooter(laneId, footerOpts) {
      const rec = laneRecordsById.get(laneId);
      if (!rec || !doc) {
        return;
      }
      const focusButton = Boolean(footerOpts?.focusButton);
      const shouldShowComposer = openComposerLaneId === laneId;
      if (shouldShowComposer === rec.hasComposer) {
        if (shouldShowComposer && shouldFocusComposer) {
          shouldFocusComposer = false;
          const composerTitle = rec.footerEl?.firstChild;
          if (composerTitle && typeof composerTitle.focus === 'function') {
            composerTitle.focus();
          }
        } else if (
          !shouldShowComposer &&
          focusButton &&
          typeof rec.footerEl?.focus === 'function'
        ) {
          rec.footerEl.focus();
        }
        return;
      }
      let nextFooter;
      if (shouldShowComposer) {
        const lane = (lastBoard?.lanes || []).find((l) => l.id === laneId) || { id: laneId };
        nextFooter = createAddCardComposer(lane);
      } else {
        nextFooter = createAddCardButton();
      }
      replaceChildNode(rec.laneEl, nextFooter, rec.footerEl);
      rec.footerEl = nextFooter;
      rec.hasComposer = shouldShowComposer;
      if (shouldShowComposer && shouldFocusComposer) {
        shouldFocusComposer = false;
        const composerTitle = nextFooter.firstChild;
        if (composerTitle && typeof composerTitle.focus === 'function') {
          composerTitle.focus();
        }
      } else if (!shouldShowComposer && focusButton && typeof nextFooter.focus === 'function') {
        nextFooter.focus();
      }
    }

    function createLaneRecord(lane, count) {
      const laneEl = makeEl(doc, 'section', 'kanban-lane');
      setDataAttr(laneEl, 'laneId', 'data-lane-id', lane.id);

      const headerEl = makeEl(doc, 'div', 'kanban-lane-header');
      const titleEl = makeEl(doc, 'span', 'kanban-lane-title', lane.title);
      headerEl.appendChild(titleEl);
      let roleEl = null;
      if (lane.role === 'default') {
        roleEl = makeEl(doc, 'span', 'kanban-lane-role', 'Default');
        headerEl.appendChild(roleEl);
      } else if (lane.role === 'done') {
        roleEl = makeEl(doc, 'span', 'kanban-lane-role', 'Done');
        headerEl.appendChild(roleEl);
      }
      const countEl = makeEl(doc, 'span', 'kanban-lane-count', String(count));
      headerEl.appendChild(countEl);
      laneEl.appendChild(headerEl);

      const cardsEl = makeEl(doc, 'div', 'kanban-lane-cards');
      setDataAttr(cardsEl, 'laneId', 'data-lane-id', lane.id);
      laneEl.appendChild(cardsEl);

      const hasComposer = openComposerLaneId === lane.id;
      const footerEl = hasComposer ? createAddCardComposer(lane) : createAddCardButton();
      laneEl.appendChild(footerEl);
      if (hasComposer && shouldFocusComposer) {
        shouldFocusComposer = false;
        const composerTitle = footerEl.firstChild;
        if (composerTitle && typeof composerTitle.focus === 'function') {
          composerTitle.focus();
        }
      }

      return {
        laneEl,
        headerEl,
        titleEl,
        roleEl,
        countEl,
        cardsEl,
        emptyEl: null,
        footerEl,
        title: lane.title,
        role: lane.role,
        count,
        hasComposer,
      };
    }

    function renderBoardTrack(board, lanes, grouped, helpers) {
      if (!boardEl || !doc) {
        return;
      }
      if (activeDrag) {
        endDrag();
      }
      const prevScrollLeft = boardEl.scrollLeft;

      let laneOptionsSig = '';
      for (let i = 0; i < lanes.length; i += 1) {
        if (i > 0) laneOptionsSig += '\x01';
        laneOptionsSig += `${lanes[i].id}\x00${lanes[i].title}`;
      }

      const nextLaneIds = new Set();
      const nextTodoIds = new Set();
      for (const lane of lanes) {
        nextLaneIds.add(lane.id);
        const laneTodos = Array.isArray(grouped[lane.id]) ? grouped[lane.id] : [];
        for (const todo of laneTodos) {
          if (todo) {
            nextTodoIds.add(todo.id);
          }
        }
      }

      // Remove deleted cards before reconciling lanes.
      for (const [todoId, cardRec] of cardRecordsById.entries()) {
        if (!nextTodoIds.has(todoId)) {
          if (cardRec.cardEl.parentNode) {
            cardRec.cardEl.parentNode.removeChild(cardRec.cardEl);
          }
          cardRecordsById.delete(todoId);
          cardElsById.delete(todoId);
        }
      }

      // Remove deleted lanes before reconciling lane order.
      for (const [laneId, laneRec] of laneRecordsById.entries()) {
        if (!nextLaneIds.has(laneId)) {
          if (laneRec.laneEl.parentNode === boardEl) {
            boardEl.removeChild(laneRec.laneEl);
          }
          laneRecordsById.delete(laneId);
          laneElsById.delete(laneId);
        }
      }

      for (let i = 0; i < lanes.length; i += 1) {
        const lane = lanes[i];
        const laneTodos = Array.isArray(grouped[lane.id]) ? grouped[lane.id] : [];
        let laneRec = laneRecordsById.get(lane.id);
        if (!laneRec) {
          laneRec = createLaneRecord(lane, laneTodos.length);
          laneRecordsById.set(lane.id, laneRec);
          laneElsById.set(lane.id, laneRec.laneEl);
        } else {
          if (laneRec.title !== lane.title) {
            laneRec.titleEl.textContent = lane.title;
            laneRec.title = lane.title;
          }
          if (laneRec.role !== lane.role) {
            const roleText =
              lane.role === 'default' ? 'Default' : lane.role === 'done' ? 'Done' : '';
            if (roleText) {
              if (laneRec.roleEl) {
                laneRec.roleEl.textContent = roleText;
              } else {
                laneRec.roleEl = makeEl(doc, 'span', 'kanban-lane-role', roleText);
                insertChildBefore(laneRec.headerEl, laneRec.roleEl, laneRec.countEl);
              }
            } else if (laneRec.roleEl) {
              if (laneRec.roleEl.parentNode === laneRec.headerEl) {
                laneRec.headerEl.removeChild(laneRec.roleEl);
              }
              laneRec.roleEl = null;
            }
            laneRec.role = lane.role;
          }
          if (laneRec.count !== laneTodos.length) {
            laneRec.countEl.textContent = String(laneTodos.length);
            laneRec.count = laneTodos.length;
          }
          syncLaneFooter(lane.id);
        }

        const cardsEl = laneRec.cardsEl;
        if (laneTodos.length === 0) {
          for (let k = cardsEl.children.length - 1; k >= 0; k -= 1) {
            const child = cardsEl.children[k];
            if (child !== laneRec.emptyEl) {
              cardsEl.removeChild(child);
            }
          }
          if (!laneRec.emptyEl) {
            laneRec.emptyEl = makeEl(doc, 'div', 'feed-empty', 'No cards');
            cardsEl.appendChild(laneRec.emptyEl);
          } else if (laneRec.emptyEl.parentNode !== cardsEl) {
            cardsEl.appendChild(laneRec.emptyEl);
          }
        } else {
          if (laneRec.emptyEl) {
            if (laneRec.emptyEl.parentNode === cardsEl) {
              cardsEl.removeChild(laneRec.emptyEl);
            }
            laneRec.emptyEl = null;
          }
          for (let j = 0; j < laneTodos.length; j += 1) {
            const todo = laneTodos[j];
            const cardEl = reconcileCardElement(todo, lane, lanes, laneOptionsSig, helpers);
            const currentAtJ = cardsEl.children[j] || null;
            if (currentAtJ !== cardEl) {
              insertChildBefore(cardsEl, cardEl, currentAtJ);
            }
          }
          while (cardsEl.children.length > laneTodos.length) {
            cardsEl.removeChild(cardsEl.children[cardsEl.children.length - 1]);
          }
        }

        const currentLaneAtIndex = boardEl.children[i] || null;
        if (currentLaneAtIndex !== laneRec.laneEl) {
          insertChildBefore(boardEl, laneRec.laneEl, currentLaneAtIndex);
        }
      }

      if (boardEl.scrollLeft !== prevScrollLeft) {
        boardEl.scrollLeft = prevScrollLeft;
      }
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

      todosById.clear();
      for (const todo of todos) {
        if (todo && todo.id != null) {
          todosById.set(String(todo.id), todo);
        }
      }

      lastBoard = board;
      lastGrouped = grouped;

      if (openComposerLaneId !== null && !lanes.some((l) => l.id === openComposerLaneId)) {
        openComposerLaneId = null;
        shouldFocusComposer = false;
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
      const prevComposerLaneId = openComposerLaneId;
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
      if (prevComposerLaneId && !destroyed) {
        syncLaneFooter(prevComposerLaneId);
      }
    }

    function destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      resetTransientState({ closeDrawer: true });
      if (jumpPillsEl && typeof jumpPillsEl.removeEventListener === 'function') {
        jumpPillsEl.removeEventListener('click', onJumpPillsClick);
      }
      if (drawerEl && typeof drawerEl.removeEventListener === 'function') {
        drawerEl.removeEventListener('focusin', onDrawerFocusIn);
        drawerEl.removeEventListener('focusout', onDrawerFocusOut);
        drawerEl.removeEventListener('focus', onDrawerFocusIn, true);
        drawerEl.removeEventListener('blur', onDrawerFocusOut, true);
      }
      if (boardEl && typeof boardEl.removeEventListener === 'function') {
        boardEl.removeEventListener('click', onBoardClick);
        boardEl.removeEventListener('change', onBoardChange);
        boardEl.removeEventListener('dragstart', onBoardDragStart);
        boardEl.removeEventListener('dragover', onBoardDragOver);
        boardEl.removeEventListener('dragleave', onBoardDragLeave);
        boardEl.removeEventListener('drop', onBoardDrop);
        boardEl.removeEventListener('dragend', onBoardDragEnd);
        boardEl.removeEventListener('scroll', onBoardScroll);
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('dragend', onWindowDragEnd);
        win.removeEventListener('resize', onWindowResize);
      }
      pillElsById.clear();
      pillRecordsById.clear();
      laneElsById.clear();
      laneRecordsById.clear();
      cardElsById.clear();
      cardRecordsById.clear();
      todosById.clear();
      dragCardRectCache.clear();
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
