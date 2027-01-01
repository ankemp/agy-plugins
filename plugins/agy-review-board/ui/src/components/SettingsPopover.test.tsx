import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneDefaultPreferences } from '../../../sidecars/review/shared/preferences-schema';
import type { ModelsResponse, ReviewPreferences } from '../api/types';
import { SettingsPopover, type SettingsPopoverProps } from './SettingsPopover';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeModelsState(overrides: Partial<ModelsResponse> = {}): ModelsResponse {
  return {
    models: [
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    ],
    tiers: [
      { id: 'pro', label: 'Pro (tier)' },
      { id: 'flash', label: 'Flash (tier)' },
      { id: 'flash_lite', label: 'Flash Lite (tier)' },
    ],
    source: 'cli',
    cachedAt: '2026-12-30T22:00:00Z',
    error: null,
    ...overrides,
  };
}

function makeProps(overrides: Partial<SettingsPopoverProps> = {}): SettingsPopoverProps {
  return {
    preferences: cloneDefaultPreferences(),
    modelsState: makeModelsState(),
    modelsLoading: false,
    saving: false,
    error: null,
    onUpdatePreferences: vi.fn().mockResolvedValue(undefined),
    onRefreshModels: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('SettingsPopover', () => {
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

  it('opens on trigger click with data-combobox-open, closes on outside click and Escape restoring focus', async () => {
    await act(async () => {
      root.render(<SettingsPopover {...makeProps()} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dispatch settings"]',
    )!;
    const wrapper = trigger.parentElement!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(wrapper.getAttribute('data-combobox-open')).toBeNull();

    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(wrapper.getAttribute('data-combobox-open')).toBe('true');

    // Outside click closes popover
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(wrapper.getAttribute('data-combobox-open')).toBeNull();

    // Reopen and close with Escape restoring focus to trigger
    await act(async () => {
      trigger.click();
    });
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    const refreshBtn = dialog.querySelector<HTMLButtonElement>('button')!;
    refreshBtn.focus();
    expect(document.activeElement).toBe(refreshBtn);

    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('renders DEFAULT_MODEL_TIERS when modelsState is null and synthetic (saved) option for unlisted models', async () => {
    const prefs: ReviewPreferences = {
      version: 1,
      dispatch: {
        plan: { model: 'custom/saved-model:v1', target: 'new' },
        quickFix: { model: null, target: 'current' },
      },
      navigation: { autoAdvanceTriage: true },
    };

    await act(async () => {
      root.render(<SettingsPopover {...makeProps({ preferences: prefs, modelsState: null })} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dispatch settings"]',
    )!;
    await act(async () => {
      trigger.click();
    });

    const planSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Plan Follow-up (/plan) default model"]',
    )!;
    expect(planSelect.value).toBe('custom/saved-model:v1');
    const optionTexts = Array.from(planSelect.options).map((o) => o.textContent);
    expect(optionTexts).toContain('Pro (tier)');
    expect(optionTexts).toContain('Flash (tier)');
    expect(optionTexts).toContain('Flash Lite (tier)');
    expect(optionTexts).toContain('custom/saved-model:v1 (saved)');
  });

  it('commits custom model ID only on explicit Apply or Enter after isValidModelId validation', async () => {
    const onUpdatePreferences = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(<SettingsPopover {...makeProps({ onUpdatePreferences })} />);
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Dispatch settings"]')!.click();
    });

    const quickFixSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Quick Fix default model"]',
    )!;
    await act(async () => {
      setSelectValue(quickFixSelect, '__custom__');
    });

    const customInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Quick Fix custom model ID"]',
    )!;
    const applyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Apply',
    )!;

    // Invalid flag-like model ID blocks Apply and shows validation error
    await act(async () => {
      setInputValue(customInput, '--invalid');
    });
    expect(applyBtn.disabled).toBe(true);
    expect(onUpdatePreferences).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Invalid model ID');

    // Valid model ID does not commit per keystroke
    await act(async () => {
      setInputValue(customInput, 'provider/my-model:v2');
    });
    expect(applyBtn.disabled).toBe(false);
    expect(onUpdatePreferences).not.toHaveBeenCalled();

    // Clicking Apply commits top-level UpdatePreferencesRequest
    await act(async () => {
      applyBtn.click();
    });
    expect(onUpdatePreferences).toHaveBeenCalledTimes(1);
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      dispatch: { quickFix: { model: 'provider/my-model:v2' } },
    });

    // Re-open custom input and test Enter commit
    await act(async () => {
      setSelectValue(quickFixSelect, '__custom__');
    });
    const customInput2 = container.querySelector<HTMLInputElement>(
      'input[aria-label="Quick Fix custom model ID"]',
    )!;
    await act(async () => {
      setInputValue(customInput2, 'gemini-4-carbon');
    });
    await act(async () => {
      customInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onUpdatePreferences).toHaveBeenCalledTimes(2);
    expect(onUpdatePreferences).toHaveBeenLastCalledWith({
      dispatch: { quickFix: { model: 'gemini-4-carbon' } },
    });
  });

  it('updates target, auto-advance checkbox, calls onRefreshModels, catches rejections, and renders fallback notice', async () => {
    const onUpdatePreferences = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Save failed'));
    const onRefreshModels = vi.fn().mockResolvedValue(undefined);

    await act(async () => {
      root.render(
        <SettingsPopover
          {...makeProps({
            modelsState: makeModelsState({
              models: [],
              source: 'fallback',
              error: 'agy CLI unavailable',
            }),
            error: 'Server rejected update',
            onUpdatePreferences,
            onRefreshModels,
          })}
        />,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Dispatch settings"]')!.click();
    });

    expect(container.textContent).toContain('agy CLI unavailable');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Server rejected update',
    );

    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Refresh models'),
    )!;
    await act(async () => {
      refreshBtn.click();
    });
    expect(onRefreshModels).toHaveBeenCalledTimes(1);

    const planNewChatBtn = container
      .querySelector('[aria-label="Plan Follow-up (/plan) default chat target"]')!
      .querySelectorAll<HTMLButtonElement>('button')[1];
    await act(async () => {
      planNewChatBtn.click();
    });
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      dispatch: { plan: { target: 'new' } },
    });

    // Rejecting onUpdatePreferences should not produce an unhandled rejection
    const autoAdvance = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"][aria-label="Auto-advance on Approve/Dismiss"]',
    )!;
    await act(async () => {
      autoAdvance.click();
    });
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      navigation: { autoAdvanceTriage: false },
    });
  });

  it('closes on capture-phase Escape dispatched on document.body while open and restores focus to trigger', async () => {
    await act(async () => {
      root.render(<SettingsPopover {...makeProps()} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dispatch settings"]',
    )!;
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Simulate focus lost to document.body (e.g. clicking non-interactive header or disabled button)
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

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(bubbleDocSpy).not.toHaveBeenCalled();
  });

  it('retains custom model draft on save failure, shows inline save error, and clears error on close/reopen', async () => {
    const onUpdatePreferences = vi.fn().mockRejectedValue(new Error('Network write failed'));
    await act(async () => {
      root.render(<SettingsPopover {...makeProps({ error: null, onUpdatePreferences })} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dispatch settings"]',
    )!;
    await act(async () => {
      trigger.click();
    });

    const quickFixSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Quick Fix default model"]',
    )!;
    await act(async () => {
      setSelectValue(quickFixSelect, '__custom__');
    });

    const customInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Quick Fix custom model ID"]',
    )!;
    await act(async () => {
      setInputValue(customInput, 'provider/kept-draft:v1');
    });

    const applyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Apply',
    )!;
    await act(async () => {
      applyBtn.click();
    });

    // Draft remains active and visible with typed value
    const retainedInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Quick Fix custom model ID"]',
    );
    expect(retainedInput).not.toBeNull();
    expect(retainedInput?.value).toBe('provider/kept-draft:v1');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Network write failed',
    );

    // Closing and reopening clears the local save error
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      trigger.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('moves initial focus into the dialog on open, skips disabled controls, and falls back to the dialog container', async () => {
    await act(async () => {
      root.render(<SettingsPopover {...makeProps()} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dispatch settings"]',
    )!;
    trigger.focus();

    await act(async () => {
      trigger.click();
    });

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    const refreshBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Refresh models'),
    )!;
    expect(dialog.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(refreshBtn);

    // Close and reopen with modelsLoading=true: skips disabled Refresh models button
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      root.render(<SettingsPopover {...makeProps({ modelsLoading: true })} />);
    });
    await act(async () => {
      trigger.click();
    });

    const quickFixSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Quick Fix default model"]',
    )!;
    expect(document.activeElement).toBe(quickFixSelect);

    // Close and reopen with both modelsLoading=true and saving=true: falls back to dialog container
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      root.render(<SettingsPopover {...makeProps({ modelsLoading: true, saving: true })} />);
    });
    await act(async () => {
      trigger.click();
    });

    const disabledDialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(document.activeElement).toBe(disabledDialog);
  });

  it('keeps popover open during internal focus transitions, closes on Tab-out clearing data-combobox-open, and restores focus on Escape', async () => {
    const outsideButton = document.createElement('button');
    outsideButton.type = 'button';
    outsideButton.textContent = 'Outside control';
    document.body.appendChild(outsideButton);

    try {
      await act(async () => {
        root.render(<SettingsPopover {...makeProps()} />);
      });

      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      )!;
      const wrapper = trigger.parentElement!;

      await act(async () => {
        trigger.click();
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(wrapper.getAttribute('data-combobox-open')).toBe('true');

      const quickFixSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Quick Fix default model"]',
      )!;
      const autoAdvance = container.querySelector<HTMLInputElement>(
        'input[type="checkbox"][aria-label="Auto-advance on Approve/Dismiss"]',
      )!;

      // Internal focus transitions keep the popover open
      await act(async () => {
        quickFixSelect.focus();
      });
      expect(document.activeElement).toBe(quickFixSelect);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(wrapper.getAttribute('data-combobox-open')).toBe('true');

      await act(async () => {
        autoAdvance.focus();
      });
      expect(document.activeElement).toBe(autoAdvance);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(wrapper.getAttribute('data-combobox-open')).toBe('true');

      // Moving focus back to trigger (still inside rootRef) keeps popover open
      await act(async () => {
        trigger.focus();
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(wrapper.getAttribute('data-combobox-open')).toBe('true');

      // Moving focus to an element outside rootRef (Tab-out) closes popover and clears data-combobox-open
      await act(async () => {
        autoAdvance.focus();
      });
      await act(async () => {
        outsideButton.focus();
      });
      expect(document.activeElement).toBe(outsideButton);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(wrapper.getAttribute('data-combobox-open')).toBeNull();
      expect(container.querySelector('[role="dialog"]')).toBeNull();

      // Reopen and verify Escape restores focus to trigger
      await act(async () => {
        trigger.click();
      });
      const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.contains(document.activeElement)).toBe(true);

      await act(async () => {
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(wrapper.getAttribute('data-combobox-open')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      outsideButton.remove();
    }
  });
});
