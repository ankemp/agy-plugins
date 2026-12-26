export async function copyText(text: string, nav?: Partial<Navigator>): Promise<boolean> {
  const targetNav = nav ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  const clipboard = targetNav?.clipboard;
  const writeText = clipboard?.writeText;
  if (!clipboard || typeof writeText !== 'function') {
    return false;
  }

  try {
    await writeText.call(clipboard, text);
    return true;
  } catch {
    return false;
  }
}

export interface BindCopyOptions {
  copy?: (text: string) => Promise<boolean>;
  resetMs?: number;
}

export function bindCopyButtons(root: ParentNode, options?: BindCopyOptions): () => void {
  const copyFn = options?.copy ?? copyText;
  const resetMs = options?.resetMs ?? 1800;

  if (!('addEventListener' in root) || !('removeEventListener' in root)) {
    return () => {};
  }

  const eventTarget = root as EventTarget;
  const originalLabels = new Map<HTMLElement, string>();
  const buttonTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  const getLabelTarget = (button: HTMLElement): HTMLElement =>
    button.querySelector<HTMLElement>('[data-copy-label]') ?? button;

  const handleClick = (event: Event): void => {
    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) {
      return;
    }

    const button = rawTarget.closest<HTMLElement>('[data-copy-text]');
    if (!button) {
      return;
    }

    if (root instanceof Node && !root.contains(button)) {
      return;
    }

    const text = button.getAttribute('data-copy-text');
    if (text === null) {
      return;
    }

    const labelEl = getLabelTarget(button);
    if (!originalLabels.has(button)) {
      originalLabels.set(button, labelEl.textContent ?? '');
    }

    void copyFn(text).then((ok) => {
      const message = ok ? 'Copied' : 'Copy failed';
      labelEl.textContent = message;
      button.dataset.copyState = ok ? 'copied' : 'failed';

      const statusEl = root.querySelector<HTMLElement>('[data-copy-status]');
      if (statusEl) {
        statusEl.textContent = message;
      }

      const prevButtonTimer = buttonTimers.get(button);
      if (prevButtonTimer !== undefined) {
        clearTimeout(prevButtonTimer);
      }

      const nextButtonTimer = setTimeout(() => {
        const original = originalLabels.get(button);
        if (original !== undefined) {
          labelEl.textContent = original;
        }
        delete button.dataset.copyState;
        buttonTimers.delete(button);
      }, resetMs);
      buttonTimers.set(button, nextButtonTimer);

      if (statusEl) {
        if (statusTimer !== undefined) {
          clearTimeout(statusTimer);
        }
        statusTimer = setTimeout(() => {
          statusEl.textContent = '';
          statusTimer = undefined;
        }, resetMs);
      }
    });
  };

  eventTarget.addEventListener('click', handleClick);

  return () => {
    eventTarget.removeEventListener('click', handleClick);
    for (const timer of buttonTimers.values()) {
      clearTimeout(timer);
    }
    buttonTimers.clear();
    if (statusTimer !== undefined) {
      clearTimeout(statusTimer);
      statusTimer = undefined;
    }
  };
}
