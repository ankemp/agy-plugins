import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileImageDiffState } from '../api/types';
import { ImageDiffViewer } from './ImageDiffViewer';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function fireImageLoad(img: HTMLImageElement, width: number, height: number): void {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height });
  img.dispatchEvent(new Event('load'));
}

function setRangeValue(input: HTMLInputElement, value: number): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  nativeSetter?.call(input, String(value));
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('ImageDiffViewer', () => {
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

  it('renders loading placeholder before imageDiff resolves', async () => {
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/logo.png"
          viewStyle="unified"
          imageDiff={undefined}
          isLoading
          onRetry={vi.fn()}
        />,
      );
    });

    const placeholder = container.querySelector('[data-testid="image-diff-loading"]');
    expect(placeholder).not.toBeNull();
    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(container.querySelector('[data-testid="image-diff-slider"]')).toBeNull();
  });

  it('renders single framed image with Added badge, metadata, and dimensions when old is missing', async () => {
    const imageDiff: FileImageDiffState = {
      old: { status: 'missing' },
      new: {
        status: 'ok',
        objectUrl: 'blob:new-added',
        byteLength: 2048,
        mimeType: 'image/png',
      },
    };

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/banner.png"
          viewStyle="unified"
          imageDiff={imageDiff}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="image-diff-slider"]')).toBeNull();
    expect(container.textContent).toContain('Added');
    expect(container.textContent).toContain('PNG');
    expect(container.textContent).toContain('2.0 KB');

    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe('blob:new-added');

    await act(async () => {
      fireImageLoad(imgs[0], 320, 180);
    });

    expect(container.textContent).toContain('320 × 180');
  });

  it('renders single framed image with Deleted badge, metadata, and dimensions when new is missing', async () => {
    const imageDiff: FileImageDiffState = {
      old: {
        status: 'ok',
        objectUrl: 'blob:old-deleted',
        byteLength: 512,
        mimeType: 'image/webp',
      },
      new: { status: 'missing' },
    };

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/old-icon.webp"
          viewStyle="split"
          imageDiff={imageDiff}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="image-diff-slider"]')).toBeNull();
    expect(container.textContent).toContain('Deleted');
    expect(container.textContent).toContain('WEBP');
    expect(container.textContent).toContain('512 B');

    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe('blob:old-deleted');

    await act(async () => {
      fireImageLoad(imgs[0], 64, 64);
    });

    expect(container.textContent).toContain('64 × 64');
  });

  it('renders side-by-side Before and After panes in split view with dimensions, byte sizes, and percentage delta', async () => {
    const imageDiff: FileImageDiffState = {
      old: {
        status: 'ok',
        objectUrl: 'blob:old-1',
        byteLength: 1000,
        mimeType: 'image/png',
      },
      new: {
        status: 'ok',
        objectUrl: 'blob:new-1',
        byteLength: 1500,
        mimeType: 'image/png',
      },
    };

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/hero.png"
          viewStyle="split"
          imageDiff={imageDiff}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });

    const split = container.querySelector('[data-testid="image-diff-split"]');
    expect(split).not.toBeNull();
    expect(container.querySelector('[data-testid="image-diff-slider"]')).toBeNull();

    const imgs = Array.from(container.querySelectorAll('img'));
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute('src')).toBe('blob:old-1');
    expect(imgs[1].getAttribute('src')).toBe('blob:new-1');

    await act(async () => {
      fireImageLoad(imgs[0], 100, 80);
      fireImageLoad(imgs[1], 120, 90);
    });

    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('After');
    expect(container.textContent).toContain('100 × 80');
    expect(container.textContent).toContain('120 × 90');
    expect(container.textContent).toContain('1000 B');
    expect(container.textContent).toContain('1.5 KB');
    expect(container.textContent).toContain('+50%');
    const deltaEl = Array.from(container.querySelectorAll('span')).find((el) =>
      el.textContent?.includes('+50%'),
    );
    expect(deltaEl?.className).toContain('deltaIncreased');
  });

  it('renders interactive reveal slider in unified view with opposite clip-paths, pointer drag, and dimension-change badge', async () => {
    const imageDiff: FileImageDiffState = {
      old: {
        status: 'ok',
        objectUrl: 'blob:old-u',
        byteLength: 2048,
        mimeType: 'image/png',
      },
      new: {
        status: 'ok',
        objectUrl: 'blob:new-u',
        byteLength: 1024,
        mimeType: 'image/png',
      },
    };

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/diagram.png"
          viewStyle="unified"
          imageDiff={imageDiff}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });

    const slider = container.querySelector(
      '[data-testid="image-diff-slider"]',
    ) as HTMLInputElement | null;
    expect(slider).not.toBeNull();
    expect(slider!.value).toBe('50');
    expect(slider!.getAttribute('aria-label')).toBe('Reveal before and after image');

    const beforeImg = container.querySelector('img[src="blob:old-u"]') as HTMLImageElement;
    const afterImg = container.querySelector('img[src="blob:new-u"]') as HTMLImageElement;
    const handle = container.querySelector('[data-testid="image-diff-handle"]') as HTMLElement;

    expect(beforeImg).not.toBeNull();
    expect(afterImg).not.toBeNull();
    expect(handle).not.toBeNull();

    // Initial 50% opposite clips prevent transparent PNG/SVG bleed-through.
    expect(beforeImg.style.clipPath).toBe('inset(0 50% 0 0)');
    expect(afterImg.style.clipPath).toBe('inset(0 0 0 50%)');
    expect(handle.style.left).toBe('50%');

    // Fire load with differing dimensions to trigger dimension-change badge.
    await act(async () => {
      fireImageLoad(beforeImg, 200, 100);
      fireImageLoad(afterImg, 400, 200);
    });
    expect(container.textContent).toContain('200 × 100');
    expect(container.textContent).toContain('400 × 200');
    expect(container.textContent).toContain('→');

    // Keyboard / range input change updates both clip-paths and divider.
    await act(async () => {
      setRangeValue(slider!, 25);
    });
    expect(slider!.value).toBe('25');
    expect(beforeImg.style.clipPath).toBe('inset(0 75% 0 0)');
    expect(afterImg.style.clipPath).toBe('inset(0 0 0 25%)');
    expect(handle.style.left).toBe('25%');

    // Pointer drag across the stage updates slider, clips, and divider.
    const stage = container.querySelector('[data-testid="image-diff-stage"]') as HTMLElement;
    expect(stage).not.toBeNull();
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      x: 100,
      y: 0,
      left: 100,
      top: 0,
      right: 500,
      bottom: 300,
      width: 400,
      height: 300,
      toJSON: () => ({}),
    });

    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 400, button: 0 }),
      );
    });
    expect(slider!.value).toBe('75');
    expect(beforeImg.style.clipPath).toBe('inset(0 25% 0 0)');
    expect(afterImg.style.clipPath).toBe('inset(0 0 0 75%)');
    expect(handle.style.left).toBe('75%');

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 200 }));
    });
    expect(slider!.value).toBe('25');
    expect(beforeImg.style.clipPath).toBe('inset(0 75% 0 0)');
    expect(afterImg.style.clipPath).toBe('inset(0 0 0 25%)');

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 200 }));
    });

    const decreasedDeltaEl = Array.from(container.querySelectorAll('span')).find((el) =>
      el.textContent?.includes('-50%'),
    );
    expect(decreasedDeltaEl?.className).toContain('deltaDecreased');
  });

  it('resets natural dimensions when objectUrl changes', async () => {
    const firstDiff: FileImageDiffState = {
      old: { status: 'missing' },
      new: {
        status: 'ok',
        objectUrl: 'blob:v1',
        byteLength: 100,
        mimeType: 'image/png',
      },
    };
    const secondDiff: FileImageDiffState = {
      old: { status: 'missing' },
      new: {
        status: 'ok',
        objectUrl: 'blob:v2',
        byteLength: 200,
        mimeType: 'image/png',
      },
    };

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="a.png"
          viewStyle="unified"
          imageDiff={firstDiff}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });
    const img1 = container.querySelector('img') as HTMLImageElement;
    await act(async () => {
      fireImageLoad(img1, 111, 222);
    });
    expect(container.textContent).toContain('111 × 222');

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="a.png"
          viewStyle="unified"
          imageDiff={secondDiff}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });
    expect(container.textContent).not.toContain('111 × 222');
  });

  it('renders guard notices for too_large, lfs_pointer, unsupported, error with retry, mixed side, and decode error', async () => {
    const onRetry = vi.fn();

    // too_large
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="big.png"
          viewStyle="unified"
          imageDiff={{
            old: { status: 'missing' },
            new: {
              status: 'too_large',
              byteLength: 12 * 1024 * 1024,
              maxBytes: 10 * 1024 * 1024,
              message: 'Image exceeds preview size limit',
            },
          }}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });
    expect(container.textContent).toContain('12.0 MB');
    expect(container.textContent).toContain('10.0 MB');

    // lfs_pointer
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="lfs.png"
          viewStyle="unified"
          imageDiff={{
            old: { status: 'lfs_pointer', message: 'Tracked by Git LFS' },
            new: { status: 'lfs_pointer', message: 'Tracked by Git LFS' },
          }}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });
    expect(container.textContent).toContain('LFS');
    expect(container.textContent).toContain('Tracked by Git LFS');

    // unsupported
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="photo.heic"
          viewStyle="unified"
          imageDiff={{
            old: { status: 'missing' },
            new: { status: 'unsupported', message: 'Format not supported in preview' },
          }}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });
    expect(container.textContent).toContain('Format not supported in preview');

    // error with Retry
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="broken.png"
          viewStyle="unified"
          imageDiff={{
            old: { status: 'missing' },
            new: { status: 'error', message: 'Network timeout' },
          }}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });
    expect(container.textContent).toContain('Network timeout');
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry'),
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Mixed: one-side unsupported + one-side ok
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="mixed.png"
          viewStyle="unified"
          imageDiff={{
            old: { status: 'unsupported', message: 'Legacy format unsupported' },
            new: {
              status: 'ok',
              objectUrl: 'blob:mixed-new',
              byteLength: 1024,
              mimeType: 'image/png',
            },
          }}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });
    expect(container.querySelector('[data-testid="image-diff-slider"]')).toBeNull();
    expect(container.querySelector('img[src="blob:mixed-new"]')).not.toBeNull();
    expect(container.textContent).toContain('Legacy format unsupported');

    // img error event decode fallback
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="corrupt.png"
          viewStyle="unified"
          imageDiff={{
            old: { status: 'missing' },
            new: {
              status: 'ok',
              objectUrl: 'blob:corrupt',
              byteLength: 256,
              mimeType: 'image/png',
            },
          }}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });
    const corruptImg = container.querySelector('img[src="blob:corrupt"]') as HTMLImageElement;
    expect(corruptImg).not.toBeNull();
    await act(async () => {
      corruptImg.dispatchEvent(new Event('error'));
    });
    expect(container.textContent?.toLowerCase()).toContain('decode');
  });

  it('renders unloaded fallback notice with Load image button when not loading and imageDiff is undefined', async () => {
    const onRetry = vi.fn();

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/deferred.png"
          viewStyle="unified"
          imageDiff={undefined}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });

    expect(container.querySelector('[data-testid="image-diff-loading"]')).toBeNull();
    expect(container.textContent).toContain('Image preview not loaded yet.');

    const loadBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Load image'),
    );
    expect(loadBtn).toBeDefined();

    await act(async () => {
      loadBtn!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('guards releasePointerCapture on pointercancel and ends dragging on lostpointercapture or mouse move with buttons=0', async () => {
    const imageDiff: FileImageDiffState = {
      old: {
        status: 'ok',
        objectUrl: 'blob:old-ptr',
        byteLength: 1000,
        mimeType: 'image/png',
      },
      new: {
        status: 'ok',
        objectUrl: 'blob:new-ptr',
        byteLength: 1000,
        mimeType: 'image/png',
      },
    };

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/drag.png"
          viewStyle="unified"
          imageDiff={imageDiff}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });

    const stage = container.querySelector('[data-testid="image-diff-stage"]') as HTMLElement;
    const slider = container.querySelector('[data-testid="image-diff-slider"]') as HTMLInputElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 400,
      bottom: 200,
      width: 400,
      height: 200,
      toJSON: () => ({}),
    });

    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    const hasPointerCapture = vi.fn(() => false);
    Object.defineProperty(stage, 'setPointerCapture', {
      configurable: true,
      value: setPointerCapture,
    });
    Object.defineProperty(stage, 'releasePointerCapture', {
      configurable: true,
      value: releasePointerCapture,
    });
    Object.defineProperty(stage, 'hasPointerCapture', {
      configurable: true,
      value: hasPointerCapture,
    });

    // pointercancel when hasPointerCapture returns false must NOT call releasePointerCapture
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 200, button: 0 }),
      );
    });
    expect(slider.value).toBe('50');

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
    });
    expect(hasPointerCapture).toHaveBeenCalled();
    expect(releasePointerCapture).not.toHaveBeenCalled();

    // Drag ends after pointercancel: subsequent move does not change slider
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true, clientX: 360, buttons: 1 }),
      );
    });
    expect(slider.value).toBe('50');

    // lostpointercapture ends dragging
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 100, button: 0 }),
      );
    });
    expect(slider.value).toBe('25');

    await act(async () => {
      stage.dispatchEvent(new Event('lostpointercapture', { bubbles: true }));
      stage.dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true, clientX: 300, buttons: 1 }),
      );
    });
    expect(slider.value).toBe('25');

    // mouse pointermove with buttons === 0 ends dragging without moving slider
    await act(async () => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 120, button: 0 }),
      );
    });
    expect(slider.value).toBe('30');

    await act(async () => {
      const moveEvent = new Event('pointermove', { bubbles: true }) as Event & {
        pointerType: string;
        buttons: number;
        clientX: number;
      };
      moveEvent.pointerType = 'mouse';
      moveEvent.buttons = 0;
      moveEvent.clientX = 360;
      stage.dispatchEvent(moveEvent);
    });
    expect(slider.value).toBe('30');

    // Subsequent mouse move with buttons === 1 should still be ignored since drag ended
    await act(async () => {
      const moveEvent = new Event('pointermove', { bubbles: true }) as Event & {
        pointerType: string;
        buttons: number;
        clientX: number;
      };
      moveEvent.pointerType = 'mouse';
      moveEvent.buttons = 1;
      moveEvent.clientX = 360;
      stage.dispatchEvent(moveEvent);
    });
    expect(slider.value).toBe('30');
  });

  it('renders side-by-side expiration notice for modified image with one expired side and never labels it Added/Deleted', async () => {
    const onRetry = vi.fn();

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/modified.png"
          fileStatus="M"
          viewStyle="unified"
          imageDiff={{
            old: { status: 'expired', message: 'Image snapshot blob has expired' },
            new: {
              status: 'ok',
              objectUrl: 'blob:mod-new',
              byteLength: 1024,
              mimeType: 'image/png',
            },
          }}
          isLoading={false}
          onRetry={onRetry}
        />,
      );
    });

    expect(container.textContent).toContain('Snapshot image expired');
    expect(container.textContent).toContain('Image snapshot blob has expired');
    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('After');
    expect(container.textContent).not.toContain('Added');
    expect(container.textContent).not.toContain('Deleted');
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('img[src="blob:mod-new"]')).not.toBeNull();
  });

  it('does not mislabel a modified image as Added or Deleted when one side is missing', async () => {
    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/mod-missing-old.png"
          fileStatus="M"
          viewStyle="split"
          imageDiff={{
            old: { status: 'missing' },
            new: {
              status: 'ok',
              objectUrl: 'blob:mod-new-ok',
              byteLength: 512,
              mimeType: 'image/png',
            },
          }}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('After');
    expect(container.textContent).not.toContain('Added');
    expect(container.textContent).not.toContain('Deleted');
    expect(container.querySelector('[data-testid="image-diff-pane-old"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="image-diff-pane-new"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <ImageDiffViewer
          filePath="assets/mod-missing-new.png"
          fileStatus="M"
          viewStyle="split"
          imageDiff={{
            old: {
              status: 'ok',
              objectUrl: 'blob:mod-old-ok',
              byteLength: 512,
              mimeType: 'image/png',
            },
            new: { status: 'missing' },
          }}
          isLoading={false}
          onRetry={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('After');
    expect(container.textContent).not.toContain('Added');
    expect(container.textContent).not.toContain('Deleted');
    expect(container.querySelector('[data-testid="image-diff-pane-old"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="image-diff-pane-new"]')).not.toBeNull();
  });
});
