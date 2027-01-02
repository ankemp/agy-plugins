import { useEffect, useRef, type RefObject } from 'react';

export interface UsePopoverDismissOptions {
  open: boolean;
  rootRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  closeOnFocusOut?: boolean;
}

/**
 * Dismisses a popover on outside `mousedown`, capture-phase `Escape` (restoring
 * focus to `triggerRef` when focus was inside `rootRef` or on `document.body`),
 * and optionally when focus moves to an external `Node` outside `rootRef`.
 */
export function usePopoverDismiss({
  open,
  rootRef,
  triggerRef,
  onClose,
  closeOnFocusOut = false,
}: UsePopoverDismissOptions): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;

    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onCloseRef.current();
      }
    };

    const onFocusOut = closeOnFocusOut
      ? (e: FocusEvent) => {
          const nextTarget = e.relatedTarget;
          if (
            nextTarget instanceof Node &&
            rootRef.current &&
            !rootRef.current.contains(nextTarget)
          ) {
            onCloseRef.current();
          }
        }
      : null;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      const active = document.activeElement;
      const shouldRestoreFocus =
        active === document.body || Boolean(rootRef.current?.contains(active));
      onCloseRef.current();
      if (shouldRestoreFocus) {
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', onMouseDown);
    if (onFocusOut) {
      root?.addEventListener('focusout', onFocusOut);
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      if (onFocusOut) {
        root?.removeEventListener('focusout', onFocusOut);
      }
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [closeOnFocusOut, open, rootRef, triggerRef]);
}
