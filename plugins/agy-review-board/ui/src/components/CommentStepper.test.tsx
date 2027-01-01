import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentStepper } from './CommentStepper';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('CommentStepper', () => {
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

  it('displays 0 / 0 and disables prev/next when scopedCount is 0', async () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();

    await act(async () => {
      root.render(
        <CommentStepper
          scopedCount={0}
          totalCount={5}
          attentionCount={0}
          currentIndex={-1}
          navScope="attention"
          onChangeNavScope={vi.fn()}
          onPrev={onPrev}
          onNext={onNext}
        />,
      );
    });

    expect(container.textContent).toContain('0 / 0');
    const prevBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="Previous"]')!;
    const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="Next"]')!;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);
  });

  it('displays em-dash when currentIndex is -1 with items and keeps prev/next enabled', async () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();

    await act(async () => {
      root.render(
        <CommentStepper
          scopedCount={14}
          totalCount={20}
          attentionCount={14}
          currentIndex={-1}
          navScope="attention"
          onChangeNavScope={vi.fn()}
          onPrev={onPrev}
          onNext={onNext}
        />,
      );
    });

    expect(container.textContent).toContain('\u2014 / 14');
    const prevBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="Previous"]')!;
    const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="Next"]')!;
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);
    expect(prevBtn.title).toContain('N');
    expect(nextBtn.title).toContain('n');

    await act(async () => {
      prevBtn.click();
      nextBtn.click();
    });
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('formats 0-based currentIndex as 1-based and toggles navScope', async () => {
    const onChangeNavScope = vi.fn();

    await act(async () => {
      root.render(
        <CommentStepper
          scopedCount={14}
          totalCount={20}
          attentionCount={14}
          currentIndex={2}
          navScope="attention"
          onChangeNavScope={onChangeNavScope}
          onPrev={vi.fn()}
          onNext={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('3 / 14');
    const attentionBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Needs attention'),
    )!;
    const allBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
      btn.textContent?.includes('All'),
    )!;

    expect(attentionBtn.textContent).toContain('14');
    expect(allBtn.textContent).toContain('20');
    expect(attentionBtn.getAttribute('aria-pressed')).toBe('true');
    expect(allBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      allBtn.click();
    });
    expect(onChangeNavScope).toHaveBeenCalledWith('all');
  });

  it('keeps visible counter compact while announcing index, file/General, line, and status in a polite live region', async () => {
    await act(async () => {
      root.render(
        <CommentStepper
          scopedCount={5}
          totalCount={8}
          attentionCount={5}
          currentIndex={1}
          activeComment={{
            comment: {
              id: 'c-2',
              filePath: 'src/auth.ts',
              lineNumber: 42,
              side: 'additions',
              quote: '',
              anchor: { before: [], after: [] },
              body: 'Validate token expiry',
              author: 'agent',
              createdAt: '2026-12-31T00:00:00Z',
              resolved: false,
              roundId: null,
              triageStatus: 'proposed',
            },
            bucket: 'file-inline',
            fileKey: 'src/auth.ts',
            filePath: 'src/auth.ts',
            resolvedLine: 42,
            side: 'additions',
          }}
          navScope="attention"
          onChangeNavScope={vi.fn()}
          onPrev={vi.fn()}
          onNext={vi.fn()}
        />,
      );
    });

    const liveRegion = container.querySelector<HTMLElement>('[aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe('Comment 2 of 5: src/auth.ts, line 42, proposed');
    expect(container.textContent).toContain('2 / 5');
  });
});
