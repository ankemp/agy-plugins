import { copyText } from '../lib/clipboard';

type TodoMode = 'preview' | 'source';
type TodoLayout = 'list' | 'kanban';
type TodoLane = 'todo' | 'in-progress' | 'done';
type ShelfScope = 'project' | 'global';

interface TodoTask {
  id: number;
  text: string;
  done: boolean;
  lane: TodoLane;
}

const TODO_LANES: readonly { id: TodoLane; label: string }[] = [
  { id: 'todo', label: 'Todo' },
  { id: 'in-progress', label: 'In progress' },
  { id: 'done', label: 'Done' },
];

interface ShelfFile {
  label: string;
  attachPath: string;
  size: string;
}

const QUICK_LINKS = [
  { label: 'How they are built', href: '#architecture' },
  { label: 'Install and verify', href: '#install' },
] as const;

const INITIAL_TASKS: readonly TodoTask[] = [
  {
    id: 0,
    text: 'Verify light and dark screenshot swap under /agy-plugins/',
    done: false,
    lane: 'in-progress',
  },
  {
    id: 1,
    text: 'Confirm the SHA-256 copy button announces status',
    done: false,
    lane: 'todo',
  },
  {
    id: 2,
    text: 'Store scratchpad notes outside target git repos',
    done: true,
    lane: 'done',
  },
];

const SHELF_FILES: Record<ShelfScope, readonly ShelfFile[]> = {
  project: [
    { label: 'release-checklist.md', attachPath: '@docs/release-checklist.md', size: '4.2 KB' },
    { label: 'viewport-notes.txt', attachPath: '@notes/viewport-notes.txt', size: '1.8 KB' },
  ],
  global: [
    { label: 'review-prompts.md', attachPath: '@~/.agy-todo/review-prompts.md', size: '3.1 KB' },
    {
      label: 'commit-conventions.md',
      attachPath: '@~/.agy-todo/commit-conventions.md',
      size: '2.4 KB',
    },
  ],
};

function formatCounter(tasks: readonly TodoTask[]): string {
  const done = tasks.filter((task) => task.done).length;
  const open = tasks.length - done;
  return `${open} open · ${done} done`;
}

function buildMarkdownSource(tasks: readonly TodoTask[], layout: TodoLayout): string {
  const lines = [
    '# Sample project scratchpad',
    '',
    '## Quick links',
    ...QUICK_LINKS.map((link) => `- [${link.label}](${link.href})`),
    '',
    '## Tasks',
  ];
  if (layout === 'kanban') {
    for (const lane of TODO_LANES) {
      lines.push('', `### ${lane.label}`);
      const laneTasks = tasks.filter((task) => task.lane === lane.id);
      if (laneTasks.length === 0) {
        lines.push('_Empty_');
      } else {
        for (const task of laneTasks) {
          lines.push(`- [${task.done ? 'x' : ' '}] ${task.text}`);
        }
      }
    }
  } else {
    for (const task of tasks) {
      lines.push(`- [${task.done ? 'x' : ' '}] ${task.text}`);
    }
  }
  return lines.join('\n');
}

function getNextLane(lane: TodoLane): TodoLane {
  if (lane === 'todo') {
    return 'in-progress';
  }
  if (lane === 'in-progress') {
    return 'done';
  }
  return 'todo';
}

function renderKanbanLanes(tasks: readonly TodoTask[]): string {
  return TODO_LANES.map((lane) => {
    const laneTasks = tasks.filter((task) => task.lane === lane.id);
    const cardsHtml =
      laneTasks.length === 0
        ? '<p class="td-lane-empty">No cards</p>'
        : laneTasks
            .map((task) => {
              const actionLabel = task.lane === 'done' ? 'Reopen' : 'Advance';
              return `
                <article class="td-card" data-td-card="${task.id}" data-lane="${task.lane}">
                  <p class="td-card-text">${task.text}</p>
                  <button
                    type="button"
                    class="td-card-move"
                    data-td-advance="${task.id}"
                    aria-label="${actionLabel} card: ${task.text}"
                  >${actionLabel}</button>
                </article>
              `;
            })
            .join('');
    return `
      <div class="td-lane" data-td-lane="${lane.id}">
        <div class="td-lane-head">
          <span class="td-lane-title">${lane.label}</span>
          <span class="wb-num td-lane-count">${laneTasks.length}</span>
        </div>
        <div class="td-lane-cards">${cardsHtml}</div>
      </div>
    `;
  }).join('');
}

function renderShelfRows(files: readonly ShelfFile[]): string {
  return files
    .map(
      (file) => `
        <li class="td-file-row">
          <div class="td-file-meta">
            <span class="td-file-name">${file.label}</span>
            <span class="wb-num td-file-size">${file.size}</span>
          </div>
          <button
            type="button"
            class="td-attach-btn"
            data-td-attach="${file.attachPath}"
            aria-label="Copy ${file.attachPath}"
          >Attach</button>
        </li>
      `,
    )
    .join('');
}

export function renderTodoMarkup(): string {
  const tasksHtml = INITIAL_TASKS.map(
    (task) => `
      <li class="td-task-row" data-done="${String(task.done)}">
        <label class="td-task-label">
          <input
            type="checkbox"
            class="td-task-checkbox"
            data-td-task="${task.id}"
            ${task.done ? 'checked' : ''}
          />
          <span class="td-task-text">${task.text}</span>
        </label>
      </li>
    `,
  ).join('');

  const linksHtml = QUICK_LINKS.map(
    (link) => `<a class="td-link-item" href="${link.href}">${link.label}</a>`,
  ).join('');

  return `
    <div class="td-demo">
      <div class="wb-toolbar td-toolbar">
        <div class="td-toolbar-groups">
          <div class="wb-segmented" role="group" aria-label="Editor mode">
            <button type="button" class="wb-seg-btn" data-td-mode="preview" aria-pressed="true">Live preview</button>
            <button type="button" class="wb-seg-btn" data-td-mode="source" aria-pressed="false">Source</button>
          </div>
          <div class="wb-segmented" role="group" aria-label="Task view" data-td-layout-group>
            <button type="button" class="wb-seg-btn" data-td-layout="list" aria-pressed="true">List</button>
            <button type="button" class="wb-seg-btn" data-td-layout="kanban" aria-pressed="false">Kanban</button>
          </div>
        </div>
        <span class="wb-num td-counter" data-td-counter>${formatCounter(INITIAL_TASKS)}</span>
      </div>

      <div class="td-grid">
        <div class="td-editor">
          <div class="td-preview-pane" data-td-view="preview">
            <p class="td-doc-title">Sample project scratchpad</p>
            <div class="td-links-strip" aria-label="Quick links">
              ${linksHtml}
            </div>
            <ul class="td-task-list" data-td-list>
              ${tasksHtml}
            </ul>
            <div class="td-kanban" data-td-kanban hidden>
              ${renderKanbanLanes(INITIAL_TASKS)}
            </div>
          </div>
          <pre class="td-source-pane" data-td-view="source" data-td-source tabindex="0" hidden>${buildMarkdownSource(INITIAL_TASKS, 'list')}</pre>
        </div>

        <div class="td-shelf">
          <div class="td-shelf-head">
            <span class="td-shelf-title">Files shelf</span>
            <div class="wb-segmented" role="group" aria-label="Files shelf scope">
              <button type="button" class="wb-seg-btn" data-td-scope="project" aria-pressed="true">Project</button>
              <button type="button" class="wb-seg-btn" data-td-scope="global" aria-pressed="false">Global</button>
            </div>
          </div>
          <ul class="td-file-list" data-td-file-list>${renderShelfRows(SHELF_FILES.project)}</ul>
          <p class="td-attach-feedback" data-td-attach-feedback role="status" aria-live="polite">Select Attach to copy a sample @path reference.</p>
        </div>
      </div>
    </div>
  `;
}

export function mountTodoDemo(panel: HTMLElement): () => void {
  const tasks: TodoTask[] = INITIAL_TASKS.map((task) => ({ ...task }));
  let currentLayout: TodoLayout = 'list';

  const modeButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-td-mode]'));
  const layoutButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-td-layout]'));
  const scopeButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-td-scope]'));
  const taskInputs = Array.from(panel.querySelectorAll<HTMLInputElement>('[data-td-task]'));

  const previewView = panel.querySelector<HTMLElement>('[data-td-view="preview"]');
  const sourceView = panel.querySelector<HTMLElement>('[data-td-view="source"]');
  const listView = panel.querySelector<HTMLElement>('[data-td-list]');
  const kanbanView = panel.querySelector<HTMLElement>('[data-td-kanban]');
  const layoutGroup = panel.querySelector<HTMLElement>('[data-td-layout-group]');
  const sourceEl = panel.querySelector<HTMLElement>('[data-td-source]');
  const counterEl = panel.querySelector<HTMLElement>('[data-td-counter]');
  const fileListEl = panel.querySelector<HTMLElement>('[data-td-file-list]');
  const feedbackEl = panel.querySelector<HTMLElement>('[data-td-attach-feedback]');

  const cleanups: Array<() => void> = [];

  const syncTaskUi = (): void => {
    if (counterEl) {
      counterEl.textContent = formatCounter(tasks);
    }
    if (sourceEl) {
      sourceEl.textContent = buildMarkdownSource(tasks, currentLayout);
    }
    for (const input of taskInputs) {
      const id = Number(input.dataset.tdTask);
      const task = tasks.find((item) => item.id === id);
      if (!task) {
        continue;
      }
      input.checked = task.done;
      const row = input.closest<HTMLElement>('.td-task-row');
      if (row) {
        row.dataset.done = String(task.done);
      }
    }
    if (kanbanView) {
      kanbanView.innerHTML = renderKanbanLanes(tasks);
    }
  };

  for (const btn of modeButtons) {
    const onClick = (): void => {
      const mode = btn.dataset.tdMode as TodoMode | undefined;
      if (mode !== 'preview' && mode !== 'source') {
        return;
      }
      for (const other of modeButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      if (previewView) {
        previewView.hidden = mode !== 'preview';
      }
      if (sourceView) {
        sourceView.hidden = mode !== 'source';
      }
      if (layoutGroup) {
        layoutGroup.hidden = mode !== 'preview';
      }
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  for (const btn of layoutButtons) {
    const onClick = (): void => {
      const layout = btn.dataset.tdLayout as TodoLayout | undefined;
      if (layout !== 'list' && layout !== 'kanban') {
        return;
      }
      currentLayout = layout;
      for (const other of layoutButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      if (listView) {
        listView.hidden = layout !== 'list';
      }
      if (kanbanView) {
        kanbanView.hidden = layout !== 'kanban';
      }
      if (sourceEl) {
        sourceEl.textContent = buildMarkdownSource(tasks, currentLayout);
      }
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  for (const input of taskInputs) {
    const onChange = (): void => {
      const id = Number(input.dataset.tdTask);
      const task = tasks.find((item) => item.id === id);
      if (!task) {
        return;
      }
      task.done = input.checked;
      task.lane = input.checked ? 'done' : task.lane === 'done' ? 'todo' : task.lane;
      syncTaskUi();
    };
    input.addEventListener('change', onChange);
    cleanups.push(() => input.removeEventListener('change', onChange));
  }

  if (kanbanView) {
    const onKanbanClick = (event: Event): void => {
      const rawTarget = event.target;
      if (!(rawTarget instanceof Element)) {
        return;
      }
      const moveBtn = rawTarget.closest<HTMLButtonElement>('[data-td-advance]');
      if (!moveBtn || !kanbanView.contains(moveBtn)) {
        return;
      }
      const id = Number(moveBtn.getAttribute('data-td-advance'));
      const task = tasks.find((item) => item.id === id);
      if (!task) {
        return;
      }
      task.lane = getNextLane(task.lane);
      task.done = task.lane === 'done';
      syncTaskUi();
      const movedBtn = kanbanView.querySelector<HTMLButtonElement>(`[data-td-advance="${id}"]`);
      movedBtn?.focus();
    };
    kanbanView.addEventListener('click', onKanbanClick);
    cleanups.push(() => kanbanView.removeEventListener('click', onKanbanClick));
  }

  for (const btn of scopeButtons) {
    const onClick = (): void => {
      const scope = btn.dataset.tdScope as ShelfScope | undefined;
      if (scope !== 'project' && scope !== 'global') {
        return;
      }
      for (const other of scopeButtons) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      if (fileListEl) {
        fileListEl.innerHTML = renderShelfRows(SHELF_FILES[scope]);
      }
    };
    btn.addEventListener('click', onClick);
    cleanups.push(() => btn.removeEventListener('click', onClick));
  }

  if (fileListEl) {
    let attachToken = 0;
    let active = true;
    const onFileClick = (event: Event): void => {
      const rawTarget = event.target;
      if (!(rawTarget instanceof Element)) {
        return;
      }
      const attachBtn = rawTarget.closest<HTMLButtonElement>('[data-td-attach]');
      if (!attachBtn || !fileListEl.contains(attachBtn)) {
        return;
      }
      const attachPath = attachBtn.getAttribute('data-td-attach') ?? '';
      if (!attachPath) {
        return;
      }
      const currentToken = ++attachToken;
      if (feedbackEl) {
        feedbackEl.textContent = `Selected ${attachPath} for chat.`;
      }
      void copyText(attachPath).then((ok) => {
        if (!active || currentToken !== attachToken || !feedbackEl) {
          return;
        }
        feedbackEl.textContent = ok
          ? `Copied ${attachPath}.`
          : `Could not copy ${attachPath}. Copy it manually.`;
      });
    };
    fileListEl.addEventListener('click', onFileClick);
    cleanups.push(() => {
      active = false;
      fileListEl.removeEventListener('click', onFileClick);
    });
  }

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
