import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDialogFocusTrap } from './useDialogFocusTrap';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface HarnessProps {
  open: boolean;
  onClose: () => void;
  disabled?: boolean;
  withControls?: boolean;
}

function DialogHarness({ open, onClose, disabled = false, withControls = true }: HarnessProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  useDialogFocusTrap({
    open,
    containerRef: ref,
    onClose,
    disabledRef,
  });

  if (!open) return null;

  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Test dialog">
      {withControls ? (
        <>
          <button type="button" data-testid="first">
            First
          </button>
          <button type="button" data-testid="middle" disabled>
            Disabled
          </button>
          <button type="button" data-testid="last">
            Last
          </button>
        </>
      ) : (
        <p>No focusable controls</p>
      )}
    </div>
  );
}

describe('useDialogFocusTrap', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('moves focus into the dialog, traps Tab and Shift+Tab, handles Escape, and restores focus on close', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onClose = vi.fn();
    await act(async () => {
      root.render(<DialogHarness open onClose={onClose} />);
    });

    const first = container.querySelector<HTMLButtonElement>('[data-testid="first"]')!;
    const last = container.querySelector<HTMLButtonElement>('[data-testid="last"]')!;
    expect(document.activeElement).toBe(first);

    // Shift+Tab from first wraps to last.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(last);

    // Tab from last wraps to first.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true }));
    });
    expect(document.activeElement).toBe(first);

    // Escape calls onClose.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing restores focus to trigger.
    await act(async () => {
      root.render(<DialogHarness open={false} onClose={onClose} />);
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('respects disabledRef on Escape, focuses dialog container when empty, and restores focus on unmount', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    await act(async () => {
      root.render(<DialogHarness open onClose={onClose} disabled withControls={false} />);
    });

    const dialog = container.querySelector<HTMLDivElement>('[role="dialog"]')!;
    expect(document.activeElement).toBe(dialog);

    // Escape is blocked while disabledRef.current is true.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Unmounting while open restores focus to trigger.
    await act(async () => {
      root.render(null);
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
