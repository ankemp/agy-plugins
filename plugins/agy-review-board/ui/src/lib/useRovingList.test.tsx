import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRovingList } from './useRovingList';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function ListHarness({ keys, wrap = false }: { keys: readonly string[]; wrap?: boolean }) {
  const { getItemProps } = useRovingList({ keys, wrap });
  return (
    <div>
      {keys.map((key) => (
        <button key={key} type="button" data-item={key} {...getItemProps(key)}>
          {key}
        </button>
      ))}
    </div>
  );
}

describe('useRovingList', () => {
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

  it('moves focus on ArrowDown, ArrowUp, Home, and End with clamping by default', async () => {
    await act(async () => {
      root.render(<ListHarness keys={['a', 'b', 'c']} />);
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-item]'));
    expect(buttons).toHaveLength(3);

    buttons[0].focus();
    await act(async () => {
      buttons[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[0]);

    await act(async () => {
      buttons[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[1]);

    await act(async () => {
      buttons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[2]);

    // Clamped at end when wrap=false.
    await act(async () => {
      buttons[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[2]);

    await act(async () => {
      buttons[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[1]);

    await act(async () => {
      buttons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[0]);
  });

  it('supports wrap-around when wrap=true and ignores modifier-held arrow keys', async () => {
    await act(async () => {
      root.render(<ListHarness keys={['a', 'b', 'c']} wrap />);
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-item]'));
    buttons[0].focus();

    await act(async () => {
      buttons[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(buttons[0]);

    await act(async () => {
      buttons[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[2]);

    await act(async () => {
      buttons[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(buttons[0]);
  });
});
