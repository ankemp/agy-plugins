// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseRefInfo } from '../api/types';
import { BaseRefCombobox } from './BaseRefCombobox';

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('BaseRefCombobox', () => {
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
  });

  it('abbreviates 40-char recorded SHAs to 7 chars in trigger with full SHA in tooltip', async () => {
    const fullSha = '7687c3d2e3858cb4574e1234567890abcdef1234';
    const info: BaseRefInfo = {
      baseRef: fullSha,
      baseSha: fullSha,
      source: 'recorded',
      availableRefs: ['main', 'origin/main'],
      localRefs: ['main'],
      remoteRefs: ['origin/main'],
      autoBase: { baseRef: fullSha, baseSha: fullSha, source: 'recorded' },
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={vi.fn()} />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain('Auto · 7687c3d');
    expect(trigger.textContent).not.toContain(fullSha);
    expect(trigger.title).toContain(fullSha);
    expect(trigger.title.split(fullSha).length - 1).toBe(1);
    expect(container.textContent).toContain('recorded');
  });

  it('formats named fork-point ref with short SHA and shows true autoBase while overridden', async () => {
    const forkSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const overrideSha = '9999999234567890abcdef1234567890abcdef12';
    const onChange = vi.fn();

    const info: BaseRefInfo = {
      baseRef: 'develop',
      baseSha: overrideSha,
      source: 'override',
      availableRefs: ['develop', 'main', 'origin/main'],
      localRefs: ['develop', 'main'],
      remoteRefs: ['origin/main'],
      autoBase: { baseRef: 'feat/parent', baseSha: forkSha, source: 'fork-point' },
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox
          baseRefInfo={info}
          currentBranch="feat/child"
          onChangeBaseRef={onChange}
        />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    expect(trigger.textContent).toContain('develop');
    expect(trigger.textContent).toContain('@ 9999999');

    await act(async () => {
      trigger.click();
    });

    const options = Array.from(container.querySelectorAll('[role="option"]'));
    expect(options[0].textContent).toContain('Auto');
    expect(options[0].textContent).toContain('feat/parent @ abcdef1');
    expect(options[0].textContent).toContain('fork-point');
    expect(container.textContent).toContain('Local branches');
    expect(container.textContent).toContain('Remote branches');

    // Selecting Auto resets override (passes null)
    await act(async () => {
      (options[0] as HTMLButtonElement).click();
    });
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('filters grouped branches with type-ahead, supports keyboard navigation, and allows arbitrary SHA/rev entry', async () => {
    const onChange = vi.fn();
    const info: BaseRefInfo = {
      baseRef: 'main',
      baseSha: '1111111222222222222222222222222222222222',
      source: 'fork-point',
      availableRefs: ['feat/auth-ui', 'main', 'origin/main', 'origin/release-2'],
      localRefs: ['feat/auth-ui', 'main'],
      remoteRefs: ['origin/main', 'origin/release-2'],
      autoBase: {
        baseRef: 'main',
        baseSha: '1111111222222222222222222222222222222222',
        source: 'fork-point',
      },
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox
          baseRefInfo={info}
          currentBranch="feat/auth-ui"
          onChangeBaseRef={onChange}
        />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    expect(input).not.toBeNull();

    // Filter by multi-token query
    await act(async () => {
      setInputValue(input, 'origin rel');
    });
    const filteredOptions = Array.from(container.querySelectorAll('[role="option"]'));
    expect(filteredOptions.map((o) => o.textContent)).toEqual([
      expect.stringContaining('origin/release-2'),
    ]);

    // Type an arbitrary rev expression and submit with Enter
    await act(async () => {
      setInputValue(input, 'HEAD~3');
    });
    const customOptions = Array.from(container.querySelectorAll('[role="option"]'));
    expect(customOptions).toHaveLength(1);
    expect(customOptions[0].textContent).toContain('Use ref "HEAD~3"');

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith('HEAD~3');
  });

  it('keeps popover open and shows inline error when custom ref fails validation', async () => {
    const onChange = vi.fn().mockRejectedValue(new Error('Unknown git ref or commit: deadbeef'));
    const info: BaseRefInfo = {
      baseRef: 'main',
      baseSha: '1111111222222222222222222222222222222222',
      source: 'fork-point',
      availableRefs: ['main'],
      localRefs: ['main'],
      remoteRefs: [],
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={onChange} />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(input, 'deadbeef');
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith('deadbeef');
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Unknown git ref or commit: deadbeef');
    // Popover stays open so user can fix their input
    expect(container.querySelector('input[role="combobox"]')).not.toBeNull();

    // Escape closes the popover
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('input[role="combobox"]')).toBeNull();
  });

  it('shows active custom override as selected on empty query and re-selects it on Enter', async () => {
    const onChange = vi.fn();
    const info: BaseRefInfo = {
      baseRef: 'HEAD~1',
      baseSha: 'abcdef1234567890abcdef1234567890abcdef12',
      source: 'override',
      availableRefs: ['main', 'origin/main'],
      localRefs: ['main'],
      remoteRefs: ['origin/main'],
      autoBase: {
        baseRef: 'main',
        baseSha: '1111111222222222222222222222222222222222',
        source: 'merge-base',
      },
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={onChange} />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    expect(container.textContent).toContain('Custom ref / SHA');
    const selectedOption = container.querySelector('[role="option"][aria-selected="true"]');
    expect(selectedOption).not.toBeNull();
    expect(selectedOption?.textContent).toContain('HEAD~1');

    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith('HEAD~1');
  });

  it('rejects leading ^ custom ref with invalid format hint', async () => {
    const info: BaseRefInfo = {
      baseRef: 'main',
      baseSha: '1111111222222222222222222222222222222222',
      source: 'fork-point',
      availableRefs: ['main'],
      localRefs: ['main'],
      remoteRefs: [],
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={vi.fn()} />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(input, '^HEAD');
    });

    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(container.textContent).toContain(
      'Invalid ref format (no spaces, leading -, or leading ^)',
    );
  });

  it('manages data-combobox-open, tabIndex=-1 on clear/options, Escape propagation, and pending focus', async () => {
    let resolveChange!: () => void;
    const onChange = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveChange = resolve;
        }),
    );
    const info: BaseRefInfo = {
      baseRef: 'main',
      baseSha: '1111111222222222222222222222222222222222',
      source: 'fork-point',
      availableRefs: ['main', 'develop'],
      localRefs: ['main', 'develop'],
      remoteRefs: [],
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={onChange} />,
      );
    });

    const comboboxRoot = container.firstElementChild as HTMLDivElement;
    expect(comboboxRoot.getAttribute('data-combobox-open')).toBeNull();

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    expect(comboboxRoot.getAttribute('data-combobox-open')).toBe('true');

    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(input, 'dev');
    });

    const clearBtn = container.querySelector(
      'button[aria-label="Clear search"]',
    ) as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();
    expect(clearBtn.tabIndex).toBe(-1);

    const options = Array.from(
      container.querySelectorAll('[role="option"]'),
    ) as HTMLButtonElement[];
    expect(options.length).toBeGreaterThan(0);
    for (const opt of options) {
      expect(opt.tabIndex).toBe(-1);
    }

    // Pressing Escape on clearBtn closes popover and stops propagation
    const docEscapeSpy = vi.fn();
    document.addEventListener('keydown', docEscapeSpy);
    clearBtn.focus();
    await act(async () => {
      clearBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(comboboxRoot.getAttribute('data-combobox-open')).toBeNull();
    expect(docEscapeSpy).not.toHaveBeenCalled();

    // Pressing Escape on trigger while open closes popover and stops propagation
    await act(async () => {
      trigger.click();
    });
    trigger.focus();
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(comboboxRoot.getAttribute('data-combobox-open')).toBeNull();
    expect(docEscapeSpy).not.toHaveBeenCalled();
    document.removeEventListener('keydown', docEscapeSpy);

    // Closing popover externally while onChangeBaseRef is pending does NOT steal focus back
    await act(async () => {
      trigger.click();
    });
    const developOpt = Array.from(container.querySelectorAll('[role="option"]')).find((o) =>
      o.textContent?.includes('develop'),
    ) as HTMLButtonElement;
    await act(async () => {
      developOpt.click();
    });

    const externalBtn = document.createElement('button');
    document.body.appendChild(externalBtn);
    externalBtn.focus();
    await act(async () => {
      document.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, target: externalBtn } as MouseEventInit),
      );
    });
    expect(comboboxRoot.getAttribute('data-combobox-open')).toBeNull();

    await act(async () => {
      resolveChange();
    });
    expect(document.activeElement).toBe(externalBtn);
    externalBtn.remove();
  });

  it('omits synthetic merge-base tag on Auto option for legacy override payload without autoBase', async () => {
    const info: BaseRefInfo = {
      baseRef: 'develop',
      baseSha: '9999999234567890abcdef1234567890abcdef12',
      source: 'override',
      availableRefs: ['develop', 'main'],
      localRefs: ['develop', 'main'],
      remoteRefs: [],
      autoBase: undefined,
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={vi.fn()} />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const autoOption = container.querySelectorAll('[role="option"]')[0];
    expect(autoOption.textContent).toBe('AutoAutomatic fork-point / merge-base');
    expect(autoOption.querySelector('[class*="miniTag"]')).toBeNull();
  });

  it('supports Home and End option navigation and closes popover on Tab', async () => {
    const info: BaseRefInfo = {
      baseRef: 'main',
      baseSha: '1111111222222222222222222222222222222222',
      source: 'fork-point',
      availableRefs: ['develop', 'main', 'origin/main'],
      localRefs: ['develop', 'main'],
      remoteRefs: ['origin/main'],
      autoBase: {
        baseRef: 'main',
        baseSha: '1111111222222222222222222222222222222222',
        source: 'fork-point',
      },
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={vi.fn()} />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    const options = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options.length).toBeGreaterThanOrEqual(3);

    // End jumps to last option.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[options.length - 1].id);

    // Home jumps to first option.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);

    // Tab closes the popover without preventing default focus movement.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(container.querySelector('input[role="combobox"]')).toBeNull();
  });

  it('closes on capture-phase Escape dispatched on document.body while open and restores focus to trigger', async () => {
    const info: BaseRefInfo = {
      baseRef: 'main',
      baseSha: '1111111222222222222222222222222222222222',
      source: 'fork-point',
      availableRefs: ['main', 'develop'],
      localRefs: ['main', 'develop'],
      remoteRefs: [],
    };

    await act(async () => {
      root.render(
        <BaseRefCombobox baseRefInfo={info} currentBranch="feat/x" onChangeBaseRef={vi.fn()} />,
      );
    });

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Simulate focus falling to document.body after clicking non-interactive chrome
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    expect(document.activeElement).toBe(document.body);

    const bubbleDocSpy = vi.fn();
    document.addEventListener('keydown', bubbleDocSpy);
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    document.removeEventListener('keydown', bubbleDocSpy);

    expect(container.querySelector('input[role="combobox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(bubbleDocSpy).not.toHaveBeenCalled();
  });
});
