import { useCallback, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { useDialogFocusTrap } from '../lib/useDialogFocusTrap';
import controls from './controls.module.css';
import styles from './ModalDialog.module.css';

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  ariaLabel: string;
  closeAriaLabel?: string;
  dismissDisabled?: boolean;
  dismissDisabledRef?: RefObject<boolean>;
  subheader?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}

export function ModalDialog({
  open,
  onClose,
  title,
  ariaLabel,
  closeAriaLabel = 'Close modal',
  dismissDisabled = false,
  dismissDisabledRef,
  subheader,
  footer,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusTrap({
    open,
    containerRef: dialogRef,
    onClose,
    disabledRef: dismissDisabledRef,
  });

  const handleBackdropClick = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (e.target === e.currentTarget && !dismissDisabledRef?.current) {
        onClose();
      }
    },
    [dismissDisabledRef, onClose],
  );

  if (!open) return null;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click dismisses modal; Escape key handled at window level
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key dismisses modal at window level
    <div className={styles.backdrop} onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
      >
        <div className={styles.header}>
          <h2 className={styles.title}>{title}</h2>
          <button
            type="button"
            className={controls.closeBtn}
            onClick={onClose}
            disabled={dismissDisabled}
            aria-label={closeAriaLabel}
          >
            ×
          </button>
        </div>

        {subheader ?? null}

        <div className={styles.body}>{children}</div>

        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </div>
    </div>
  );
}
