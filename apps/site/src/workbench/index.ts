import { mountProjectManagerDemo, renderProjectManagerMarkup } from './project-manager';
import { mountReviewBoardDemo, renderReviewBoardMarkup } from './review-board';
import { mountTodoDemo, renderTodoMarkup } from './todo';

type WorkbenchTabId = 'review-board' | 'todo' | 'project-manager';

const TAB_ORDER: readonly WorkbenchTabId[] = [
  'review-board',
  'todo',
  'project-manager',
];

const TAB_LABELS: Record<WorkbenchTabId, string> = {
  'review-board': 'Review Board',
  todo: 'Todo',
  'project-manager': 'Project Manager',
};

export function renderWorkbenchMarkup(): string {
  const tabsHtml = TAB_ORDER.map((id, index) => {
    const active = index === 0;
    return `
      <button
        type="button"
        role="tab"
        class="wb-tab"
        id="wb-tab-${id}"
        aria-controls="wb-panel-${id}"
        aria-selected="${String(active)}"
        tabindex="${active ? '0' : '-1'}"
        data-wb-tab="${id}"
      >${TAB_LABELS[id]}</button>
    `;
  }).join('');

  return `
    <div class="wb" data-wb>
      <div class="wb-tablist" role="tablist" aria-label="Interactive plugin previews">
        ${tabsHtml}
      </div>
      <div class="wb-panels">
        <section
          class="wb-panel"
          role="tabpanel"
          id="wb-panel-review-board"
          aria-labelledby="wb-tab-review-board"
          data-wb-panel="review-board"
        >
          ${renderReviewBoardMarkup()}
        </section>
        <section
          class="wb-panel"
          role="tabpanel"
          id="wb-panel-todo"
          aria-labelledby="wb-tab-todo"
          data-wb-panel="todo"
          hidden
        >
          ${renderTodoMarkup()}
        </section>
        <section
          class="wb-panel"
          role="tabpanel"
          id="wb-panel-project-manager"
          aria-labelledby="wb-tab-project-manager"
          data-wb-panel="project-manager"
          hidden
        >
          ${renderProjectManagerMarkup()}
        </section>
      </div>
    </div>
  `;
}

export function initWorkbench(container: HTMLElement): () => void {
  const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-wb-tab]'));
  const panels = Array.from(container.querySelectorAll<HTMLElement>('[data-wb-panel]'));
  const cleanups: Array<() => void> = [];

  const selectTab = (targetId: string, moveFocus: boolean): void => {
    for (const tab of tabs) {
      const selected = tab.dataset.wbTab === targetId;
      tab.setAttribute('aria-selected', String(selected));
      tab.setAttribute('tabindex', selected ? '0' : '-1');
      if (selected && moveFocus) {
        tab.focus();
      }
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.wbPanel !== targetId;
    }
  };

  tabs.forEach((tab, index) => {
    const onClick = (): void => {
      const id = tab.dataset.wbTab;
      if (id) {
        selectTab(id, false);
      }
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      let nextIndex = -1;
      switch (event.key) {
        case 'ArrowRight':
          nextIndex = (index + 1) % tabs.length;
          break;
        case 'ArrowLeft':
          nextIndex = (index - 1 + tabs.length) % tabs.length;
          break;
        case 'Home':
          nextIndex = 0;
          break;
        case 'End':
          nextIndex = tabs.length - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      const nextId = tabs[nextIndex]?.dataset.wbTab;
      if (nextId) {
        selectTab(nextId, true);
      }
    };

    tab.addEventListener('click', onClick);
    tab.addEventListener('keydown', onKeyDown);
    cleanups.push(() => {
      tab.removeEventListener('click', onClick);
      tab.removeEventListener('keydown', onKeyDown);
    });
  });

  const reviewPanel = container.querySelector<HTMLElement>('[data-wb-panel="review-board"]');
  if (reviewPanel) {
    cleanups.push(mountReviewBoardDemo(reviewPanel));
  }

  const todoPanel = container.querySelector<HTMLElement>('[data-wb-panel="todo"]');
  if (todoPanel) {
    cleanups.push(mountTodoDemo(todoPanel));
  }

  const pmPanel = container.querySelector<HTMLElement>('[data-wb-panel="project-manager"]');
  if (pmPanel) {
    cleanups.push(mountProjectManagerDemo(pmPanel));
  }

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
