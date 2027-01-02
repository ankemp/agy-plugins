import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isTabbable(el: HTMLElement): boolean {
  if (el.hidden || el.closest('[hidden]')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (el.tabIndex < 0) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isTabbable);
}

export interface UseDialogFocusTrapOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  disabledRef?: RefObject<boolean>;
}

/**
 * Manages modal/drawer dialog focus:
 * - Saves `document.activeElement` when opened
 * - Moves initial focus to the first focusable descendant (or dialog container)
 * - Traps `Tab` / `Shift+Tab` inside the dialog container
 * - Dismisses on `Escape` unless `disabledRef.current` is true
 * - Restores focus to the saved element on close or unmount
 */
export function useDialogFocusTrap({
  open,
  containerRef,
  onClose,
  disabledRef,
}: UseDialogFocusTrapOptions): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;

    const previousActive =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (!container.contains(document.activeElement)) {
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        container.focus();
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!disabledRef?.current) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (e.key !== 'Tab') return;

      const currentContainer = containerRef.current;
      if (!currentContainer) return;

      const focusables = getFocusableElements(currentContainer);
      if (focusables.length === 0) {
        e.preventDefault();
        currentContainer.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (e.shiftKey) {
        if (active === first || active === currentContainer || !currentContainer.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !currentContainer.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousActive && previousActive.isConnected) {
        previousActive.focus();
      }
    };
  }, [containerRef, disabledRef, open]);
}
