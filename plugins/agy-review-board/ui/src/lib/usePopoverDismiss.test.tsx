import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePopoverDismiss } from './usePopoverDismiss';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function getButton(container: HTMLElement, testId: string): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`Expected button [data-testid="${testId}"]`);
  return el;
}

interface HarnessProps {
  open: boolean;
  onClose: () => void;
  closeOnFocusOut?: boolean;
}

function PopoverHarness({ open, onClose, closeOnFocusOut }: HarnessProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  usePopoverDismiss({
    open,
    rootRef,
    triggerRef,
    onClose,
    closeOnFocusOut,
  });

  return (
    <div ref={rootRef} data-testid="root">
      <button ref={triggerRef} type="button" data-testid="trigger">
        Trigger
      </button>
      {open ? (
        <div role="dialog" data-testid="popover">
          <button type="button" data-testid="inner-first">
            First
          </button>
          <button type="button" data-testid="inner-second">
            Second
          </button>
        </div>
      ) : null}
    </div>
  );
}

describe('usePopoverDismiss', () => {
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

  it('closes on outside mousedown, ignores inside mousedown, and stays inactive when closed', async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(<PopoverHarness open={false} onClose={onClose} />);
    });

    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      root.render(<PopoverHarness open onClose={onClose} />);
    });

    const trigger = getButton(container, 'trigger');
    const innerFirst = getButton(container, 'inner-first');

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      innerFirst.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('handles capture-phase Escape, stops propagation, and restores focus only when focus is inside root or on document.body', async () => {
    const outsideButton = document.createElement('button');
    outsideButton.type = 'button';
    outsideButton.textContent = 'Outside';
    document.body.appendChild(outsideButton);

    try {
      const onClose = vi.fn();
      await act(async () => {
        root.render(<PopoverHarness open onClose={onClose} />);
      });

      const trigger = getButton(container, 'trigger');
      const innerFirst = getButton(container, 'inner-first');

      // Escape with focus inside rootRef restores focus to trigger and stops propagation.
      innerFirst.focus();
      expect(document.activeElement).toBe(innerFirst);

      const bubbleSpy = vi.fn();
      document.addEventListener('keydown', bubbleSpy);
      const insideEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        innerFirst.dispatchEvent(insideEvent);
      });
      expect(insideEvent.defaultPrevented).toBe(true);
      expect(bubbleSpy).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);

      // Escape with focus on document.body restores focus to trigger.
      trigger.blur();
      expect(document.activeElement).toBe(document.body);
      await act(async () => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(trigger);

      // Escape with focus on an external element closes without stealing focus.
      outsideButton.focus();
      expect(document.activeElement).toBe(outsideButton);
      await act(async () => {
        outsideButton.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      expect(onClose).toHaveBeenCalledTimes(3);
      expect(document.activeElement).toBe(outsideButton);

      document.removeEventListener('keydown', bubbleSpy);
    } finally {
      outsideButton.remove();
    }
  });

  it('only dismisses on focusout when closeOnFocusOut is true and relatedTarget is an external Node', async () => {
    const outsideButton = document.createElement('button');
    outsideButton.type = 'button';
    outsideButton.textContent = 'Outside';
    document.body.appendChild(outsideButton);

    try {
      const onCloseDefault = vi.fn();
      await act(async () => {
        root.render(<PopoverHarness open onClose={onCloseDefault} />);
      });

      const innerFirst = getButton(container, 'inner-first');
      innerFirst.focus();
      await act(async () => {
        outsideButton.focus();
      });
      expect(onCloseDefault).not.toHaveBeenCalled();

      // Enable closeOnFocusOut.
      const onCloseFocusOut = vi.fn();
      await act(async () => {
        root.render(<PopoverHarness open onClose={onCloseFocusOut} closeOnFocusOut />);
      });

      const trigger = getButton(container, 'trigger');
      const innerSecond = getButton(container, 'inner-second');

      // Internal focus transitions do not dismiss.
      await act(async () => {
        innerFirst.focus();
        innerSecond.focus();
        trigger.focus();
      });
      expect(onCloseFocusOut).not.toHaveBeenCalled();

      // focusout with null relatedTarget (e.g. blurring to document.body) does not dismiss.
      await act(async () => {
        innerFirst.focus();
        innerFirst.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
        );
      });
      expect(onCloseFocusOut).not.toHaveBeenCalled();

      // Moving focus to an external Node dismisses.
      await act(async () => {
        outsideButton.focus();
      });
      expect(onCloseFocusOut).toHaveBeenCalledTimes(1);
    } finally {
      outsideButton.remove();
    }
  });

  it('invokes the latest onClose callback without re-registering listeners', async () => {
    const firstClose = vi.fn();
    const secondClose = vi.fn();

    await act(async () => {
      root.render(<PopoverHarness open onClose={firstClose} />);
    });
    await act(async () => {
      root.render(<PopoverHarness open onClose={secondClose} />);
    });

    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(firstClose).not.toHaveBeenCalled();
    expect(secondClose).toHaveBeenCalledTimes(1);
  });
});
