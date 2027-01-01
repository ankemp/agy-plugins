import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRovingTablist } from './useRovingTablist';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const TAB_IDS = ['one', 'two', 'three'] as const;
type TabId = (typeof TAB_IDS)[number];

function TablistHarness({
  onSelect,
  idPrefix,
  panelId,
}: {
  onSelect: (id: TabId) => void;
  idPrefix?: string;
  panelId?: string;
}) {
  const [active, setActive] = useState<TabId>('one');
  const { getTabProps, getTabPanelProps } = useRovingTablist({
    ids: TAB_IDS,
    activeId: active,
    onSelect: (id) => {
      setActive(id);
      onSelect(id);
    },
    idPrefix,
    panelId,
  });

  return (
    <div>
      <div role="tablist" aria-label="Sample tabs">
        {TAB_IDS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={active === id}
            {...getTabProps(id)}
          >
            {id}
          </button>
        ))}
      </div>
      <div {...getTabPanelProps()}>{active} panel</div>
    </div>
  );
}

describe('useRovingTablist', () => {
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

  it('sets tabIndex=0 only on active tab and handles ArrowRight, ArrowLeft, Home, and End', async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root.render(<TablistHarness onSelect={onSelect} />);
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);

    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    expect(onSelect).toHaveBeenLastCalledWith('two');

    await act(async () => {
      tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[2]);
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, -1, 0]);
    expect(onSelect).toHaveBeenLastCalledWith('three');

    // Wrap-around on ArrowRight from last -> first.
    await act(async () => {
      tabs[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[0]);
    expect(onSelect).toHaveBeenLastCalledWith('one');

    // Wrap-around on ArrowLeft from first -> last.
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[2]);
    expect(onSelect).toHaveBeenLastCalledWith('three');

    // Home jumps to first.
    await act(async () => {
      tabs[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    expect(onSelect).toHaveBeenLastCalledWith('one');
  });

  it('links every tab id and aria-controls to its tabpanel id and aria-labelledby', async () => {
    await act(async () => {
      root.render(<TablistHarness onSelect={vi.fn()} idPrefix="demo" />);
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const panel = container.querySelector<HTMLElement>('[role="tabpanel"]');
    expect(panel).not.toBeNull();
    expect(panel?.id).toBe('demo-panel');
    expect(panel?.getAttribute('aria-labelledby')).toBe('demo-tab-one');

    const tabIds = new Set(tabs.map((t) => t.id));
    expect(tabIds.size).toBe(3);
    for (const tab of tabs) {
      expect(tab.getAttribute('aria-controls')).toBe(panel?.id);
      expect(document.getElementById(tab.getAttribute('aria-controls')!)).toBe(panel);
    }

    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(panel?.getAttribute('aria-labelledby')).toBe('demo-tab-two');
  });
});
