import { afterEach, describe, expect, it, vi } from 'vitest';
import { getForcedProgress, initParallax, markScreenshotReady } from './parallax';

function setupDom(): HTMLElement {
  document.body.innerHTML = `
    <div data-parallax-stage style="height: 600px;">
      <div data-parallax-layer data-parallax-scroll="0.12" data-parallax-pointer="-6" data-parallax-scale="1.1"></div>
      <div data-parallax-layer data-parallax-scroll="-0.3" data-parallax-pointer="14"></div>
    </div>
    <div class="plugin-heading-lockup">
      <img data-parallax-float alt="" />
    </div>
  `;
  const stage = document.querySelector<HTMLElement>('[data-parallax-stage]');
  if (!stage) {
    throw new Error('Expected [data-parallax-stage] element');
  }
  Object.defineProperty(stage, 'offsetHeight', { value: 600, configurable: true });
  return document.body;
}

function mockRaf(): { flush: (times?: number) => void; pending: () => number } {
  const queue: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
    queue.push(cb);
    return queue.length;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
    queue.length = 0;
  });
  return {
    flush: (times = 1) => {
      for (let i = 0; i < times; i += 1) {
        const batch = queue.splice(0, queue.length);
        for (const cb of batch) {
          cb(performance.now());
        }
      }
    },
    pending: () => queue.length,
  };
}

describe('getForcedProgress', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('returns null on missing, empty, or non-finite ?p=', () => {
    expect(getForcedProgress(window)).toBeNull();

    window.history.replaceState({}, '', '/?p=');
    expect(getForcedProgress(window)).toBeNull();

    window.history.replaceState({}, '', '/?p=NaN');
    expect(getForcedProgress(window)).toBeNull();

    window.history.replaceState({}, '', '/?p=abc');
    expect(getForcedProgress(window)).toBeNull();

    window.history.replaceState({}, '', '/?p=Infinity');
    expect(getForcedProgress(window)).toBeNull();
  });

  it('clamps finite numeric ?p= values into [0, 1]', () => {
    window.history.replaceState({}, '', '/?p=-0.4');
    expect(getForcedProgress(window)).toBe(0);

    window.history.replaceState({}, '', '/?p=0.35');
    expect(getForcedProgress(window)).toBe(0.35);

    window.history.replaceState({}, '', '/?p=1.8');
    expect(getForcedProgress(window)).toBe(1);
  });
});

describe('markScreenshotReady', () => {
  afterEach(() => {
    document.body.id = '';
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('waits for fonts.ready, eager image load, and 2 rAF ticks before setting body.id', async () => {
    document.body.innerHTML = `
      <img id="eager-img" src="logo.png" alt="" />
      <img id="lazy-img" loading="lazy" src="below.png" alt="" />
    `;
    const eagerImg = document.getElementById('eager-img');
    if (!eagerImg) {
      throw new Error('Expected eager image');
    }
    Object.defineProperty(eagerImg, 'complete', { value: false, configurable: true });

    const lazyImg = document.getElementById('lazy-img');
    if (!lazyImg) {
      throw new Error('Expected lazy image');
    }
    Object.defineProperty(lazyImg, 'complete', { value: false, configurable: true });

    let resolveFonts: (() => void) | undefined;
    const fontsReady = new Promise<void>((resolve) => {
      resolveFonts = resolve;
    });
    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', {
      value: { ready: fontsReady },
      configurable: true,
    });

    const raf = mockRaf();

    try {
      let finished = false;
      const promise = markScreenshotReady(document, window).then(() => {
        finished = true;
      });

      await Promise.resolve();
      expect(document.body.id).toBe('');
      expect(finished).toBe(false);

      resolveFonts?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(document.body.id).toBe('');

      eagerImg.dispatchEvent(new Event('load'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(document.body.id).toBe('');
      expect(raf.pending()).toBe(1);

      raf.flush(1);
      expect(document.body.id).toBe('');
      expect(raf.pending()).toBe(1);

      raf.flush(1);
      await promise;
      expect(finished).toBe(true);
      expect(document.body.id).toBe('screenshot-ready');
    } finally {
      if (originalFonts) {
        Object.defineProperty(document, 'fonts', originalFonts);
      } else {
        Reflect.deleteProperty(document, 'fonts');
      }
    }
  });
});

describe('initParallax', () => {
  const originalInnerWidth = window.innerWidth;
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    window.history.replaceState({}, '', '/');
    Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true });
    window.matchMedia = originalMatchMedia;
    vi.restoreAllMocks();
  });

  it('applies deterministic transforms for ?p= query progress', () => {
    window.history.replaceState({}, '', '/?p=0.5&screenshot=1');
    const root = setupDom();
    const cleanup = initParallax(root, window);

    const layers = root.querySelectorAll<HTMLElement>('[data-parallax-layer]');
    expect(layers[0].style.transform).toContain('translate3d(0.00px, 36.00px, 0) scale(1.1)');
    expect(layers[1].style.transform).toContain('translate3d(0.00px, -90.00px, 0)');

    cleanup();
  });

  it('clears transforms and disables motion when ?reducedMotion=1 is set', () => {
    window.history.replaceState({}, '', '/?p=0.5&reducedMotion=1');
    const root = setupDom();
    const cleanup = initParallax(root, window);

    const layers = root.querySelectorAll<HTMLElement>('[data-parallax-layer]');
    expect(layers[0].style.transform).toBe('');
    expect(layers[1].style.transform).toBe('');

    cleanup();
  });

  it('honors prefers-reduced-motion media query and cleans up listeners safely', () => {
    window.history.replaceState({}, '', '/?p=0.5');
    const root = setupDom();
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    const cleanup = initParallax(root, window);
    const layers = root.querySelectorAll<HTMLElement>('[data-parallax-layer]');
    expect(layers[0].style.transform).toBe('');
    expect(() => cleanup()).not.toThrow();
  });

  it('activates parallax when prefers-reduced-motion changes from true to false at runtime', () => {
    window.history.replaceState({}, '', '/?p=0.5');
    const root = setupDom();
    let motionListener: ((event: MediaQueryListEvent) => void) | null = null;

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: vi.fn((_type: string, cb: (event: MediaQueryListEvent) => void) => {
        if (query.includes('prefers-reduced-motion')) {
          motionListener = cb;
        }
      }),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    const cleanup = initParallax(root, window);
    const layers = root.querySelectorAll<HTMLElement>('[data-parallax-layer]');
    expect(layers[0].style.transform).toBe('');
    expect(motionListener).not.toBeNull();

    if (motionListener) {
      (motionListener as (event: MediaQueryListEvent) => void)({
        matches: false,
      } as MediaQueryListEvent);
    }

    expect(layers[0].style.transform).toContain('translate3d(0.00px, 36.00px, 0) scale(1.1)');
    expect(layers[1].style.transform).toContain('translate3d(0.00px, -90.00px, 0)');

    cleanup();
  });

  it('resets pointer offsets on documentElement pointerleave and window blur', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    const raf = mockRaf();
    const root = setupDom();
    const cleanup = initParallax(root, window);
    const layer = root.querySelectorAll<HTMLElement>('[data-parallax-layer]')[1];
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });

    const moveEvent = new Event('pointermove');
    Object.defineProperty(moveEvent, 'clientX', { value: 1200 });
    Object.defineProperty(moveEvent, 'clientY', { value: 400 });
    window.dispatchEvent(moveEvent);
    raf.flush(1);
    expect(layer.style.transform).not.toContain('translate3d(0.00px,');

    document.documentElement.dispatchEvent(new Event('pointerleave'));
    raf.flush(120);
    expect(layer.style.transform).toContain('translate3d(0.00px, 0.00px, 0)');

    window.dispatchEvent(moveEvent);
    raf.flush(1);
    expect(layer.style.transform).not.toContain('translate3d(0.00px,');

    window.dispatchEvent(new Event('blur'));
    raf.flush(120);
    expect(layer.style.transform).toContain('translate3d(0.00px, 0.00px, 0)');

    cleanup();
  });

  it('does not call getBoundingClientRect on float elements or their parents during pointermove', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    const raf = mockRaf();
    const root = setupDom();
    const floatEl = root.querySelector<HTMLElement>('[data-parallax-float]');
    const parentEl = floatEl?.parentElement;
    if (!floatEl || !parentEl) {
      throw new Error('Expected float element and parent');
    }

    const floatRectSpy = vi.spyOn(floatEl, 'getBoundingClientRect').mockReturnValue({
      top: 200,
      height: 100,
      left: 0,
      right: 100,
      bottom: 300,
      width: 100,
      x: 0,
      y: 200,
      toJSON: () => ({}),
    });
    const parentRectSpy = vi.spyOn(parentEl, 'getBoundingClientRect').mockReturnValue({
      top: 200,
      height: 100,
      left: 0,
      right: 100,
      bottom: 300,
      width: 100,
      x: 0,
      y: 200,
      toJSON: () => ({}),
    });

    const cleanup = initParallax(root, window);
    expect(parentRectSpy).toHaveBeenCalledTimes(1);
    expect(floatRectSpy).not.toHaveBeenCalled();

    parentRectSpy.mockClear();
    floatRectSpy.mockClear();

    const moveEvent = new Event('pointermove');
    Object.defineProperty(moveEvent, 'clientX', { value: 900 });
    Object.defineProperty(moveEvent, 'clientY', { value: 250 });
    window.dispatchEvent(moveEvent);
    raf.flush(5);

    expect(parentRectSpy).not.toHaveBeenCalled();
    expect(floatRectSpy).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('scroll'));
    raf.flush(1);
    expect(parentRectSpy).toHaveBeenCalledTimes(1);
    expect(floatRectSpy).not.toHaveBeenCalled();

    cleanup();
  });

  it('resets cached pointer offsets on pageshow when persisted is true', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    const raf = mockRaf();
    const root = setupDom();
    const cleanup = initParallax(root, window);
    const layer = root.querySelectorAll<HTMLElement>('[data-parallax-layer]')[1];

    const moveEvent = new Event('pointermove');
    Object.defineProperty(moveEvent, 'clientX', { value: 1200 });
    Object.defineProperty(moveEvent, 'clientY', { value: 400 });
    window.dispatchEvent(moveEvent);
    raf.flush(10);
    expect(layer.style.transform).not.toContain('translate3d(0.00px,');

    const pageShowEvent = new Event('pageshow');
    Object.defineProperty(pageShowEvent, 'persisted', { value: true });
    window.dispatchEvent(pageShowEvent);
    raf.flush(1);
    expect(layer.style.transform).toContain('translate3d(0.00px, 0.00px, 0)');

    cleanup();
  });

  it('clears and skips scroll transforms for .hero-kit layers on narrow mobile viewports', () => {
    window.history.replaceState({}, '', '/?p=0.5&screenshot=1');
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    document.body.innerHTML = `
      <div data-parallax-stage style="height: 600px;">
        <div class="hero-kit">
          <div id="kit-layer" data-parallax-layer data-parallax-scroll="-0.3" data-parallax-pointer="14"></div>
        </div>
        <div id="bg-layer" data-parallax-layer data-parallax-scroll="0.12" data-parallax-scale="1.1"></div>
      </div>
    `;
    const stage = document.querySelector<HTMLElement>('[data-parallax-stage]');
    if (!stage) {
      throw new Error('Expected stage');
    }
    Object.defineProperty(stage, 'offsetHeight', { value: 600, configurable: true });

    const cleanup = initParallax(document.body, window);
    const kitLayer = document.getElementById('kit-layer');
    const bgLayer = document.getElementById('bg-layer');
    expect(kitLayer?.style.transform).toBe('');
    expect(bgLayer?.style.transform).toContain('translate3d(0.00px, 36.00px, 0) scale(1.1)');

    cleanup();
  });
});
