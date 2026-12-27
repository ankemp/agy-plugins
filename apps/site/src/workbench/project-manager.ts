type WorktreeFilter = 'all' | 'cleanup';
type WorktreeState = 'clean' | 'dirty' | 'unpushed' | 'missing';
type PurgeAgePreset = '7d' | '30d' | '90d' | '6m';

interface WorktreeItem {
  id: string;
  branch: string;
  state: WorktreeState;
  detail: string;
  actionLabel?: string;
  consequence?: string;
}

interface PurgePreset {
  label: string;
  count: number;
  sizeMb: string;
  summary: string;
}

const WORKTREES: readonly WorktreeItem[] = [
  {
    id: 'main',
    branch: 'main',
    state: 'clean',
    detail: 'No uncommitted changes',
  },
  {
    id: 'feat/site-copy',
    branch: 'feat/site-copy',
    state: 'dirty',
    detail: '3 modified files',
    actionLabel: 'Delete',
    consequence: 'This sample worktree has 3 modified files that would be lost.',
  },
  {
    id: 'fix/diff-scroll',
    branch: 'fix/diff-scroll',
    state: 'unpushed',
    detail: '2 commits ahead of origin',
    actionLabel: 'Delete',
    consequence: 'This sample worktree is 2 commits ahead of origin and has unpushed commits.',
  },
  {
    id: 'chore/old-spike',
    branch: 'chore/old-spike',
    state: 'missing',
    detail: 'Directory missing on disk',
    actionLabel: 'Prune',
    consequence:
      'This sample worktree directory is missing on disk, so pruning removes its stale git entry.',
  },
];

const PURGE_PRESETS: Record<PurgeAgePreset, PurgePreset> = {
  '7d': {
    label: '7 days',
    count: 41,
    sizeMb: '312.6 MB',
    summary: 'Archived conversations older than 7 days',
  },
  '30d': {
    label: '30 days',
    count: 24,
    sizeMb: '186.4 MB',
    summary: 'Archived conversations older than 30 days',
  },
  '90d': {
    label: '90 days',
    count: 11,
    sizeMb: '94.2 MB',
    summary: 'Archived conversations older than 90 days',
  },
  '6m': {
    label: '6 months',
    count: 4,
    sizeMb: '31.8 MB',
    summary: 'Archived conversations older than 6 months',
  },
};

function getVisibleWorktrees(filter: WorktreeFilter): readonly WorktreeItem[] {
  if (filter === 'cleanup') {
    return WORKTREES.filter((item) => item.state !== 'clean');
  }
  return WORKTREES;
}

function renderWorktreeRows(items: readonly WorktreeItem[]): string {
  return items
    .map(
      (item) => `
        <li class="pm-row" data-pm-worktree="${item.id}" data-state="${item.state}">
          <div class="pm-row-main">
            <span class="pm-branch">${item.branch}</span>
            <span class="pm-detail">${item.detail}</span>
          </div>
          <div class="pm-row-end">
            <span class="pm-state pm-state-${item.state}">${item.state}</span>
            ${
              item.state === 'clean' || !item.actionLabel
                ? '<span class="pm-safe-label">Active</span>'
                : `<button type="button" class="pm-action-btn" data-pm-delete="${item.id}" aria-label="${item.actionLabel} ${item.branch} worktree">${item.actionLabel}</button>`
            }
          </div>
        </li>
      `,
    )
    .join('');
}

export function renderProjectManagerMarkup(): string {
  const initialPurge = PURGE_PRESETS['30d'];
  const presetButtons = (Object.keys(PURGE_PRESETS) as PurgeAgePreset[])
    .map(
      (key) => `
        <button
          type="button"
          class="wb-seg-btn"
          data-pm-age="${key}"
          aria-pressed="${String(key === '30d')}"
        >${PURGE_PRESETS[key].label}</button>
      `,
    )
    .join('');

  return `
    <div class="pm-demo">
      <div class="wb-toolbar pm-toolbar">
        <div class="wb-segmented" role="group" aria-label="Worktree filter">
          <button type="button" class="wb-seg-btn" data-pm-filter="all" aria-pressed="true">All</button>
          <button type="button" class="wb-seg-btn" data-pm-filter="cleanup" aria-pressed="false">Needs cleanup</button>
        </div>
        <span class="wb-num pm-summary" data-pm-summary>4 sample worktrees · 3 need cleanup</span>
      </div>

      <div class="pm-grid">
        <div class="pm-worktrees-wrap">
          <ul class="pm-worktree-list" data-pm-worktree-list>${renderWorktreeRows(WORKTREES)}</ul>
          <div class="pm-guard" data-pm-guard role="region" aria-label="Cleanup confirmation" hidden>
            <p class="pm-guard-title" data-pm-guard-title>Confirm sample cleanup</p>
            <p class="pm-guard-body" data-pm-guard-body>Agent MCP tools stay read-only; cleanup only runs from app-only controls after you confirm.</p>
            <div class="pm-guard-actions">
              <button type="button" class="pm-guard-cancel" data-pm-guard-cancel>Cancel</button>
              <button type="button" class="pm-guard-confirm" data-pm-guard-confirm>Confirm sample cleanup</button>
            </div>
          </div>
          <p class="pm-status-note" data-pm-status-note role="status" aria-live="polite" hidden></p>

          <div class="pm-cruft">
            <button
              type="button"
              class="pm-cruft-toggle"
              data-pm-cruft-toggle
              aria-expanded="false"
              aria-controls="pm-cruft-panel"
            >
              <span>Orphans &amp; disk cruft (3)</span>
              <span class="pm-cruft-chevron" aria-hidden="true">&#9662;</span>
            </button>
            <div class="pm-cruft-panel" id="pm-cruft-panel" data-pm-cruft-panel hidden>
              <ul class="pm-cruft-list">
                <li>1 unreferenced worktree: <code class="mono">wt-abandoned</code></li>
                <li>1 backup file: <code class="mono">projects.json.bak</code></li>
                <li>1 empty directory: <code class="mono">stale-env/</code></li>
              </ul>
              <p class="pm-cruft-note">Loaded on demand via <code class="mono">app_get_cruft_details</code>.</p>
            </div>
          </div>
        </div>

        <div class="pm-purge">
          <p class="pm-purge-title">Archived chat cleanup</p>
          <p class="pm-purge-desc">Sample disk space estimates by age cutoff before you run an app-only purge.</p>
          <div class="wb-segmented pm-age-controls" role="group" aria-label="Archived chat age cutoff">
            ${presetButtons}
          </div>
          <div class="pm-purge-metrics">
            <div class="pm-metric">
              <span class="wb-num pm-metric-value" data-pm-purge-count>${initialPurge.count} chats</span>
              <span class="pm-metric-label" data-pm-purge-label>${initialPurge.summary}</span>
            </div>
            <div class="pm-metric">
              <span class="wb-num pm-metric-value" data-pm-purge-size>${initialPurge.sizeMb}</span>
              <span class="pm-metric-label">Estimated recoverable storage</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function mountProjectManagerDemo(panel: HTMLElement): () => void {
  const filterButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-pm-filter]'));
  const ageButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-pm-age]'));

  const listEl = panel.querySelector<HTMLElement>('[data-pm-worktree-list]');
  const summaryEl = panel.querySelector<HTMLElement>('[data-pm-summary]');
  const guardEl = panel.querySelector<HTMLElement>('[data-pm-guard]');
  const guardTitleEl = panel.querySelector<HTMLElement>('[data-pm-guard-title]');
  const guardBodyEl = panel.querySelector<HTMLElement>('[data-pm-guard-body]');
  const guardCancelBtn = panel.querySelector<HTMLButtonElement>('[data-pm-guard-cancel]');
  const guardConfirmBtn = panel.querySelector<HTMLButtonElement>('[data-pm-guard-confirm]');
  const statusNoteEl = panel.querySelector<HTMLElement>('[data-pm-status-note]');
  const purgeCountEl = panel.querySelector<HTMLElement>('[data-pm-purge-count]');
  const purgeSizeEl = panel.querySelector<HTMLElement>('[data-pm-purge-size]');
  const purgeLabelEl = panel.querySelector<HTMLElement>('[data-pm-purge-label]');
  const cruftToggleBtn = panel.querySelector<HTMLButtonElement>('[data-pm-cruft-toggle]');
  const cruftPanelEl = panel.querySelector<HTMLElement>('[data-pm-cruft-panel]');

  const cleanups: Array<() => void> = [];
  let selectedWorktree: WorktreeItem | undefined;
  let lastTriggerBtn: HTMLButtonElement | null = null;

  const hideGuard = (restoreFocus = false): void => {
    selectedWorktree = undefined;
    if (guardEl) {
      guardEl.hidden = true;
    }
    if (restoreFocus && lastTriggerBtn && lastTriggerBtn.isConnected) {
      lastTriggerBtn.focus();
    }
    lastTriggerBtn = null;
  };

  for (const btn of filterButtons) {
    const onClick = (): void => {
      const filter = btn.dataset.pmFilter as WorktreeFilter | undefined;
      if (filter !== 'all' && filter !== 'cleanup') {
        return;
      }
      for (const other of filterButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      const visible = getVisibleWorktrees(filter);
      if (listEl) {
        listEl.innerHTML = renderWorktreeRows(visible);
      }
      if (summaryEl) {
        const needsCleanup = WORKTREES.filter((item) => item.state !== 'clean').length;
        summaryEl.textContent =
          filter === 'cleanup'
            ? `${visible.length} sample worktrees need cleanup`
            : `${visible.length} sample worktrees · ${needsCleanup} need cleanup`;
      }
      hideGuard();
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  if (listEl) {
    const onListClick = (event: Event): void => {
      const rawTarget = event.target;
      if (!(rawTarget instanceof Element)) {
        return;
      }
      const deleteBtn = rawTarget.closest<HTMLButtonElement>('[data-pm-delete]');
      if (!deleteBtn || !listEl.contains(deleteBtn)) {
        return;
      }
      const targetId = deleteBtn.getAttribute('data-pm-delete');
      const item = WORKTREES.find((wt) => wt.id === targetId);
      if (!item || !item.actionLabel) {
        return;
      }
      selectedWorktree = item;
      lastTriggerBtn = deleteBtn;
      if (guardTitleEl) {
        guardTitleEl.textContent = `${item.actionLabel} ${item.branch}?`;
      }
      if (guardBodyEl) {
        const consequence = item.consequence ? `${item.consequence} ` : '';
        guardBodyEl.textContent = `${consequence}Agent MCP tools stay read-only; cleanup only runs from app-only controls after you confirm.`;
      }
      if (guardConfirmBtn) {
        guardConfirmBtn.textContent = `Confirm sample ${item.actionLabel.toLowerCase()}`;
      }
      if (guardEl) {
        guardEl.hidden = false;
      }
      if (statusNoteEl) {
        statusNoteEl.hidden = true;
      }
      guardCancelBtn?.focus();
    };
    listEl.addEventListener('click', onListClick);
    cleanups.push(() => listEl.removeEventListener('click', onListClick));
  }

  if (guardCancelBtn) {
    const onCancel = (): void => {
      hideGuard(true);
    };
    guardCancelBtn.addEventListener('click', onCancel);
    cleanups.push(() => guardCancelBtn.removeEventListener('click', onCancel));
  }

  if (guardConfirmBtn) {
    const onConfirm = (): void => {
      const label = selectedWorktree?.branch ?? 'worktree';
      hideGuard();
      if (statusNoteEl) {
        statusNoteEl.textContent = `Preview only: this demo does not remove ${label} or change local files.`;
        statusNoteEl.hidden = false;
      }
    };
    guardConfirmBtn.addEventListener('click', onConfirm);
    cleanups.push(() => guardConfirmBtn.removeEventListener('click', onConfirm));
  }

  if (cruftToggleBtn && cruftPanelEl) {
    const onCruftToggle = (): void => {
      const expanded = cruftToggleBtn.getAttribute('aria-expanded') === 'true';
      const next = !expanded;
      cruftToggleBtn.setAttribute('aria-expanded', String(next));
      cruftPanelEl.hidden = !next;
    };
    cruftToggleBtn.addEventListener('click', onCruftToggle);
    cleanups.push(() => cruftToggleBtn.removeEventListener('click', onCruftToggle));
  }

  for (const btn of ageButtons) {
    const onClick = (): void => {
      const key = btn.dataset.pmAge as PurgeAgePreset | undefined;
      if (!key || !(key in PURGE_PRESETS)) {
        return;
      }
      const preset = PURGE_PRESETS[key];
      for (const other of ageButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      if (purgeCountEl) {
        purgeCountEl.textContent = `${preset.count} chats`;
      }
      if (purgeSizeEl) {
        purgeSizeEl.textContent = preset.sizeMb;
      }
      if (purgeLabelEl) {
        purgeLabelEl.textContent = preset.summary;
      }
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
