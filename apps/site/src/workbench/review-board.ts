type ReviewPivot = 'all' | 'wave' | 'worker' | 'provenance' | 'round';
type DiffLayout = 'split' | 'unified';
type HandoffMode = 'quick-fix' | 'plan-followup';

interface ReviewFileItem {
  path: string;
  delta: string;
  note: string;
}

interface PivotView {
  label: string;
  summary: string;
  files: readonly ReviewFileItem[];
}

const PIVOT_VIEWS: Record<ReviewPivot, PivotView> = {
  all: {
    label: 'All',
    summary: 'Sample branch: 5 files changed (+84 / -19)',
    files: [
      { path: 'src/lib/theme.ts', delta: '+28 / -4', note: 'Swap screenshots on toggle' },
      { path: 'src/lib/catalog.ts', delta: '+22 / -3', note: 'Plugin display order' },
      { path: 'src/styles/tokens.css', delta: '+14 / -6', note: 'Contrast-tuned text tokens' },
      { path: 'assets/header-after.svg', delta: 'image', note: 'Header alignment fix' },
      { path: 'src/workbench/index.ts', delta: '+20 / -6', note: 'Tab keyboard navigation' },
    ],
  },
  wave: {
    label: 'Wave',
    summary: 'Wave 2: 3 files isolated from scaffold commits (+64 / -13)',
    files: [
      { path: 'src/lib/theme.ts', delta: '+28 / -4', note: 'Theme sync updates' },
      { path: 'src/lib/catalog.ts', delta: '+22 / -3', note: 'Catalog sorting helpers' },
      { path: 'src/styles/tokens.css', delta: '+14 / -6', note: 'Color token contrast updates' },
    ],
  },
  worker: {
    label: 'Worker',
    summary: 'Worker workbench-core: 2 files in progress (+48 / -10)',
    files: [
      {
        path: 'src/workbench/index.ts',
        delta: '+20 / -6',
        note: 'Tab switching and mount cleanup',
      },
      { path: 'src/lib/theme.ts', delta: '+28 / -4', note: 'Safe localStorage fallback' },
    ],
  },
  provenance: {
    label: 'Provenance',
    summary: 'Plan Task 3: 4 files linked to design_spec.md',
    files: [
      { path: 'src/lib/catalog.ts', delta: 'spec §1', note: 'Marketplace sort order' },
      { path: 'src/lib/theme.ts', delta: 'spec §2', note: 'Light-first theme toggle' },
      { path: 'src/workbench/index.ts', delta: 'spec §3', note: 'Keyboard tab navigation' },
      { path: 'assets/header-after.svg', delta: 'spec §2', note: 'No overlap at 390px' },
    ],
  },
  round: {
    label: 'Round',
    summary: 'Round 2: 2 files changed since the Stop hook review (+16 / -4)',
    files: [
      {
        path: 'src/styles/tokens.css',
        delta: '+10 / -2',
        note: 'Muted text contrast in dark mode',
      },
      { path: 'assets/header-after.svg', delta: '+6 / -2', note: 'Aligned divider baseline' },
    ],
  },
};

const HANDOFF_PREVIEWS: Record<HandoffMode, { label: string; text: string }> = {
  'quick-fix': {
    label: 'Quick fix',
    text: 'Sample comment at src/styles/tokens.css:14. Runs one Stop hook review round to tighten muted text contrast in dark mode without changing the plan.',
  },
  'plan-followup': {
    label: 'Plan follow-up',
    text: 'Adds this sample comment to the next plan task: verify screenshot dimensions and mobile header wrapping in Task 6 QA.',
  },
};

const INITIAL_REVEAL = 56;

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return INITIAL_REVEAL;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function renderFileList(files: readonly ReviewFileItem[]): string {
  return files
    .map(
      (file) => `
        <li class="rb-file-row">
          <div class="rb-file-main">
            <span class="rb-file-path">${file.path}</span>
            <span class="rb-file-note">${file.note}</span>
          </div>
          <span class="wb-num rb-file-delta">${file.delta}</span>
        </li>
      `,
    )
    .join('');
}

function renderRevealComparisonSvg(variant: 'before' | 'after'): string {
  const isAfter = variant === 'after';
  const badgeColor = isAfter ? '#0d7a72' : '#9a3412';
  const barY = isAfter ? 44 : 52;
  const cardShift = isAfter ? 0 : 12;
  const ruleColor = isAfter ? '#14b8a6' : '#f59e0b';
  const labelText = isAfter ? 'After: aligned header baseline' : 'Before: misaligned header row';

  return `
    <svg class="rb-reveal-svg" viewBox="0 0 640 168" role="img" aria-label="${labelText}">
      <rect width="640" height="168" fill="${isAfter ? '#f4f8f7' : '#faf5f0'}" />
      <rect x="20" y="18" width="600" height="132" rx="8" fill="#ffffff" stroke="${isAfter ? '#cbe0dc' : '#ead4bc'}" stroke-width="1.5" />
      <rect x="38" y="34" width="112" height="16" rx="4" fill="${isAfter ? '#111827' : '#475569'}" />
      <rect x="364" y="${barY - 8}" width="54" height="10" rx="3" fill="#94a3b8" />
      <rect x="430" y="${barY - 8}" width="44" height="10" rx="3" fill="#94a3b8" />
      <rect x="486" y="${barY - 8}" width="64" height="10" rx="3" fill="#94a3b8" />
      <rect x="562" y="${barY - 12}" width="40" height="18" rx="9" fill="${badgeColor}" />
      <line x1="20" y1="68" x2="620" y2="68" stroke="${ruleColor}" stroke-width="1.5" stroke-dasharray="${isAfter ? 'none' : '5 4'}" />
      <rect x="${38 + cardShift}" y="84" width="272" height="48" rx="6" fill="${isAfter ? '#e6f4f1' : '#fef3c7'}" />
      <rect x="${326 - cardShift}" y="84" width="276" height="48" rx="6" fill="#edf0f4" />
      <rect x="${54 + cardShift}" y="100" width="144" height="8" rx="3" fill="${isAfter ? '#0d7a72' : '#b45309'}" />
      <rect x="${54 + cardShift}" y="114" width="196" height="6" rx="3" fill="#64748b" />
      <rect x="${342 - cardShift}" y="100" width="128" height="8" rx="3" fill="#334155" />
      <rect x="${342 - cardShift}" y="114" width="176" height="6" rx="3" fill="#64748b" />
    </svg>
  `;
}

export function renderReviewBoardMarkup(): string {
  const initialPivot = PIVOT_VIEWS.all;
  const pivotButtons = (Object.keys(PIVOT_VIEWS) as ReviewPivot[])
    .map(
      (key) => `
        <button
          type="button"
          class="wb-seg-btn"
          data-rb-pivot="${key}"
          aria-pressed="${String(key === 'all')}"
        >${PIVOT_VIEWS[key].label}</button>
      `,
    )
    .join('');

  return `
    <div class="rb-demo">
      <div class="wb-toolbar rb-toolbar">
        <div class="wb-segmented" role="group" aria-label="Scope pivot">
          ${pivotButtons}
        </div>
        <div class="wb-segmented" role="group" aria-label="Diff layout">
          <button type="button" class="wb-seg-btn" data-rb-layout="split" aria-pressed="true">Split</button>
          <button type="button" class="wb-seg-btn" data-rb-layout="unified" aria-pressed="false">Unified</button>
        </div>
      </div>

      <div class="rb-grid">
        <div class="rb-files">
          <p class="wb-num rb-scope-summary" data-rb-scope-summary>${initialPivot.summary}</p>
          <ul class="rb-file-list" data-rb-file-list>${renderFileList(initialPivot.files)}</ul>
        </div>

        <div class="rb-stage">
          <div class="rb-diff-pane" data-rb-diff-pane data-layout="split">
            <div class="rb-diff-header">
              <span class="rb-diff-path">src/lib/theme.ts</span>
              <span class="wb-num rb-diff-meta" data-rb-layout-label>Split diff</span>
            </div>
            <div class="rb-diff-body" tabindex="0" aria-label="Sample code diff">
              <div class="rb-diff-col rb-diff-before">
                <div class="rb-code-line rb-line-del"><span class="rb-ln">18</span><code>const next = saved || 'system';</code></div>
                <div class="rb-code-line rb-line-ctx"><span class="rb-ln">19</span><code>root.dataset.theme = next;</code></div>
                <div class="rb-code-line rb-line-del"><span class="rb-ln">20</span><code>// keeps stale light src</code></div>
              </div>
              <div class="rb-diff-col rb-diff-after">
                <div class="rb-code-line rb-line-add"><span class="rb-ln">18</span><code>const next = saved ?? 'light';</code></div>
                <div class="rb-code-line rb-line-ctx"><span class="rb-ln">19</span><code>root.dataset.theme = next;</code></div>
                <div class="rb-code-line rb-line-add"><span class="rb-ln">20</span><code>swapScreenshots(doc, next);</code></div>
              </div>
            </div>
          </div>

          <div class="rb-reveal-wrap">
            <div class="rb-reveal-head">
              <span class="rb-reveal-title">Image diff reveal</span>
              <span class="wb-num rb-reveal-readout" data-rb-reveal-value>${INITIAL_REVEAL}%</span>
            </div>
            <div class="rb-reveal" data-rb-reveal style="--reveal: ${INITIAL_REVEAL}%">
              <div class="rb-reveal-layer rb-reveal-before">
                ${renderRevealComparisonSvg('before')}
              </div>
              <div class="rb-reveal-layer rb-reveal-after">
                ${renderRevealComparisonSvg('after')}
              </div>
              <div class="rb-reveal-handle" data-rb-reveal-handle aria-hidden="true"></div>
              <input
                type="range"
                class="rb-reveal-input"
                data-rb-reveal-input
                min="0"
                max="100"
                value="${INITIAL_REVEAL}"
                aria-label="Image diff reveal percentage"
                aria-valuemin="0"
                aria-valuemax="100"
                aria-valuenow="${INITIAL_REVEAL}"
              />
            </div>
            <div class="rb-reveal-caption">
              <span class="rb-reveal-before-label">Before: misaligned header row</span>
              <span class="rb-reveal-after-label">After: aligned header baseline</span>
            </div>
          </div>

          <div class="rb-comment">
            <div class="rb-comment-head">
              <span class="rb-comment-title">Review comment handoff</span>
              <div class="wb-segmented" role="group" aria-label="Handoff mode">
                <button type="button" class="wb-seg-btn" data-rb-handoff="quick-fix" aria-pressed="true">Quick fix</button>
                <button type="button" class="wb-seg-btn" data-rb-handoff="plan-followup" aria-pressed="false">Plan follow-up</button>
              </div>
            </div>
            <p class="rb-comment-preview" data-rb-handoff-preview>${HANDOFF_PREVIEWS['quick-fix'].text}</p>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function mountReviewBoardDemo(panel: HTMLElement): () => void {
  const pivotButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-rb-pivot]'));
  const layoutButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-rb-layout]'));
  const handoffButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-rb-handoff]'));

  const summaryEl = panel.querySelector<HTMLElement>('[data-rb-scope-summary]');
  const fileListEl = panel.querySelector<HTMLElement>('[data-rb-file-list]');
  const diffPaneEl = panel.querySelector<HTMLElement>('[data-rb-diff-pane]');
  const layoutLabelEl = panel.querySelector<HTMLElement>('[data-rb-layout-label]');
  const revealEl = panel.querySelector<HTMLElement>('[data-rb-reveal]');
  const revealHandleEl = panel.querySelector<HTMLElement>('[data-rb-reveal-handle]');
  const revealInputEl = panel.querySelector<HTMLInputElement>('[data-rb-reveal-input]');
  const revealValueEl = panel.querySelector<HTMLElement>('[data-rb-reveal-value]');
  const handoffPreviewEl = panel.querySelector<HTMLElement>('[data-rb-handoff-preview]');

  const cleanups: Array<() => void> = [];

  const setReveal = (rawPercent: number): void => {
    const pct = clampPercent(rawPercent);
    if (revealEl) {
      revealEl.style.setProperty('--reveal', `${pct}%`);
    }
    if (revealInputEl) {
      revealInputEl.value = String(pct);
      revealInputEl.setAttribute('aria-valuenow', String(pct));
    }
    if (revealValueEl) {
      revealValueEl.textContent = `${pct}%`;
    }
  };

  setReveal(INITIAL_REVEAL);

  for (const btn of pivotButtons) {
    const onClick = (): void => {
      const key = btn.dataset.rbPivot as ReviewPivot | undefined;
      if (!key || !(key in PIVOT_VIEWS)) {
        return;
      }
      const view = PIVOT_VIEWS[key];
      for (const other of pivotButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      if (summaryEl) {
        summaryEl.textContent = view.summary;
      }
      if (fileListEl) {
        fileListEl.innerHTML = renderFileList(view.files);
      }
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  for (const btn of layoutButtons) {
    const onClick = (): void => {
      const layout = btn.dataset.rbLayout as DiffLayout | undefined;
      if (layout !== 'split' && layout !== 'unified') {
        return;
      }
      for (const other of layoutButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      if (diffPaneEl) {
        diffPaneEl.dataset.layout = layout;
      }
      if (layoutLabelEl) {
        layoutLabelEl.textContent = layout === 'split' ? 'Split diff' : 'Unified diff';
      }
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  for (const btn of handoffButtons) {
    const onClick = (): void => {
      const mode = btn.dataset.rbHandoff as HandoffMode | undefined;
      if (!mode || !(mode in HANDOFF_PREVIEWS)) {
        return;
      }
      for (const other of handoffButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      if (handoffPreviewEl) {
        handoffPreviewEl.textContent = HANDOFF_PREVIEWS[mode].text;
      }
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  if (revealInputEl) {
    const onInput = (): void => {
      setReveal(Number(revealInputEl.value));
    };
    revealInputEl.addEventListener('input', onInput);
    cleanups.push(() => revealInputEl.removeEventListener('input', onInput));
  }

  if (revealEl && revealHandleEl) {
    let dragging = false;

    const updateFromClientX = (clientX: number): void => {
      const rect = revealEl.getBoundingClientRect();
      if (rect.width <= 0) {
        return;
      }
      const ratio = ((clientX - rect.left) / rect.width) * 100;
      setReveal(ratio);
    };

    const onPointerDown = (event: PointerEvent): void => {
      dragging = true;
      if (typeof revealHandleEl.setPointerCapture === 'function') {
        try {
          revealHandleEl.setPointerCapture(event.pointerId);
        } catch {
          // Ignore environments that do not support pointer capture.
        }
      }
      updateFromClientX(event.clientX);
    };

    const onPointerMove = (event: PointerEvent): void => {
      if (!dragging) {
        return;
      }
      updateFromClientX(event.clientX);
    };

    const stopDragging = (event: PointerEvent): void => {
      if (!dragging) {
        return;
      }
      dragging = false;
      if (typeof revealHandleEl.releasePointerCapture === 'function') {
        try {
          revealHandleEl.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore if capture was already released.
        }
      }
    };

    revealHandleEl.addEventListener('pointerdown', onPointerDown);
    revealHandleEl.addEventListener('pointermove', onPointerMove);
    revealHandleEl.addEventListener('pointerup', stopDragging);
    revealHandleEl.addEventListener('pointercancel', stopDragging);

    cleanups.push(() => {
      revealHandleEl.removeEventListener('pointerdown', onPointerDown);
      revealHandleEl.removeEventListener('pointermove', onPointerMove);
      revealHandleEl.removeEventListener('pointerup', stopDragging);
      revealHandleEl.removeEventListener('pointercancel', stopDragging);
    });
  }

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
