import { afterEach, describe, expect, it, vi } from 'vitest';
import { initParallax } from './parallax';

function setupDom(): HTMLElement {
  document.body.innerHTML = `
    <div data-parallax-stage style="height: 600px;">
      <div data-parallax-layer data-parallax-scroll="0.12" data-parallax-pointer="-6" data-parallax-scale="1.1"></div>
      <div data-parallax-layer data-parallax-scroll="-0.3" data-parallax-pointer="14"></div>
    </div>
    <img data-parallax-float alt="" />
  `;
  const stage = document.querySelector<HTMLElement>('[data-parallax-stage]');
  if (!stage) {
    throw new Error('Expected [data-parallax-stage] element');
  }
  Object.defineProperty(stage, 'offsetHeight', { value: 600, configurable: true });
  return document.body;
}

describe('initParallax', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/');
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
    const originalMatchMedia = window.matchMedia;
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

    try {
      const cleanup = initParallax(root, window);
      const layers = root.querySelectorAll<HTMLElement>('[data-parallax-layer]');
      expect(layers[0].style.transform).toBe('');
      expect(() => cleanup()).not.toThrow();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
