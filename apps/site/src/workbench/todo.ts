import { copyText } from '../lib/clipboard';

type TodoMode = 'preview' | 'source';
type ShelfScope = 'project' | 'global';

interface TodoTask {
  id: number;
  text: string;
  done: boolean;
}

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
  { id: 0, text: 'Verify light and dark screenshot swap under /agy-plugins/', done: false },
  { id: 1, text: 'Confirm the SHA-256 copy button announces status', done: false },
  { id: 2, text: 'Store scratchpad notes outside target git repos', done: true },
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

function buildMarkdownSource(tasks: readonly TodoTask[]): string {
  const lines = [
    '# Sample project scratchpad',
    '',
    '## Quick links',
    ...QUICK_LINKS.map((link) => `- [${link.label}](${link.href})`),
    '',
    '## Tasks',
    ...tasks.map((task) => `- [${task.done ? 'x' : ' '}] ${task.text}`),
  ];
  return lines.join('\n');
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
        <div class="wb-segmented" role="group" aria-label="Editor mode">
          <button type="button" class="wb-seg-btn" data-td-mode="preview" aria-pressed="true">Live Preview</button>
          <button type="button" class="wb-seg-btn" data-td-mode="source" aria-pressed="false">Source</button>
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
            <ul class="td-task-list">
              ${tasksHtml}
            </ul>
          </div>
          <pre class="td-source-pane" data-td-view="source" data-td-source tabindex="0" hidden>${buildMarkdownSource(INITIAL_TASKS)}</pre>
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

  const modeButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-td-mode]'));
  const scopeButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-td-scope]'));
  const taskInputs = Array.from(panel.querySelectorAll<HTMLInputElement>('[data-td-task]'));

  const previewView = panel.querySelector<HTMLElement>('[data-td-view="preview"]');
  const sourceView = panel.querySelector<HTMLElement>('[data-td-view="source"]');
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
      sourceEl.textContent = buildMarkdownSource(tasks);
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
      syncTaskUi();
    };
    input.addEventListener('change', onChange);
    cleanups.push(() => input.removeEventListener('change', onChange));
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
