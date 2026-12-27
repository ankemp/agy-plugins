import manifest from '../../plugin.json' with { type: 'json' };
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  applyHostFonts,
} from '@modelcontextprotocol/ext-apps';
import {
  matchesQuery,
  filterAndSortProjects,
  formatRelativeTime,
  countArchivedOlderThan,
} from './project-view-utils.mjs';
import { createInitialHydrationController } from './hydration.mjs';
import { getCruftCounts, createCruftLoaderController } from './cruft-loader.mjs';

const app = new App({ name: 'AGY Project Manager', version: manifest.version }, {});

const state = {
  loading: true,
  refreshing: false,
  busyKey: null,
  error: null,
  data: null,
  filterText: '',
  userEditedFilter: false,
  hideNoCleanup: false,
  hideNoConversations: false,
  sortBy: 'last-updated',
  collapsedProjects: new Set(),
  inlineConfirm: null,
  modal: null,
  branchErrors: [],
  cruftOpen: false,
  selectedBackups: new Set(),
  selectedEmptyDirs: new Set(),
  toast: null,
  lastFocusEl: null,
  lastFocusKey: null,
  lastFocusFallbackKeys: [],
};

let toastTimer = null;
let toastSeq = 0;
let filterRenderFrameId = null;
let lastSummaryKey = null;
let activeInlineConfirmEl = null;
let activeInlineConfirmTriggerEl = null;
let cruftDom = createEmptyCruftDom();

function createEmptyCruftDom() {
  return {
    sectionEl: null,
    headerBtn: null,
    chevronEl: null,
    bodyEl: null,
    selectAllBtn: null,
    clearSelectionBtn: null,
    cleanSelectedBtn: null,
    backupCheckboxes: [],
    emptyDirCheckboxes: [],
  };
}

function cancelScheduledFilterRender() {
  if (filterRenderFrameId !== null) {
    cancelAnimationFrame(filterRenderFrameId);
    filterRenderFrameId = null;
  }
}

function scheduleFilterRender() {
  if (filterRenderFrameId !== null) return;
  filterRenderFrameId = requestAnimationFrame(() => {
    filterRenderFrameId = null;
    renderContent();
  });
}

function unmountInlineConfirmEl() {
  if (activeInlineConfirmEl) {
    activeInlineConfirmEl.remove();
    activeInlineConfirmEl = null;
  }
}

function clearInlineConfirm({ restoreFocus = false } = {}) {
  state.inlineConfirm = null;
  unmountInlineConfirmEl();
  const trigger = activeInlineConfirmTriggerEl;
  activeInlineConfirmTriggerEl = null;
  if (restoreFocus && trigger?.isConnected && typeof trigger.focus === 'function') {
    trigger.focus();
  }
}

function openInlineConfirm(confirmState, rowEl, triggerEl, buildConfirmEl) {
  unmountInlineConfirmEl();
  state.inlineConfirm = confirmState;
  activeInlineConfirmTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : null;
  const panelEl = buildConfirmEl();
  rowEl.appendChild(panelEl);
  activeInlineConfirmEl = panelEl;
}

const cruftLoader = createCruftLoaderController({
  callTool: (req) => app.callServerTool(req),
  getData: () => state.data,
  onCruftLoaded(nextCruft) {
    if (!state.data) return;
    state.data.cruft = nextCruft;
    if (state.data.summary) {
      state.data.summary.cruftCount = nextCruft.counts.total;
    }
    syncCruftSelections(nextCruft);
  },
  onStateChange() {
    renderHeaderControls();
    renderContent();
  },
});

const initialHydration = createInitialHydrationController({
  onHydrate(initialState) {
    cruftLoader.invalidate();
    state.data = initialState;
    state.error = null;
    state.loading = false;
    state.refreshing = false;
    if (state.data?.cruft?.detailsLoaded || getCruftCounts(state.data?.cruft).total === 0) {
      syncCruftSelections(state.data?.cruft);
    }
    render();
    if (
      state.cruftOpen &&
      !state.data?.cruft?.detailsLoaded &&
      getCruftCounts(state.data?.cruft).total > 0
    ) {
      cruftLoader.load({ force: true });
    }
  },
  onFallbackFetch() {
    fetchState();
  },
});

const dom = {
  summaryPills: document.getElementById('summary-pills'),
  cruftJumpBtn: document.getElementById('cruft-jump-btn'),
  cruftBadgeCount: document.getElementById('cruft-badge-count'),
  refreshBtn: document.getElementById('refresh-btn'),
  filterInput: document.getElementById('filter-input'),
  filterClearBtn: document.getElementById('filter-clear-btn'),
  toggleHideNoCleanup: document.getElementById('toggle-hide-no-cleanup'),
  toggleHideNoConversations: document.getElementById('toggle-hide-no-conversations'),
  sortSelect: document.getElementById('sort-select'),
  bannersRegion: document.getElementById('banners-region'),
  toastRegion: document.getElementById('toast-region'),
  contentRegion: document.getElementById('content-region'),
  confirmModal: document.getElementById('confirm-modal'),
  modalPanel: document.getElementById('modal-panel'),
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null || val === false) continue;
    if (key === 'className') {
      node.className = val;
    } else if (key === 'textContent') {
      node.textContent = String(val);
    } else if (key === 'checked' || key === 'disabled') {
      node[key] = Boolean(val);
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else {
      node.setAttribute(key, String(val));
    }
  }
  const childList = Array.isArray(children) ? children : [children];
  for (const child of childList) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function toDomId(prefix, value) {
  const encoded = encodeURIComponent(String(value ?? '')).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${prefix}-${encoded || 'item'}`;
}

function isElementVisible(node) {
  if (!(node instanceof HTMLElement)) return false;
  if (node.hidden || node.closest('.hidden, [hidden], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return node.getClientRects().length > 0;
}

function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

function findByFocusKey(key, root = document) {
  if (!key || !root) return null;
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
  }
  for (const node of root.querySelectorAll('[data-focus-key]')) {
    if (node.getAttribute('data-focus-key') === key) return node;
  }
  return null;
}

function focusIfAvailable(node) {
  if (!(node instanceof HTMLElement)) return false;
  if (!node.isConnected || node.disabled) return false;
  if (node.closest('.hidden, [hidden]')) return false;
  node.focus();
  return document.activeElement === node;
}

function getParentHeaderFocusKey(node) {
  if (!(node instanceof HTMLElement)) return null;
  const projectCard = node.closest('.project-card');
  if (projectCard) {
    return projectCard.querySelector('.project-header')?.getAttribute('data-focus-key') || null;
  }
  if (node.closest('.cruft-section')) {
    return 'cruft:header';
  }
  return null;
}

function getModalFallbackFocusKeys(modalData) {
  if (!modalData) return [];
  if (modalData.kind === 'env') {
    const keys = [];
    if (modalData.projectId && modalData.envId) {
      keys.push(`env-action:${modalData.projectId}:${modalData.envId}`);
    }
    if (modalData.projectId) {
      keys.push(`project:${modalData.projectId}`);
    }
    return keys;
  }
  if (modalData.kind === 'unreferenced') {
    const keys = [];
    if (modalData.worktree?.path) {
      keys.push(`unref-action:${modalData.worktree.path}`);
    }
    keys.push('cruft:header');
    return keys;
  }
  if (modalData.kind === 'purge-archived' && modalData.project?.id) {
    return [`purge-archived:${modalData.project.id}`, `project:${modalData.project.id}`];
  }
  return [];
}

function handleGroupArrowNavigation(e, items, { orientation = 'horizontal' } = {}) {
  const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
  const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
  if (e.key !== prevKey && e.key !== nextKey && e.key !== 'Home' && e.key !== 'End') {
    return false;
  }
  const enabledItems = Array.from(items).filter(
    (item) => item instanceof HTMLElement && !item.disabled && isElementVisible(item),
  );
  if (enabledItems.length === 0) return false;
  const currentIndex = enabledItems.indexOf(e.target);
  if (currentIndex === -1) return false;

  let nextIndex = currentIndex;
  if (e.key === nextKey) {
    nextIndex = (currentIndex + 1) % enabledItems.length;
  } else if (e.key === prevKey) {
    nextIndex = (currentIndex - 1 + enabledItems.length) % enabledItems.length;
  } else if (e.key === 'Home') {
    nextIndex = 0;
  } else if (e.key === 'End') {
    nextIndex = enabledItems.length - 1;
  }

  e.preventDefault();
  enabledItems[nextIndex].focus();
  return true;
}

function applyHostThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

function showToast(text, tone = 'success') {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastSeq += 1;
  state.toast = { id: toastSeq, text, tone };
  renderToast();
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast();
  }, 4500);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes ?? 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function unreferencedNeedsForce(wt) {
  return Boolean(
    !wt.parentRepoPath ||
      wt.state === 'dirty' ||
      wt.state === 'unpushed' ||
      wt.state === 'non-git' ||
      wt.state === 'error',
  );
}

function getBranchDeletePolicy(worktrees) {
  const gitPresent = (worktrees || []).filter(
    (wt) => wt.exists && wt.inContainment && wt.state !== 'non-git',
  );
  if (gitPresent.length === 0) {
    return { showCheckbox: false, disabled: true, label: '', tooltip: '' };
  }

  const withRepo = gitPresent.filter((wt) => Boolean(wt.parentRepoPath));
  const deletable = withRepo.filter(
    (wt) => Boolean(wt.branch) && !wt.isDetached && !wt.isProtectedBranch,
  );

  if (deletable.length > 0) {
    const branches = Array.from(new Set(deletable.map((wt) => wt.branch)));
    const label =
      branches.length === 1
        ? `Delete local branch '${branches[0]}'`
        : `Delete local branches (${branches.join(', ')})`;
    const hasProtected = withRepo.some((wt) => wt.isProtectedBranch || wt.isDetached || !wt.branch);
    const tooltip = hasProtected
      ? 'Protected branches (main, master, defaultBranch) and detached HEADs will be kept.'
      : '';
    return { showCheckbox: true, disabled: false, label, tooltip };
  }

  const missingRepoOnly = withRepo.length === 0;
  if (missingRepoOnly) {
    return {
      showCheckbox: true,
      disabled: true,
      label: 'Delete local branch (parent repo missing)',
      tooltip: 'Parent git repository is missing on disk; local branch cannot be deleted.',
    };
  }

  const protectedNames = Array.from(
    new Set(withRepo.filter((wt) => wt.isProtectedBranch && wt.branch).map((wt) => wt.branch)),
  );
  const detachedOnly = withRepo.every((wt) => wt.isDetached || !wt.branch);

  if (protectedNames.length > 0) {
    return {
      showCheckbox: true,
      disabled: true,
      label: `Delete local branch '${protectedNames.join(', ')}' (protected)`,
      tooltip: 'Protected branches (main, master, defaultBranch) cannot be deleted.',
    };
  }

  if (detachedOnly) {
    return {
      showCheckbox: true,
      disabled: true,
      label: 'Delete local branch (detached HEAD)',
      tooltip: 'Detached HEAD has no local branch to delete.',
    };
  }

  return {
    showCheckbox: true,
    disabled: true,
    label: 'Delete local branch (unavailable)',
    tooltip: 'Protected branch or detached HEAD cannot be deleted.',
  };
}

function addBranchErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return;
  for (const err of errors) {
    const id = `${err.repoPath || ''}::${err.branch || ''}`;
    const existing = state.branchErrors.find((item) => item.id === id);
    const nextItem = {
      id,
      code: err.code || 'GIT_ERROR',
      branch: err.branch || '',
      repoPath: err.repoPath || '',
      defaultBranch: err.defaultBranch ?? null,
      message: err.message || 'Failed to delete local branch',
      busy: false,
    };
    if (existing) {
      Object.assign(existing, nextItem);
    } else {
      state.branchErrors.push(nextItem);
    }
  }
}

function syncCruftSelections(cruft) {
  const validBackups = new Set((cruft?.backupFiles || []).map((b) => b.path));
  const validDirs = new Set((cruft?.emptyDirs || []).map((d) => d.path));
  state.selectedBackups = new Set(
    Array.from(state.selectedBackups).filter((p) => validBackups.has(p)),
  );
  state.selectedEmptyDirs = new Set(
    Array.from(state.selectedEmptyDirs).filter((p) => validDirs.has(p)),
  );
}

async function fetchState({ silent = false, preserveError = false } = {}) {
  initialHydration.markFetched();
  if (!state.data && !silent) {
    state.loading = true;
  } else {
    state.refreshing = true;
  }
  if (!preserveError) state.error = null;
  renderHeaderControls();
  if (!state.data) renderContent();

  try {
    const res = await app.callServerTool({ name: 'app_get_state', arguments: {} });
    if (res?.isError) {
      throw new Error(res?.content?.[0]?.text || 'Failed to load project state');
    }
    if (!res?.structuredContent || typeof res.structuredContent !== 'object') {
      throw new Error('Invalid empty state response from server');
    }
    cruftLoader.invalidate();
    state.data = res.structuredContent;
    const cruftCounts = getCruftCounts(state.data?.cruft);
    if (state.data?.cruft?.detailsLoaded || cruftCounts.total === 0) {
      syncCruftSelections(state.data?.cruft);
    }
    if (state.cruftOpen && !state.data?.cruft?.detailsLoaded && cruftCounts.total > 0) {
      await cruftLoader.load({ force: true });
    }
  } catch (err) {
    if (!preserveError || !state.error) {
      state.error = err?.message || 'Failed to fetch AGY project state';
    }
  } finally {
    state.loading = false;
    state.refreshing = false;
    render();
  }
}

function closeModal({ restoreFocus = true } = {}) {
  const prevFocusEl = state.lastFocusEl;
  const prevFocusKey = state.lastFocusKey;
  const prevFallbackKeys = Array.isArray(state.lastFocusFallbackKeys)
    ? state.lastFocusFallbackKeys
    : [];

  state.modal = null;
  state.lastFocusEl = null;
  state.lastFocusKey = null;
  state.lastFocusFallbackKeys = [];
  renderModal();

  if (!restoreFocus) return;

  if (focusIfAvailable(prevFocusEl)) return;
  if (prevFocusKey && focusIfAvailable(findByFocusKey(prevFocusKey))) return;
  for (const key of prevFallbackKeys) {
    if (key && key !== prevFocusKey && focusIfAvailable(findByFocusKey(key))) return;
  }
  focusIfAvailable(dom.refreshBtn);
}

function closeActiveOverlay() {
  if (state.busyKey) return;
  if (state.modal) {
    closeModal();
    return;
  }
  if (state.inlineConfirm) {
    clearInlineConfirm({ restoreFocus: true });
  }
}

function openModal(modalData, triggerEl = null) {
  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const fallbackFocusEl =
    activeEl && activeInlineConfirmEl?.contains(activeEl) ? activeInlineConfirmTriggerEl : activeEl;
  const trigger = triggerEl instanceof HTMLElement ? triggerEl : fallbackFocusEl;
  state.lastFocusEl = trigger;
  state.lastFocusKey = trigger?.getAttribute?.('data-focus-key') || null;
  state.lastFocusFallbackKeys = getModalFallbackFocusKeys(modalData);
  clearInlineConfirm({ restoreFocus: false });
  state.modal = modalData;
  renderModal();
  const cancelBtn = document.getElementById('modal-cancel-btn');
  if (cancelBtn) cancelBtn.focus();
}

async function handlePruneMissingEnv(project, env) {
  const key = `prune-env:${project.id}:${env.id}`;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_prune_orphans',
      arguments: {
        mode: 'missing-env',
        projectId: project.id,
        envId: env.id,
        expectedMtimeMs: project.mtimeMs,
      },
    });
    const sc = res?.structuredContent || {};
    if (sc.error === 'MTIME_CONFLICT') {
      state.error = 'Project JSON was modified externally. Refreshed latest state — please retry.';
      await fetchState({ silent: true, preserveError: true });
      return;
    }
    if (res?.isError || !sc.ok) {
      state.error = sc.error || res?.content?.[0]?.text || 'Failed to prune missing environment';
      return;
    }
    addBranchErrors(sc.branchDeleteErrors);
    showToast(`Pruned missing environment '${env.name}'.`);
    await fetchState({ silent: true });
  } catch (err) {
    state.error = err?.message || 'Failed to prune missing environment';
  } finally {
    state.busyKey = null;
    render();
  }
}

async function submitDeleteEnvironment({
  projectId,
  envId,
  envName,
  expectedMtimeMs,
  force,
  deleteBranch,
  triggerEl = null,
}) {
  const key = `del-env:${projectId}:${envId}`;
  const hadModal = Boolean(state.modal);
  let shouldCloseModal = false;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_delete_environment',
      arguments: {
        projectId,
        envId,
        expectedMtimeMs,
        force: Boolean(force),
        deleteBranch: Boolean(deleteBranch),
      },
    });
    const sc = res?.structuredContent || {};

    if (sc.error === 'MTIME_CONFLICT') {
      shouldCloseModal = hadModal;
      state.inlineConfirm = null;
      state.error = 'Project JSON was modified externally. Refreshed latest state — please retry.';
      await fetchState({ silent: true, preserveError: true });
      return;
    }

    if (sc.requiresForce) {
      const project = state.data?.projects?.find((p) => p.id === projectId);
      const env = project?.environments?.find((e) => e.id === envId);
      state.busyKey = null;
      openModal(
        {
          kind: 'env',
          projectId,
          envId,
          projectName: project?.name || '',
          envName: envName || env?.name || envId,
          expectedMtimeMs,
          worktrees: sc.worktrees || env?.worktrees || [],
          deleteBranch: Boolean(deleteBranch),
        },
        triggerEl,
      );
      return;
    }

    addBranchErrors(sc.branchDeleteErrors);

    if (res?.isError || (!sc.ok && !sc.jsonUpdated)) {
      shouldCloseModal = hadModal;
      state.error =
        sc.error || res?.content?.[0]?.text || `Failed to delete environment '${envName}'.`;
      return;
    }

    shouldCloseModal = hadModal;
    state.inlineConfirm = null;
    if (!sc.ok && sc.error) {
      state.error = `Partial failure: ${sc.error}`;
    } else if (sc.branchDeleteErrors?.length) {
      showToast(`Removed environment '${envName}'; branch deletion needs attention.`, 'warning');
    } else {
      showToast(`Deleted environment '${envName}'.`);
    }
    await fetchState({ silent: true, preserveError: Boolean(!sc.ok && sc.error) });
  } catch (err) {
    shouldCloseModal = hadModal;
    state.error = err?.message || `Failed to delete environment '${envName}'.`;
  } finally {
    state.busyKey = null;
    render();
    if (shouldCloseModal) {
      closeModal();
    } else if (state.modal) {
      const cancelBtn = document.getElementById('modal-cancel-btn');
      if (cancelBtn) cancelBtn.focus();
    }
  }
}

async function submitDeleteUnreferencedWorktree({
  worktree,
  force,
  deleteBranch,
  triggerEl = null,
}) {
  const key = `del-orphan:${worktree.path}`;
  const hadModal = Boolean(state.modal);
  let shouldCloseModal = false;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_prune_orphans',
      arguments: {
        mode: 'unreferenced-worktree',
        worktreePath: worktree.path,
        force: Boolean(force),
        deleteBranch: Boolean(deleteBranch),
      },
    });
    const sc = res?.structuredContent || {};

    if (sc.requiresForce) {
      state.busyKey = null;
      openModal(
        {
          kind: 'unreferenced',
          worktree: { ...worktree, ...(sc.status || {}) },
          deleteBranch: Boolean(deleteBranch),
        },
        triggerEl,
      );
      return;
    }

    addBranchErrors(sc.branchDeleteErrors);

    if (res?.isError || !sc.ok) {
      shouldCloseModal = hadModal;
      state.error = sc.error || res?.content?.[0]?.text || 'Failed to remove unreferenced worktree';
      return;
    }

    shouldCloseModal = hadModal;
    state.inlineConfirm = null;
    const label = `${worktree.repoDirName}/${worktree.envDirName}`;
    if (sc.branchDeleteErrors?.length) {
      showToast(`Removed worktree '${label}'; branch deletion needs attention.`, 'warning');
    } else {
      showToast(`Removed unreferenced worktree '${label}'.`);
    }
    await fetchState({ silent: true });
  } catch (err) {
    shouldCloseModal = hadModal;
    state.error = err?.message || 'Failed to remove unreferenced worktree';
  } finally {
    state.busyKey = null;
    render();
    if (shouldCloseModal) {
      closeModal();
    } else if (state.modal) {
      const cancelBtn = document.getElementById('modal-cancel-btn');
      if (cancelBtn) cancelBtn.focus();
    }
  }
}

async function handleForceDeleteBranch(item) {
  item.busy = true;
  state.error = null;
  renderBanners();

  try {
    const res = await app.callServerTool({
      name: 'app_delete_environment',
      arguments: {
        forceBranchOnly: true,
        repoPath: item.repoPath,
        branch: item.branch,
        defaultBranch: item.defaultBranch ?? null,
      },
    });
    const sc = res?.structuredContent || {};
    if (res?.isError || !sc.deleted) {
      item.busy = false;
      item.message = sc.message || res?.content?.[0]?.text || 'Failed to force delete branch';
      renderBanners();
      return;
    }

    state.branchErrors = state.branchErrors.filter((entry) => entry.id !== item.id);
    showToast(`Force deleted branch '${item.branch}'.`);
    renderBanners();
  } catch (err) {
    item.busy = false;
    item.message = err?.message || 'Failed to force delete branch';
    renderBanners();
  }
}

async function handleCleanupCruft(backupPaths, emptyDirPaths) {
  if (backupPaths.length === 0 && emptyDirPaths.length === 0) return;
  state.busyKey = 'cleanup-cruft';
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_cleanup_cruft',
      arguments: {
        backupPaths,
        emptyDirPaths,
      },
    });
    const sc = res?.structuredContent || {};
    if (res?.isError) {
      state.error = sc.error || res?.content?.[0]?.text || 'Failed to clean cruft items';
      return;
    }

    const deletedCount = Array.isArray(sc.deleted) ? sc.deleted.length : 0;
    const errors = Array.isArray(sc.errors) ? sc.errors : [];
    if (errors.length > 0) {
      state.error = `Cleaned ${deletedCount} item(s), with ${errors.length} error(s): ${errors
        .map((e) => e.message)
        .join('; ')}`;
    } else {
      showToast(`Cleaned ${deletedCount} cruft item(s).`);
    }
    await fetchState({ silent: true, preserveError: errors.length > 0 });
  } catch (err) {
    state.error = err?.message || 'Failed to clean cruft items';
  } finally {
    state.busyKey = null;
    render();
  }
}

const PURGE_PRESETS = [
  { label: '7 days', amount: 7, unit: 'days' },
  { label: '30 days', amount: 30, unit: 'days' },
  { label: '90 days', amount: 90, unit: 'days' },
  { label: '6 months', amount: 6, unit: 'months' },
];

function parsePurgeAmount(rawValue) {
  if (typeof rawValue === 'number') {
    return Number.isInteger(rawValue) && rawValue >= 1 && rawValue <= 3650 ? rawValue : null;
  }
  const trimmed = String(rawValue ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isInteger(num) && num >= 1 && num <= 3650 ? num : null;
}

function purgeUnitLabel(amount, unit) {
  return amount === 1 ? unit.slice(0, -1) : unit;
}

async function submitPurgeArchived(project, amount, unit) {
  if (!project?.id) return;
  const parsedAmount = parsePurgeAmount(amount);
  if (parsedAmount === null || !['days', 'weeks', 'months'].includes(unit)) {
    return;
  }

  const key = `purge:${project.id}`;
  const hadModal = Boolean(state.modal);
  let shouldCloseModal = false;
  state.busyKey = key;
  state.error = null;
  render();

  try {
    const res = await app.callServerTool({
      name: 'app_purge_archived_chats',
      arguments: {
        projectId: project.id,
        amount: parsedAmount,
        unit,
        dryRun: false,
      },
    });
    const sc = res?.structuredContent || {};
    const errorMsgs = Array.isArray(sc.errors)
      ? sc.errors.map((e) => e?.message).filter(Boolean)
      : [];

    shouldCloseModal = hadModal;

    if (res?.isError || !sc.ok || errorMsgs.length > 0) {
      const deletedCount = sc.deletedCount ?? 0;
      const freedBytes = sc.freedBytes ?? 0;
      state.error =
        errorMsgs.length > 0
          ? deletedCount > 0
            ? `Purged ${deletedCount} archived conversation(s) (${formatBytes(freedBytes)} freed), with ${errorMsgs.length} error(s): ${errorMsgs.join('; ')}`
            : `Failed to purge archived conversations: ${errorMsgs.join('; ')}`
          : sc.error || res?.content?.[0]?.text || 'Failed to purge archived conversations';
      await fetchState({ silent: true, preserveError: true });
      return;
    }

    const deletedCount = sc.deletedCount ?? 0;
    const freedBytes = sc.freedBytes ?? 0;
    await fetchState({ silent: true });
    showToast(
      `Purged ${deletedCount} archived conversation(s) (${formatBytes(freedBytes)} freed).`,
      'success',
    );
  } catch (err) {
    shouldCloseModal = hadModal;
    state.error = err?.message || 'Failed to purge archived conversations';
    await fetchState({ silent: true, preserveError: true });
  } finally {
    state.busyKey = null;
    render();
    if (shouldCloseModal) {
      closeModal();
    }
  }
}

function worktreeMetricsSummary(wt) {
  const parts = [];
  if (wt.modifiedCount > 0) parts.push(`${wt.modifiedCount} modified`);
  if (wt.untrackedCount > 0) parts.push(`${wt.untrackedCount} untracked`);
  if (wt.aheadCount > 0) parts.push(`${wt.aheadCount} unpushed`);
  if (wt.behindCount > 0) parts.push(`${wt.behindCount} behind`);
  if (wt.exists && wt.inContainment && !wt.parentRepoPath && wt.state !== 'non-git') {
    parts.push('parent repo missing');
  }
  return parts;
}

function renderBadge(stateName, text = stateName) {
  return el('span', { className: `badge badge-${stateName}`, textContent: text });
}

function renderWorktreeDetails(wt) {
  const metrics = worktreeMetricsSummary(wt);
  const branchText = wt.isDetached
    ? 'detached HEAD'
    : wt.branch
      ? wt.branch
      : wt.state === 'non-git'
        ? 'non-git folder'
        : null;

  return el('div', { className: 'worktree-item' }, [
    el('div', { className: 'worktree-top' }, [
      renderBadge(wt.state),
      branchText ? el('span', { className: 'mono', textContent: branchText }) : null,
      wt.isDetached ? renderBadge('info', 'detached') : null,
      wt.isProtectedBranch ? renderBadge('info', 'protected') : null,
      !wt.inContainment && wt.exists
        ? renderBadge('info', 'Unlinks from JSON only; folder on disk is kept')
        : null,
      ...metrics.map((m) => el('span', { className: 'hint-text stat-num', textContent: m })),
      wt.error ? el('span', { className: 'hint-text', textContent: wt.error }) : null,
    ]),
    el('span', {
      className: 'path-text mono',
      title: wt.path || wt.folderUri,
      textContent: wt.path || wt.folderUri,
    }),
  ]);
}

function renderBranchToggle(policy, checked, onChange, disabled, focusKey = undefined) {
  if (!policy.showCheckbox) return null;
  const isDisabled = disabled || policy.disabled;
  return el(
    'label',
    {
      className: `checkbox-label${isDisabled ? ' is-disabled' : ''}`,
      title: policy.tooltip || undefined,
    },
    [
      el('input', {
        type: 'checkbox',
        checked: !isDisabled && checked,
        disabled: isDisabled,
        title: policy.tooltip || undefined,
        'data-focus-key': focusKey,
        onChange: (e) => onChange(e.target.checked),
      }),
      el('span', { textContent: policy.label }),
    ],
  );
}

function renderInlineConfirm({
  worktrees,
  deleteBranch,
  onToggleBranch,
  onConfirm,
  onCancel,
  busy,
  focusKeyPrefix,
}) {
  const policy = getBranchDeletePolicy(worktrees);
  return el('div', { className: 'inline-confirm' }, [
    renderBranchToggle(
      policy,
      deleteBranch,
      onToggleBranch,
      busy,
      focusKeyPrefix ? `${focusKeyPrefix}:branch` : undefined,
    ),
    el('div', { className: 'inline-confirm-actions' }, [
      el('span', {
        className: 'hint-text',
        textContent: worktrees.some((w) => w.exists && !w.inContainment)
          ? 'Out-of-containment folders will only be unlinked from JSON.'
          : 'Press Confirm Delete to remove worktree and update project JSON.',
      }),
      el('div', { className: 'env-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-xs',
          disabled: busy,
          'data-focus-key': focusKeyPrefix ? `${focusKeyPrefix}:cancel` : undefined,
          textContent: 'Cancel',
          onClick: onCancel,
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-xs',
          disabled: busy,
          'data-focus-key': focusKeyPrefix ? `${focusKeyPrefix}:confirm` : undefined,
          textContent: busy ? 'Deleting...' : 'Confirm Delete',
          onClick: onConfirm,
        }),
      ]),
    ]),
  ]);
}

function renderEnvironmentRow(project, env) {
  const isConfirming =
    state.inlineConfirm?.kind === 'env' &&
    state.inlineConfirm.projectId === project.id &&
    state.inlineConfirm.envId === env.id;
  const busy =
    state.busyKey === `del-env:${project.id}:${env.id}` ||
    state.busyKey === `prune-env:${project.id}:${env.id}`;
  const anyBusy = Boolean(state.busyKey);
  const actionFocusKey = `env-action:${project.id}:${env.id}`;

  const branches = Array.from(
    new Set(env.worktrees.map((w) => (w.isDetached ? 'detached' : w.branch)).filter(Boolean)),
  );
  const allUnlinkedOnly =
    env.worktrees.length > 0 && env.worktrees.every((w) => w.exists && !w.inContainment);

  let rowEl;
  const buildConfirmEl = () =>
    renderInlineConfirm({
      worktrees: env.worktrees,
      deleteBranch: state.inlineConfirm?.deleteBranch ?? false,
      busy,
      focusKeyPrefix: `inline-env:${project.id}:${env.id}`,
      onToggleBranch: (checked) => {
        if (state.inlineConfirm) state.inlineConfirm.deleteBranch = checked;
      },
      onCancel: () => {
        clearInlineConfirm({ restoreFocus: true });
      },
      onConfirm: (e) =>
        submitDeleteEnvironment({
          projectId: project.id,
          envId: env.id,
          envName: env.name,
          expectedMtimeMs: project.mtimeMs,
          force: false,
          deleteBranch: state.inlineConfirm?.deleteBranch ?? false,
          triggerEl: e?.currentTarget || null,
        }),
    });

  let actionBtn;
  if (env.state === 'missing') {
    actionBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-xs',
      disabled: anyBusy,
      'data-focus-key': actionFocusKey,
      textContent: busy ? 'Pruning...' : 'Prune',
      title: 'Remove stale missing-path environment reference from project JSON',
      onClick: () => handlePruneMissingEnv(project, env),
    });
  } else {
    actionBtn = el('button', {
      type: 'button',
      className: env.requiresForce ? 'btn btn-danger btn-xs' : 'btn btn-secondary btn-xs',
      disabled: anyBusy,
      'data-focus-key': actionFocusKey,
      textContent: busy ? 'Working...' : 'Delete',
      onClick: (e) => {
        if (env.requiresForce) {
          openModal(
            {
              kind: 'env',
              projectId: project.id,
              envId: env.id,
              projectName: project.name,
              envName: env.name,
              expectedMtimeMs: project.mtimeMs,
              worktrees: env.worktrees,
              deleteBranch: false,
            },
            e.currentTarget,
          );
        } else {
          openInlineConfirm(
            {
              kind: 'env',
              projectId: project.id,
              envId: env.id,
              deleteBranch: false,
            },
            rowEl,
            e.currentTarget,
            buildConfirmEl,
          );
        }
      },
    });
  }

  let confirmEl = null;
  if (isConfirming) {
    confirmEl = buildConfirmEl();
    activeInlineConfirmEl = confirmEl;
    activeInlineConfirmTriggerEl = actionBtn;
  }

  rowEl = el('div', { className: 'env-row' }, [
    el('div', { className: 'env-main' }, [
      el('div', { className: 'env-info' }, [
        el('div', { className: 'env-title-line' }, [
          el('span', { className: 'env-name', textContent: env.name }),
          renderBadge(env.state),
          env.worktrees.length > 1
            ? el('span', {
                className: 'badge badge-info',
                textContent: `${env.worktrees.length} worktrees`,
              })
            : null,
          allUnlinkedOnly
            ? renderBadge('info', 'Unlinks from JSON only; folder on disk is kept')
            : null,
        ]),
        el('div', { className: 'env-meta-line' }, [
          branches.length > 0
            ? el('span', { className: 'mono', textContent: branches.join(', ') })
            : null,
        ]),
      ]),
      el('div', { className: 'env-actions' }, [actionBtn]),
    ]),
    el(
      'div',
      { className: 'worktree-sublist' },
      env.worktrees.map((wt) => renderWorktreeDetails(wt)),
    ),
    confirmEl,
  ]);
  return rowEl;
}

function renderProjectMetaBar(project) {
  const convs = project.conversations || {
    totalCount: 0,
    activeCount: 0,
    archivedCount: 0,
    archivedBytes: 0,
    archivedConversations: [],
  };
  const convLabel = convs.totalCount === 1 ? '1 conv' : `${convs.totalCount} convs`;
  const archivedLabel =
    convs.archivedCount > 0
      ? `${convs.archivedCount} archived (${formatBytes(convs.archivedBytes)})`
      : null;

  const isPromptedSort = state.sortBy === 'last-prompted';
  const relTs = formatRelativeTime(isPromptedSort ? project.lastPromptedMs : project.lastUpdatedMs);
  const tsPrefix = isPromptedSort ? 'Prompted' : 'Updated';
  const tsText = relTs === 'Never' ? `${tsPrefix}: Never` : `${tsPrefix} ${relTs}`;

  return el('div', { className: 'project-meta-bar' }, [
    el('div', { className: 'project-meta-stats' }, [
      el('span', { className: 'project-meta-item', textContent: convLabel }),
      archivedLabel
        ? el('span', { className: 'project-meta-item', textContent: archivedLabel })
        : null,
      el('span', { className: 'project-meta-item', textContent: tsText }),
    ]),
    convs.archivedCount > 0
      ? el('div', { className: 'project-meta-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            disabled: Boolean(state.busyKey),
            'data-focus-key': `purge-archived:${project.id}`,
            textContent: 'Purge archived…',
            onClick: (e) => {
              e.stopPropagation();
              openModal(
                { kind: 'purge-archived', project, amount: 30, unit: 'days' },
                e.currentTarget,
              );
            },
          }),
        ])
      : null,
  ]);
}

function renderProjectCardBody(project, panelId) {
  return project.environments.length > 0
    ? el(
        'div',
        { id: panelId, className: 'env-list' },
        project.environments.map((env) => renderEnvironmentRow(project, env)),
      )
    : el('div', { id: panelId, className: 'env-row' }, [
        el('span', { className: 'hint-text', textContent: 'No active environments.' }),
      ]);
}

function renderProjectCard(project) {
  const isCollapsed = state.collapsedProjects.has(project.id);
  const panelId = toDomId('project-panel', project.id);
  const dirtyCount = project.environments.filter((e) => e.state === 'dirty').length;
  const unpushedCount = project.environments.filter((e) => e.state === 'unpushed').length;
  const missingCount = project.environments.filter(
    (e) => e.state === 'missing' || e.state === 'partial-missing',
  ).length;

  const chevronEl = el('span', {
    className: `chevron${isCollapsed ? '' : ' chevron-open'}`,
    'aria-hidden': 'true',
    textContent: '▶',
  });
  let bodyEl = isCollapsed ? null : renderProjectCardBody(project, panelId);
  let cardEl;

  const headerBtn = el(
    'button',
    {
      type: 'button',
      className: 'project-header',
      'data-focus-key': `project:${project.id}`,
      'aria-expanded': String(!isCollapsed),
      'aria-controls': panelId,
      onClick: () => {
        const nextCollapsed = !state.collapsedProjects.has(project.id);
        if (nextCollapsed) {
          state.collapsedProjects.add(project.id);
        } else {
          state.collapsedProjects.delete(project.id);
        }
        headerBtn.setAttribute('aria-expanded', String(!nextCollapsed));
        chevronEl.classList.toggle('chevron-open', !nextCollapsed);
        if (nextCollapsed) {
          if (bodyEl) {
            if (activeInlineConfirmEl && bodyEl.contains(activeInlineConfirmEl)) {
              activeInlineConfirmEl = null;
              activeInlineConfirmTriggerEl = null;
            }
            bodyEl.remove();
            bodyEl = null;
          }
        } else if (!bodyEl) {
          bodyEl = renderProjectCardBody(project, panelId);
          cardEl.appendChild(bodyEl);
        }
      },
    },
    [
      el('div', { className: 'project-header-left' }, [
        chevronEl,
        el('span', { className: 'project-name', textContent: project.name }),
        el('span', {
          className: 'count-pill',
          textContent: String(project.environments.length),
        }),
      ]),
      el('div', { className: 'project-badges' }, [
        dirtyCount > 0 ? renderBadge('dirty', `${dirtyCount} dirty`) : null,
        unpushedCount > 0 ? renderBadge('unpushed', `${unpushedCount} unpushed`) : null,
        missingCount > 0 ? renderBadge('missing', `${missingCount} missing`) : null,
      ]),
    ],
  );

  cardEl = el('article', { className: 'project-card' }, [
    headerBtn,
    renderProjectMetaBar(project),
    bodyEl,
  ]);
  return cardEl;
}

function renderUnreferencedWorktreeRow(wt) {
  const isConfirming =
    state.inlineConfirm?.kind === 'unreferenced' && state.inlineConfirm.worktreePath === wt.path;
  const needsForce = unreferencedNeedsForce(wt);
  const busy = state.busyKey === `del-orphan:${wt.path}`;
  const anyBusy = Boolean(state.busyKey);
  const metrics = worktreeMetricsSummary(wt);
  const actionFocusKey = `unref-action:${wt.path}`;

  let rowEl;
  const buildConfirmEl = () =>
    renderInlineConfirm({
      worktrees: [wt],
      deleteBranch: state.inlineConfirm?.deleteBranch ?? false,
      busy,
      focusKeyPrefix: `inline-unref:${wt.path}`,
      onToggleBranch: (checked) => {
        if (state.inlineConfirm) state.inlineConfirm.deleteBranch = checked;
      },
      onCancel: () => {
        clearInlineConfirm({ restoreFocus: true });
      },
      onConfirm: (e) =>
        submitDeleteUnreferencedWorktree({
          worktree: wt,
          force: false,
          deleteBranch: state.inlineConfirm?.deleteBranch ?? false,
          triggerEl: e?.currentTarget || null,
        }),
    });

  const actionBtn = el('button', {
    type: 'button',
    className: needsForce ? 'btn btn-danger btn-xs' : 'btn btn-secondary btn-xs',
    disabled: anyBusy,
    'data-focus-key': actionFocusKey,
    textContent: busy ? 'Working...' : 'Delete',
    onClick: (e) => {
      if (needsForce) {
        openModal(
          {
            kind: 'unreferenced',
            worktree: wt,
            deleteBranch: false,
          },
          e.currentTarget,
        );
      } else {
        openInlineConfirm(
          {
            kind: 'unreferenced',
            worktreePath: wt.path,
            deleteBranch: false,
          },
          rowEl,
          e.currentTarget,
          buildConfirmEl,
        );
      }
    },
  });

  let confirmEl = null;
  if (isConfirming) {
    confirmEl = buildConfirmEl();
    activeInlineConfirmEl = confirmEl;
    activeInlineConfirmTriggerEl = actionBtn;
  }

  rowEl = el('div', { className: 'cruft-row' }, [
    el('div', { className: 'env-main' }, [
      el('div', { className: 'env-info' }, [
        el('div', { className: 'env-title-line' }, [
          el('span', {
            className: 'env-name',
            textContent: `${wt.repoDirName}/${wt.envDirName}`,
          }),
          renderBadge(wt.state),
          wt.branch ? el('span', { className: 'mono', textContent: wt.branch }) : null,
          wt.isDetached ? el('span', { className: 'mono', textContent: 'detached HEAD' }) : null,
          wt.isDetached ? renderBadge('info', 'detached') : null,
          wt.isProtectedBranch ? renderBadge('info', 'protected') : null,
          ...metrics.map((m) => el('span', { className: 'hint-text stat-num', textContent: m })),
        ]),
        wt.error ? el('div', { className: 'hint-text', textContent: wt.error }) : null,
        el('span', { className: 'path-text mono', title: wt.path, textContent: wt.path }),
      ]),
      el('div', { className: 'env-actions' }, [actionBtn]),
    ]),
    confirmEl,
  ]);
  return rowEl;
}

function syncCruftSelectionToolbar() {
  const selectedCount = state.selectedBackups.size + state.selectedEmptyDirs.size;
  const busy = state.busyKey === 'cleanup-cruft';
  const anyBusy = Boolean(state.busyKey);

  for (const { path, input } of cruftDom.backupCheckboxes) {
    input.checked = state.selectedBackups.has(path);
  }
  for (const { path, input } of cruftDom.emptyDirCheckboxes) {
    input.checked = state.selectedEmptyDirs.has(path);
  }
  if (cruftDom.clearSelectionBtn) {
    cruftDom.clearSelectionBtn.disabled = anyBusy || selectedCount === 0;
  }
  if (cruftDom.cleanSelectedBtn) {
    cruftDom.cleanSelectedBtn.disabled = anyBusy || selectedCount === 0;
    cruftDom.cleanSelectedBtn.textContent = busy
      ? 'Cleaning...'
      : `Clean Selected (${selectedCount})`;
  }
}

function renderCruftBody(cruft, needle) {
  const counts = getCruftCounts(cruft);
  const totalCount = counts.total;
  const busy = state.busyKey === 'cleanup-cruft';
  const anyBusy = Boolean(state.busyKey);
  const cruftLoading = cruftLoader.isLoading();
  const cruftError = cruftLoader.getError();

  cruftDom.selectAllBtn = null;
  cruftDom.clearSelectionBtn = null;
  cruftDom.cleanSelectedBtn = null;
  cruftDom.backupCheckboxes = [];
  cruftDom.emptyDirCheckboxes = [];

  if (cruftLoading) {
    return el('div', { id: 'cruft-panel', className: 'cruft-body' }, [
      el('div', { className: 'hint-text', role: 'status', 'aria-live': 'polite' }, [
        'Loading cruft details...',
      ]),
    ]);
  }

  if (cruftError) {
    return el('div', { id: 'cruft-panel', className: 'cruft-body' }, [
      el('div', { className: 'banner banner-danger', role: 'alert' }, [
        el('div', { className: 'banner-head' }, [
          el('span', {
            className: 'banner-title',
            textContent: 'Failed to load cruft details',
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            disabled: cruftLoading || anyBusy,
            'data-focus-key': 'cruft:retry',
            textContent: 'Retry',
            onClick: () => cruftLoader.load({ force: true }),
          }),
        ]),
        el('div', { className: 'banner-body', textContent: cruftError }),
      ]),
    ]);
  }

  const unref = (cruft?.unreferencedWorktrees || []).filter((w) =>
    matchesQuery(needle, w.repoDirName, w.envDirName, w.branch, w.path),
  );
  const backups = (cruft?.backupFiles || []).filter((b) => matchesQuery(needle, b.name, b.path));
  const emptyDirs = (cruft?.emptyDirs || []).filter((d) => matchesQuery(needle, d.name, d.path));

  const selectedCount = state.selectedBackups.size + state.selectedEmptyDirs.size;
  const selectableCount = (cruft?.backupFiles?.length || 0) + (cruft?.emptyDirs?.length || 0);

  let toolbarEl = null;
  if (selectableCount > 0) {
    cruftDom.selectAllBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-xs',
      disabled: anyBusy,
      'data-focus-key': 'cruft:select-all',
      textContent: 'Select All',
      onClick: () => {
        for (const b of backups) state.selectedBackups.add(b.path);
        for (const d of emptyDirs) state.selectedEmptyDirs.add(d.path);
        syncCruftSelectionToolbar();
      },
    });
    cruftDom.clearSelectionBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-xs',
      disabled: anyBusy || selectedCount === 0,
      'data-focus-key': 'cruft:clear-selection',
      textContent: 'Clear Selection',
      onClick: () => {
        state.selectedBackups.clear();
        state.selectedEmptyDirs.clear();
        syncCruftSelectionToolbar();
        if (
          cruftDom.clearSelectionBtn?.disabled &&
          document.activeElement === cruftDom.clearSelectionBtn
        ) {
          focusIfAvailable(cruftDom.selectAllBtn);
        }
      },
    });
    cruftDom.cleanSelectedBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-xs',
      disabled: anyBusy || selectedCount === 0,
      'data-focus-key': 'cruft:clean-selected',
      textContent: busy ? 'Cleaning...' : `Clean Selected (${selectedCount})`,
      onClick: () =>
        handleCleanupCruft(Array.from(state.selectedBackups), Array.from(state.selectedEmptyDirs)),
    });

    toolbarEl = el('div', { className: 'cruft-toolbar' }, [
      el('div', { className: 'env-actions' }, [cruftDom.selectAllBtn, cruftDom.clearSelectionBtn]),
      el('div', { className: 'env-actions' }, [
        cruftDom.cleanSelectedBtn,
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-xs',
          disabled: anyBusy,
          'data-focus-key': 'cruft:clean-all',
          textContent: busy ? 'Cleaning...' : `Clean All (${selectableCount})`,
          onClick: () =>
            handleCleanupCruft(
              (cruft?.backupFiles || []).map((b) => b.path),
              (cruft?.emptyDirs || []).map((d) => d.path),
            ),
        }),
      ]),
    ]);
  }

  return el('div', { id: 'cruft-panel', className: 'cruft-body' }, [
    totalCount === 0
      ? el('div', {
          className: 'hint-text',
          textContent: 'No orphaned worktrees, backup files, or empty directories found.',
        })
      : null,

    unref.length > 0
      ? el('div', { className: 'cruft-group' }, [
          el('div', { className: 'cruft-group-header' }, [
            el('h2', {
              className: 'cruft-group-title',
              textContent: `Unreferenced Disk Worktrees (${unref.length})`,
            }),
          ]),
          el(
            'div',
            { className: 'cruft-list' },
            unref.map((wt) => renderUnreferencedWorktreeRow(wt)),
          ),
        ])
      : null,

    toolbarEl,

    backups.length > 0
      ? el('div', { className: 'cruft-group' }, [
          el('div', { className: 'cruft-group-header' }, [
            el('h2', {
              className: 'cruft-group-title',
              textContent: `Project JSON Backups (${backups.length})`,
            }),
          ]),
          el(
            'div',
            { className: 'cruft-list' },
            backups.map((b) => {
              const checkbox = el('input', {
                type: 'checkbox',
                checked: state.selectedBackups.has(b.path),
                disabled: anyBusy,
                'data-focus-key': `cruft-backup:${b.path}`,
                onChange: (e) => {
                  if (e.target.checked) state.selectedBackups.add(b.path);
                  else state.selectedBackups.delete(b.path);
                  syncCruftSelectionToolbar();
                },
              });
              cruftDom.backupCheckboxes.push({ path: b.path, input: checkbox });
              return el('div', { className: 'cruft-row' }, [
                el('div', { className: 'cruft-check-row' }, [
                  el('label', { className: 'checkbox-label' }, [
                    checkbox,
                    el('span', { className: 'mono', textContent: b.name }),
                  ]),
                  el('span', {
                    className: 'hint-text stat-num',
                    textContent: formatBytes(b.sizeBytes),
                  }),
                ]),
              ]);
            }),
          ),
        ])
      : null,

    emptyDirs.length > 0
      ? el('div', { className: 'cruft-group' }, [
          el('div', { className: 'cruft-group-header' }, [
            el('h2', {
              className: 'cruft-group-title',
              textContent: `Empty Worktree Directories (${emptyDirs.length})`,
            }),
          ]),
          el(
            'div',
            { className: 'cruft-list' },
            emptyDirs.map((d) => {
              const checkbox = el('input', {
                type: 'checkbox',
                checked: state.selectedEmptyDirs.has(d.path),
                disabled: anyBusy,
                'data-focus-key': `cruft-empty-dir:${d.path}`,
                onChange: (e) => {
                  if (e.target.checked) state.selectedEmptyDirs.add(d.path);
                  else state.selectedEmptyDirs.delete(d.path);
                  syncCruftSelectionToolbar();
                },
              });
              cruftDom.emptyDirCheckboxes.push({ path: d.path, input: checkbox });
              return el('div', { className: 'cruft-row' }, [
                el('div', { className: 'cruft-check-row' }, [
                  el('label', { className: 'checkbox-label' }, [
                    checkbox,
                    el('span', { className: 'mono', textContent: d.name }),
                  ]),
                ]),
              ]);
            }),
          ),
        ])
      : null,
  ]);
}

function setCruftOpen(nextOpen) {
  state.cruftOpen = Boolean(nextOpen);
  if (!cruftDom.sectionEl?.isConnected) return;
  cruftDom.headerBtn.setAttribute('aria-expanded', String(state.cruftOpen));
  cruftDom.chevronEl.classList.toggle('chevron-open', state.cruftOpen);
  if (state.cruftOpen) {
    if (!cruftDom.bodyEl) {
      cruftDom.bodyEl = renderCruftBody(state.data?.cruft, state.filterText.trim().toLowerCase());
      cruftDom.sectionEl.appendChild(cruftDom.bodyEl);
    }
  } else if (cruftDom.bodyEl) {
    if (activeInlineConfirmEl && cruftDom.bodyEl.contains(activeInlineConfirmEl)) {
      activeInlineConfirmEl = null;
      activeInlineConfirmTriggerEl = null;
    }
    cruftDom.bodyEl.remove();
    cruftDom.bodyEl = null;
    cruftDom.selectAllBtn = null;
    cruftDom.clearSelectionBtn = null;
    cruftDom.cleanSelectedBtn = null;
    cruftDom.backupCheckboxes = [];
    cruftDom.emptyDirCheckboxes = [];
  }
}

function openCruftDrawer() {
  const counts = getCruftCounts(state.data?.cruft);
  const needsLoad =
    !state.data?.cruft?.detailsLoaded && counts.total > 0 && !cruftLoader.isLoading();
  if (needsLoad) {
    state.cruftOpen = true;
    cruftLoader.load();
    return;
  }
  setCruftOpen(true);
}

function renderCruftSection(cruft, needle) {
  const counts = getCruftCounts(cruft);
  const totalCount = counts.total;

  cruftDom = createEmptyCruftDom();
  cruftDom.chevronEl = el('span', {
    className: `chevron${state.cruftOpen ? ' chevron-open' : ''}`,
    'aria-hidden': 'true',
    textContent: '▶',
  });
  cruftDom.headerBtn = el(
    'button',
    {
      type: 'button',
      className: 'cruft-header',
      'data-focus-key': 'cruft:header',
      'aria-expanded': String(state.cruftOpen),
      'aria-controls': 'cruft-panel',
      onClick: () => {
        if (state.cruftOpen) {
          setCruftOpen(false);
        } else {
          openCruftDrawer();
        }
      },
    },
    [
      el('div', { className: 'cruft-header-left' }, [
        cruftDom.chevronEl,
        el('span', { className: 'project-name', textContent: 'Orphans & Disk Cruft' }),
        el('span', { className: 'count-pill', textContent: String(totalCount) }),
      ]),
      el('div', { className: 'project-badges' }, [
        counts.unreferencedWorktrees > 0
          ? el('span', {
              className: 'badge badge-info',
              textContent: `${counts.unreferencedWorktrees} unreferenced`,
            })
          : null,
        counts.backupFiles > 0
          ? el('span', {
              className: 'badge badge-info',
              textContent: `${counts.backupFiles} backups`,
            })
          : null,
        counts.emptyDirs > 0
          ? el('span', {
              className: 'badge badge-info',
              textContent: `${counts.emptyDirs} empty dirs`,
            })
          : null,
      ]),
    ],
  );
  cruftDom.bodyEl = state.cruftOpen ? renderCruftBody(cruft, needle) : null;
  cruftDom.sectionEl = el('section', { id: 'cruft-section', className: 'cruft-section' }, [
    cruftDom.headerBtn,
    cruftDom.bodyEl,
  ]);
  return cruftDom.sectionEl;
}

function renderHeaderControls() {
  const summary = state.data?.summary;
  dom.cruftBadgeCount.textContent = String(summary?.cruftCount ?? 0);
  dom.refreshBtn.disabled = state.loading || state.refreshing || Boolean(state.busyKey);
  dom.refreshBtn.textContent = state.refreshing ? 'Refreshing...' : 'Refresh';

  if (dom.filterInput.value !== state.filterText) {
    dom.filterInput.value = state.filterText;
  }
  dom.filterClearBtn.classList.toggle('hidden', state.filterText.length === 0);
  if (dom.toggleHideNoCleanup) {
    dom.toggleHideNoCleanup.setAttribute('aria-pressed', String(state.hideNoCleanup));
  }
  if (dom.toggleHideNoConversations) {
    dom.toggleHideNoConversations.setAttribute('aria-pressed', String(state.hideNoConversations));
  }
  if (dom.sortSelect && dom.sortSelect.value !== state.sortBy) {
    dom.sortSelect.value = state.sortBy;
  }

  const summaryKey = summary
    ? `${summary.projectCount ?? ''}|${summary.environmentCount ?? ''}|${summary.dirtyCount ?? 0}|${summary.unpushedCount ?? 0}|${summary.missingCount ?? 0}`
    : '__none__';
  if (summaryKey !== lastSummaryKey) {
    lastSummaryKey = summaryKey;
    const pills = [];
    if (summary) {
      pills.push(
        el('span', {
          className: 'badge badge-info',
          textContent: `${summary.projectCount} projects`,
        }),
      );
      pills.push(
        el('span', {
          className: 'badge badge-info',
          textContent: `${summary.environmentCount} envs`,
        }),
      );
      if (summary.dirtyCount > 0) {
        pills.push(
          el('span', {
            className: 'badge badge-dirty',
            textContent: `${summary.dirtyCount} dirty`,
          }),
        );
      }
      if (summary.unpushedCount > 0) {
        pills.push(
          el('span', {
            className: 'badge badge-unpushed',
            textContent: `${summary.unpushedCount} unpushed`,
          }),
        );
      }
      if (summary.missingCount > 0) {
        pills.push(
          el('span', {
            className: 'badge badge-missing',
            textContent: `${summary.missingCount} missing`,
          }),
        );
      }
    }
    dom.summaryPills.replaceChildren(...pills);
  }
}

function renderBanners() {
  const banners = [];

  if (state.error) {
    banners.push(
      el('div', { className: 'banner banner-danger', role: 'alert' }, [
        el('div', { className: 'banner-head' }, [
          el('span', { className: 'banner-title', textContent: 'Operation Error' }),
          el('div', { className: 'banner-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-xs',
              disabled: state.loading || state.refreshing || Boolean(state.busyKey),
              textContent: 'Retry Refresh',
              onClick: () => fetchState({ silent: true }),
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-xs',
              textContent: 'Dismiss',
              onClick: () => {
                state.error = null;
                renderBanners();
              },
            }),
          ]),
        ]),
        el('div', { className: 'banner-body', textContent: state.error }),
      ]),
    );
  }

  if (state.branchErrors.length > 0) {
    banners.push(
      el('div', { className: 'banner banner-warning', role: 'status' }, [
        el('div', { className: 'banner-head' }, [
          el('span', {
            className: 'banner-title',
            textContent: `Worktree removed, but ${state.branchErrors.length} local branch(es) could not be deleted safely`,
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            textContent: 'Dismiss',
            onClick: () => {
              state.branchErrors = [];
              renderBanners();
            },
          }),
        ]),
        el(
          'ul',
          { className: 'branch-error-list' },
          state.branchErrors.map((item) =>
            el('li', { className: 'branch-error-item' }, [
              el('div', { className: 'branch-error-meta' }, [
                el('div', {}, [
                  el('strong', { className: 'mono', textContent: item.branch }),
                  el('span', { className: 'hint-text', textContent: ` (${item.code})` }),
                ]),
                el('div', { className: 'hint-text', textContent: item.message }),
              ]),
              el('div', { className: 'banner-actions' }, [
                item.code === 'UNMERGED_BRANCH'
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-danger btn-xs',
                      disabled: Boolean(item.busy),
                      textContent: item.busy ? 'Deleting...' : 'Force Delete Branch (-D)',
                      onClick: () => handleForceDeleteBranch(item),
                    })
                  : null,
                el('button', {
                  type: 'button',
                  className: 'btn btn-ghost btn-xs',
                  disabled: Boolean(item.busy),
                  textContent: 'Dismiss',
                  onClick: () => {
                    state.branchErrors = state.branchErrors.filter((entry) => entry.id !== item.id);
                    renderBanners();
                  },
                }),
              ]),
            ]),
          ),
        ),
      ]),
    );
  }

  dom.bannersRegion.replaceChildren(...banners);
}

function renderToast() {
  if (!state.toast) {
    dom.toastRegion.replaceChildren();
    return;
  }
  const toneClass = state.toast.tone === 'warning' ? 'banner-warning' : '';
  dom.toastRegion.replaceChildren(
    el('div', { className: `toast ${toneClass}` }, [
      el('span', { textContent: state.toast.text }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        textContent: 'Dismiss',
        onClick: () => {
          state.toast = null;
          renderToast();
        },
      }),
    ]),
  );
}

function renderContent({ fallbackFocusKey = null } = {}) {
  cancelScheduledFilterRender();
  const shouldRestoreFocus = !state.modal && dom.contentRegion.contains(document.activeElement);
  const activeFocusKey = shouldRestoreFocus
    ? document.activeElement?.getAttribute?.('data-focus-key') || null
    : null;
  const parentHeaderKey = shouldRestoreFocus
    ? getParentHeaderFocusKey(document.activeElement)
    : null;

  const restoreContentFocus = () => {
    if (!shouldRestoreFocus) return;
    if (activeFocusKey && focusIfAvailable(findByFocusKey(activeFocusKey, dom.contentRegion))) {
      return;
    }
    if (fallbackFocusKey && focusIfAvailable(findByFocusKey(fallbackFocusKey, dom.contentRegion))) {
      return;
    }
    if (parentHeaderKey && focusIfAvailable(findByFocusKey(parentHeaderKey, dom.contentRegion))) {
      return;
    }
    focusIfAvailable(dom.refreshBtn);
  };

  activeInlineConfirmEl = null;
  activeInlineConfirmTriggerEl = null;
  cruftDom = createEmptyCruftDom();

  if (state.loading && !state.data) {
    dom.contentRegion.replaceChildren(
      el(
        'div',
        {
          className: 'skeleton-stack',
          role: 'status',
          'aria-busy': 'true',
          'aria-label': 'Loading projects',
        },
        [
          el('div', { className: 'skeleton-card' }),
          el('div', { className: 'skeleton-card' }),
          el('div', { className: 'skeleton-card' }),
        ],
      ),
    );
    restoreContentFocus();
    return;
  }

  if (!state.data) {
    dom.contentRegion.replaceChildren(
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-state-title', textContent: 'Unable to load projects' }),
        el('p', {
          className: 'hint-text',
          textContent: 'Check the error banner above and click Retry Refresh.',
        }),
      ]),
    );
    restoreContentFocus();
    return;
  }

  const allProjects = state.data.projects || [];
  const needle = state.filterText.trim().toLowerCase();
  const hasActiveFilters = Boolean(needle) || state.hideNoCleanup || state.hideNoConversations;
  const projects = filterAndSortProjects(allProjects, {
    filterText: state.filterText,
    hideNoCleanup: state.hideNoCleanup,
    hideNoConversations: state.hideNoConversations,
    sortBy: state.sortBy,
  });
  const nodes = [];

  if (projects.length === 0) {
    const emptyTitle =
      allProjects.length > 0 && hasActiveFilters
        ? needle
          ? 'No matching projects or environments'
          : 'No projects match active filters'
        : 'No Antigravity user projects found';
    const emptyHint =
      allProjects.length > 0 && hasActiveFilters
        ? needle
          ? `No results matched "${state.filterText}" with the current filter settings.`
          : 'Try turning off one of the active filter toggles.'
        : 'Projects appear here when created in ~/.gemini/config/projects/.';

    nodes.push(
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-state-title', textContent: emptyTitle }),
        el('div', { className: 'hint-text', textContent: emptyHint }),
        allProjects.length > 0 && hasActiveFilters
          ? el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              'data-focus-key': 'empty:reset-filters',
              textContent: 'Reset filters',
              onClick: () => {
                state.userEditedFilter = true;
                state.filterText = '';
                state.hideNoCleanup = false;
                state.hideNoConversations = false;
                renderHeaderControls();
                renderContent();
              },
            })
          : null,
      ]),
    );
  } else {
    nodes.push(
      el(
        'div',
        { className: 'projects-list' },
        projects.map((project) => renderProjectCard(project)),
      ),
    );
  }

  nodes.push(renderCruftSection(state.data.cruft, needle));
  dom.contentRegion.replaceChildren(...nodes);
  restoreContentFocus();
}

function renderPurgeArchivedModal(modal) {
  const project = state.data?.projects?.find((p) => p.id === modal.project?.id) ?? modal.project;
  const archivedConversations = project?.conversations?.archivedConversations || [];
  if (!['days', 'weeks', 'months'].includes(modal.unit)) {
    modal.unit = 'days';
  }
  modal.amount = parsePurgeAmount(modal.amount);

  const busy = state.busyKey === `purge:${project.id}`;

  const previewSummaryEl = el('div', { className: 'purge-preview-count' });
  const previewWarningEl = el('div', { className: 'purge-preview-warning hidden' });
  const submitBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger btn-sm',
    onClick: () => submitPurgeArchived(project, modal.amount, modal.unit),
  });

  const amountInput = el('input', {
    id: 'purge-amount-input',
    type: 'number',
    className: 'purge-amount-input',
    min: '1',
    max: '3650',
    step: '1',
    inputmode: 'numeric',
    'aria-label': 'Age threshold amount',
    disabled: busy,
    onInput: (e) => {
      modal.amount = parsePurgeAmount(e.target.value);
      syncPurgeUi();
    },
  });
  amountInput.value = modal.amount === null ? '' : String(modal.amount);

  const unitSelect = el(
    'select',
    {
      id: 'purge-unit-select',
      className: 'purge-unit-select',
      'aria-label': 'Age threshold unit',
      disabled: busy,
      onChange: (e) => {
        modal.unit = e.target.value;
        syncPurgeUi();
      },
    },
    [
      el('option', { value: 'days', textContent: 'days' }),
      el('option', { value: 'weeks', textContent: 'weeks' }),
      el('option', { value: 'months', textContent: 'months' }),
    ],
  );
  unitSelect.value = modal.unit;

  const presetButtons = PURGE_PRESETS.map((preset) => {
    const btn = el('button', {
      type: 'button',
      className: 'filter-chip',
      disabled: busy,
      textContent: preset.label,
      onClick: () => {
        modal.amount = preset.amount;
        modal.unit = preset.unit;
        amountInput.value = String(preset.amount);
        unitSelect.value = preset.unit;
        syncPurgeUi();
      },
    });
    return { preset, btn };
  });

  function syncPurgeUi() {
    for (const { preset, btn } of presetButtons) {
      const isSelected = modal.amount === preset.amount && modal.unit === preset.unit;
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    const preview = countArchivedOlderThan(archivedConversations, modal.amount, modal.unit);

    if (modal.amount === null) {
      previewSummaryEl.textContent =
        'Enter a whole number between 1 and 3650 to preview matching archived conversations.';
      previewWarningEl.classList.add('hidden');
      previewWarningEl.textContent = '';
    } else {
      const convWord = preview.count === 1 ? 'conversation' : 'conversations';
      const cutoffText = `${modal.amount} ${purgeUnitLabel(modal.amount, modal.unit)}`;
      if (preview.count === 0) {
        previewSummaryEl.textContent = `0 archived conversations older than ${cutoffText} match.`;
      } else {
        previewSummaryEl.textContent = `${preview.count} archived ${convWord} older than ${cutoffText} (~${formatBytes(preview.bytes)} to recover)`;
      }
      if (preview.skippedRunning > 0) {
        const skipWord = preview.skippedRunning === 1 ? 'conversation' : 'conversations';
        previewWarningEl.textContent = `${preview.skippedRunning} running archived ${skipWord} will be skipped.`;
        previewWarningEl.classList.remove('hidden');
      } else {
        previewWarningEl.classList.add('hidden');
        previewWarningEl.textContent = '';
      }
    }

    const submitWord = preview.count === 1 ? 'conversation' : 'conversations';
    submitBtn.textContent = busy ? 'Purging...' : `Purge ${preview.count} ${submitWord}`;
    submitBtn.disabled = busy || modal.amount === null || preview.count === 0;
  }

  syncPurgeUi();

  dom.modalPanel.replaceChildren(
    el('div', { className: 'modal-header' }, [
      el('h2', {
        id: 'modal-title',
        className: 'modal-title',
        textContent: `Purge archived conversations — ${project.name}`,
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        disabled: busy,
        'aria-label': 'Close dialog',
        textContent: 'Esc',
        onClick: closeActiveOverlay,
      }),
    ]),
    el(
      'div',
      {
        className: 'purge-presets',
        role: 'group',
        'aria-label': 'Age presets',
        onKeydown: (e) =>
          handleGroupArrowNavigation(
            e,
            presetButtons.map((entry) => entry.btn),
            { orientation: 'horizontal' },
          ),
      },
      [...presetButtons.map((entry) => entry.btn)],
    ),
    el('div', { className: 'purge-form-row' }, [
      el('label', {
        className: 'purge-form-label',
        for: 'purge-amount-input',
        textContent: 'Older than',
      }),
      amountInput,
      unitSelect,
    ]),
    el('div', { className: 'purge-preview', 'aria-live': 'polite' }, [
      previewSummaryEl,
      previewWarningEl,
      el('div', {
        className: 'hint-text',
        textContent: 'Active conversations are never affected. Deletion is permanent.',
      }),
    ]),
    el('div', { className: 'modal-footer' }, [
      el('button', {
        id: 'modal-cancel-btn',
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        disabled: busy,
        textContent: 'Cancel',
        onClick: closeActiveOverlay,
      }),
      submitBtn,
    ]),
  );
}

function renderModal() {
  const modal = state.modal;
  if (!modal) {
    dom.confirmModal.classList.add('hidden');
    dom.modalPanel.replaceChildren();
    return;
  }

  dom.confirmModal.classList.remove('hidden');

  if (modal.kind === 'purge-archived') {
    renderPurgeArchivedModal(modal);
    return;
  }

  const isEnv = modal.kind === 'env';
  const worktrees = isEnv ? modal.worktrees : [modal.worktree];
  const busy = isEnv
    ? state.busyKey === `del-env:${modal.projectId}:${modal.envId}`
    : state.busyKey === `del-orphan:${modal.worktree.path}`;
  const policy = getBranchDeletePolicy(worktrees);

  const title = isEnv
    ? `Force Delete '${modal.envName}'?`
    : `Force Delete '${modal.worktree.repoDirName}/${modal.worktree.envDirName}'?`;

  const description = isEnv
    ? `Project '${modal.projectName}' contains worktree state that requires force confirmation before permanent removal.`
    : !modal.worktree.parentRepoPath
      ? 'Parent repository is missing on disk. Force delete will permanently remove this directory with rm -rf inside worktrees containment.'
      : 'This unreferenced worktree has uncommitted, unpushed, or non-git changes that will be permanently lost.';

  dom.modalPanel.replaceChildren(
    el('div', { className: 'modal-header' }, [
      el('h2', { id: 'modal-title', className: 'modal-title', textContent: title }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        disabled: busy,
        'aria-label': 'Close dialog',
        textContent: 'Esc',
        onClick: closeActiveOverlay,
      }),
    ]),
    el('div', { className: 'hint-text', textContent: description }),
    el(
      'div',
      { className: 'modal-worktrees' },
      worktrees.map((wt) => {
        const metrics = worktreeMetricsSummary(wt);
        const branchLabel = wt.isDetached ? 'detached HEAD' : wt.branch || wt.state;
        return el('div', { className: 'modal-wt-card' }, [
          el('div', { className: 'worktree-top' }, [
            renderBadge(wt.state),
            el('span', { className: 'mono', textContent: branchLabel }),
            wt.isDetached ? renderBadge('info', 'detached') : null,
            !wt.inContainment && wt.exists
              ? renderBadge('info', 'Unlinks from JSON only; folder on disk is kept')
              : null,
          ]),
          metrics.length > 0
            ? el('div', { className: 'hint-text stat-num', textContent: metrics.join(' · ') })
            : !wt.inContainment && wt.exists
              ? el('div', {
                  className: 'hint-text',
                  textContent:
                    'Out-of-containment folder (unlinks from JSON only; folder on disk is kept).',
                })
              : wt.state === 'error'
                ? null
                : el('div', {
                    className: 'hint-text',
                    textContent:
                      wt.state === 'non-git'
                        ? 'Non-git directory inside containment (will be deleted with rm -rf).'
                        : wt.state === 'missing'
                          ? 'Missing on disk (stale git worktree metadata will be pruned).'
                          : 'No modified, untracked, or unpushed changes.',
                  }),
          wt.error ? el('div', { className: 'hint-text', textContent: wt.error }) : null,
          el('span', {
            className: 'path-text mono',
            title: wt.path || wt.folderUri,
            textContent: wt.path || wt.folderUri,
          }),
        ]);
      }),
    ),
    renderBranchToggle(
      policy,
      modal.deleteBranch,
      (checked) => {
        if (state.modal) state.modal.deleteBranch = checked;
      },
      busy,
    ),
    el('div', { className: 'modal-footer' }, [
      el('button', {
        id: 'modal-cancel-btn',
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        disabled: busy,
        textContent: 'Cancel',
        onClick: closeActiveOverlay,
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-danger btn-sm',
        disabled: busy,
        textContent: busy ? 'Force Deleting...' : 'Force Delete',
        onClick: () => {
          if (isEnv) {
            submitDeleteEnvironment({
              projectId: modal.projectId,
              envId: modal.envId,
              envName: modal.envName,
              expectedMtimeMs: modal.expectedMtimeMs,
              force: true,
              deleteBranch: modal.deleteBranch,
            });
          } else {
            submitDeleteUnreferencedWorktree({
              worktree: modal.worktree,
              force: true,
              deleteBranch: modal.deleteBranch,
            });
          }
        },
      }),
    ]),
  );
}

function render() {
  cancelScheduledFilterRender();
  renderHeaderControls();
  renderBanners();
  renderToast();
  renderContent();
  renderModal();
}

function wireEvents() {
  dom.refreshBtn.addEventListener('click', () => {
    fetchState({ silent: true });
  });

  dom.cruftJumpBtn.addEventListener('click', () => {
    openCruftDrawer();
    const target = cruftDom.sectionEl || document.getElementById('cruft-section');
    if (target) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
  });

  dom.filterInput.addEventListener('input', (e) => {
    state.userEditedFilter = true;
    state.filterText = e.target.value;
    dom.filterClearBtn.classList.toggle('hidden', state.filterText.length === 0);
    scheduleFilterRender();
  });

  dom.filterClearBtn.addEventListener('click', () => {
    cancelScheduledFilterRender();
    state.userEditedFilter = true;
    state.filterText = '';
    renderHeaderControls();
    renderContent();
    dom.filterInput.focus();
  });

  if (dom.toggleHideNoCleanup) {
    dom.toggleHideNoCleanup.addEventListener('click', () => {
      state.hideNoCleanup = !state.hideNoCleanup;
      renderHeaderControls();
      renderContent();
    });
  }

  if (dom.toggleHideNoConversations) {
    dom.toggleHideNoConversations.addEventListener('click', () => {
      state.hideNoConversations = !state.hideNoConversations;
      renderHeaderControls();
      renderContent();
    });
  }

  if (dom.sortSelect) {
    dom.sortSelect.addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      renderHeaderControls();
      renderContent();
    });
  }

  const filterChipsGroup = document.querySelector('.filter-chips');
  if (filterChipsGroup) {
    filterChipsGroup.addEventListener('keydown', (e) => {
      handleGroupArrowNavigation(e, filterChipsGroup.querySelectorAll('.filter-chip'), {
        orientation: 'horizontal',
      });
    });
  }

  dom.contentRegion.addEventListener('keydown', (e) => {
    if (!(e.target instanceof HTMLElement)) return;
    if (!e.target.matches('.project-header, .cruft-header')) return;
    const headers = dom.contentRegion.querySelectorAll('.project-header, .cruft-header');
    handleGroupArrowNavigation(e, headers, { orientation: 'vertical' });
  });

  dom.confirmModal.addEventListener('click', (e) => {
    if (e.target === dom.confirmModal) {
      closeActiveOverlay();
    }
  });

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && (state.modal || state.inlineConfirm)) {
        e.preventDefault();
        closeActiveOverlay();
        return;
      }
      if (e.key === 'Tab' && state.modal) {
        const focusable = getFocusableElements(dom.modalPanel);
        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (!dom.modalPanel.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    },
    true,
  );
}

async function init() {
  wireEvents();
  render();

  // Register MCP App handlers before calling app.connect() so no initial notification is missed.
  app.ontoolinput = (params) => {
    initialHydration.handleToolInput();
    const pf = params?.arguments?.projectFilter;
    if (typeof pf === 'string' && !state.userEditedFilter) {
      state.filterText = pf;
      render();
    }
  };

  app.ontoolresult = (result) => {
    const pf = result?.structuredContent?.projectFilter;
    let filterChanged = false;
    if (typeof pf === 'string' && !state.userEditedFilter && state.filterText !== pf) {
      state.filterText = pf;
      filterChanged = true;
    }
    const hydrated = initialHydration.handleToolResult(result);
    if (!hydrated && filterChanged) {
      render();
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostThemeContext(ctx);
  };

  try {
    await app.connect();
    applyHostThemeContext(app.getHostContext());
    initialHydration.onConnected();
  } catch (err) {
    state.loading = false;
    state.error = err?.message || 'Failed to connect to MCP Apps host';
    render();
  }
}

init();
