import { useCallback, useEffect, type MouseEvent, type RefObject } from 'react';

export interface UseOverlayDismissOptions {
  open: boolean;
  onClose: () => void;
  disabledRef?: RefObject<boolean>;
}

export function useOverlayDismiss({
  open,
  onClose,
  disabledRef,
}: UseOverlayDismissOptions): (e: MouseEvent<HTMLElement>) => void {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !disabledRef?.current) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [disabledRef, onClose, open]);

  return useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (e.target === e.currentTarget && !disabledRef?.current) {
        onClose();
      }
    },
    [disabledRef, onClose],
  );
}
