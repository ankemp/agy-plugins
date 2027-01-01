import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelOption } from '../api/types';
import controls from './controls.module.css';
import {
  ChatTargetToggle,
  CUSTOM_MODEL_SENTINEL,
  CustomModelInput,
  isModelKnown,
  ModelSelect,
} from './DispatchControls';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const TIERS: readonly ModelOption[] = [
  { id: 'pro', label: 'Pro (tier)' },
  { id: 'flash', label: 'Flash (tier)' },
];

const MODELS: readonly ModelOption[] = [
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
];

function mustQuery<T extends Element>(parent: ParentNode, selector: string): T {
  const el = parent.querySelector<T>(selector);
  if (!el) {
    throw new Error(`Expected element matching "${selector}"`);
  }
  return el;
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

describe('isModelKnown', () => {
  it('returns true when modelId matches a tier or available model and false otherwise', () => {
    expect(isModelKnown('pro', TIERS, MODELS)).toBe(true);
    expect(isModelKnown('gemini-4-neon-high', TIERS, MODELS)).toBe(true);
    expect(isModelKnown('custom/unlisted:v1', TIERS, MODELS)).toBe(false);
    expect(isModelKnown('pro', [], [])).toBe(false);
  });
});

describe('DispatchControls', () => {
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

  describe('ModelSelect', () => {
    it('renders tiers, available models, synthetic (saved) option for unknown savedModel, and custom sentinel', async () => {
      const onChange = vi.fn();
      await act(async () => {
        root.render(
          <ModelSelect
            id="test-model"
            ariaLabel="Model"
            value="custom/saved:v1"
            tiers={TIERS}
            models={MODELS}
            savedModel="custom/saved:v1"
            onChange={onChange}
          />,
        );
      });

      const select = mustQuery<HTMLSelectElement>(container, 'select#test-model');
      expect(select.getAttribute('aria-label')).toBe('Model');
      expect(select.className).toBe(controls.select);
      expect(select.value).toBe('custom/saved:v1');

      const optgroups = Array.from(select.querySelectorAll('optgroup')).map((g) => g.label);
      expect(optgroups).toEqual(['Tiers', 'Available Models']);

      const optionTexts = Array.from(select.options).map((o) => o.textContent);
      expect(optionTexts).toEqual([
        'Active conversation model',
        'Pro (tier)',
        'Flash (tier)',
        'Gemini Neon (High)',
        'Claude Opus 5.5 (High)',
        'custom/saved:v1 (saved)',
        'Custom model ID…',
      ]);

      await act(async () => {
        setSelectValue(select, CUSTOM_MODEL_SENTINEL);
      });
      expect(onChange).toHaveBeenCalledWith(CUSTOM_MODEL_SENTINEL);
    });

    it('omits Available Models optgroup when models is empty and omits synthetic option when savedModel is known', async () => {
      await act(async () => {
        root.render(
          <ModelSelect
            id="test-model-empty"
            ariaLabel="Model"
            value="pro"
            tiers={TIERS}
            models={[]}
            savedModel="pro"
            disabled
            onChange={vi.fn()}
          />,
        );
      });

      const select = mustQuery<HTMLSelectElement>(container, 'select#test-model-empty');
      expect(select.disabled).toBe(true);
      const optgroups = Array.from(select.querySelectorAll('optgroup')).map((g) => g.label);
      expect(optgroups).toEqual(['Tiers']);
      const optionTexts = Array.from(select.options).map((o) => o.textContent);
      expect(optionTexts).not.toContain('pro (saved)');
    });
  });

  describe('CustomModelInput', () => {
    it('renders live input without Apply button and shows role="alert" when invalid', async () => {
      const onChange = vi.fn();
      await act(async () => {
        root.render(
          <CustomModelInput ariaLabel="Custom model ID" value="--bad-flag" onChange={onChange} />,
        );
      });

      const input = mustQuery<HTMLInputElement>(container, 'input[aria-label="Custom model ID"]');
      expect(input.placeholder).toBe('e.g. gemini-4-neon-high');
      expect(input.className).toBe(controls.customInput);
      expect(container.querySelector('button')).toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Invalid model ID');

      await act(async () => {
        setInputValue(input, 'gemini-4-neon-high');
      });
      expect(onChange).toHaveBeenCalledWith('gemini-4-neon-high');
    });

    it('renders compact Apply row and handles Apply click and Enter key only when valid', async () => {
      const onApply = vi.fn();
      await act(async () => {
        root.render(
          <CustomModelInput
            ariaLabel="Quick Fix custom model ID"
            value="--invalid"
            size="sm"
            onChange={vi.fn()}
            onApply={onApply}
          />,
        );
      });

      const input = mustQuery<HTMLInputElement>(
        container,
        'input[aria-label="Quick Fix custom model ID"]',
      );
      const applyBtn = mustQuery<HTMLButtonElement>(container, 'button');
      expect(input.className).toBe(`${controls.customInput} ${controls.customInputSm}`);
      expect(applyBtn.textContent).toBe('Apply');
      expect(applyBtn.disabled).toBe(true);

      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(onApply).not.toHaveBeenCalled();

      await act(async () => {
        root.render(
          <CustomModelInput
            ariaLabel="Quick Fix custom model ID"
            value="provider/model:v1"
            size="sm"
            onChange={vi.fn()}
            onApply={onApply}
          />,
        );
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(applyBtn.disabled).toBe(false);

      await act(async () => {
        applyBtn.click();
      });
      expect(onApply).toHaveBeenCalledTimes(1);

      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(onApply).toHaveBeenCalledTimes(2);
    });
  });

  describe('ChatTargetToggle', () => {
    it('renders role="group" with aria-pressed states, compact class, disabled state, and onChange', async () => {
      const onChange = vi.fn();
      await act(async () => {
        root.render(
          <ChatTargetToggle
            ariaLabel="Chat target"
            value="current"
            size="sm"
            onChange={onChange}
          />,
        );
      });

      const group = mustQuery<HTMLElement>(container, '[role="group"][aria-label="Chat target"]');
      expect(group).not.toBeNull();
      const [currentBtn, newBtn] = Array.from(group.querySelectorAll<HTMLButtonElement>('button'));
      expect(currentBtn.textContent).toBe('Current chat');
      expect(newBtn.textContent).toBe('New chat');
      expect(currentBtn.getAttribute('aria-pressed')).toBe('true');
      expect(newBtn.getAttribute('aria-pressed')).toBe('false');
      expect(currentBtn.className).toContain(controls.segmentBtnSm);
      expect(currentBtn.className).toContain(controls.segmentBtnActive);
      expect(newBtn.className).toContain(controls.segmentBtnSm);
      expect(newBtn.className).not.toContain(controls.segmentBtnActive);

      await act(async () => {
        newBtn.click();
      });
      expect(onChange).toHaveBeenCalledWith('new');

      await act(async () => {
        root.render(
          <ChatTargetToggle ariaLabel="Chat target" value="new" disabled onChange={onChange} />,
        );
      });
      expect(currentBtn.disabled).toBe(true);
      expect(newBtn.disabled).toBe(true);
      expect(currentBtn.className).not.toContain(controls.segmentBtnSm);
      expect(newBtn.getAttribute('aria-pressed')).toBe('true');
    });
  });
});
