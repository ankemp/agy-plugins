const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const COARSE_POINTER_QUERY = '(pointer: coarse)';
const DEFAULT_SCROLL_FACTOR = -0.2;
const DEFAULT_POINTER_FACTOR = 0;
const DEFAULT_BASE_SCALE = 1;
const MOBILE_HERO_BREAKPOINT = 820;
const IMAGE_READY_TIMEOUT_MS = 5000;

interface ParallaxLayerEntry {
  element: HTMLElement;
  scrollFactor: number;
  pointerFactor: number;
  baseScale: number;
  inHeroKit: boolean;
}

function parseNumericAttr(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function readQueryParam(win: Window, name: string): string | null {
  try {
    return new URLSearchParams(win.location.search).get(name);
  } catch {
    return null;
  }
}

function isReducedMotionActive(win: Window): boolean {
  if (readQueryParam(win, 'reducedMotion') === '1') {
    return true;
  }
  if (typeof win.matchMedia === 'function') {
    return win.matchMedia(REDUCED_MOTION_QUERY).matches;
  }
  return false;
}

function isCoarsePointer(win: Window): boolean {
  if (typeof win.matchMedia !== 'function') {
    return false;
  }
  return win.matchMedia(COARSE_POINTER_QUERY).matches;
}

export function getForcedProgress(win: Window = window): number | null {
  const raw = readQueryParam(win, 'p');
  if (raw === null || raw.trim() === '') {
    return null;
  }
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return clamp(parsed, 0, 1);
}

function waitForImage(img: HTMLImageElement, win: Window): Promise<void> {
  if (img.complete) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      win.clearTimeout(timerId);
      img.removeEventListener('load', finish);
      img.removeEventListener('error', finish);
      resolve();
    };
    const timerId = win.setTimeout(finish, IMAGE_READY_TIMEOUT_MS);
    img.addEventListener('load', finish, { once: true });
    img.addEventListener('error', finish, { once: true });
  });
}

export async function markScreenshotReady(doc: Document, win: Window = window): Promise<void> {
  if (doc.fonts?.ready) {
    await doc.fonts.ready;
  }

  const eagerImages = Array.from(doc.querySelectorAll('img')).filter(
    (img) => img.getAttribute('loading') !== 'lazy',
  );
  if (eagerImages.length > 0) {
    await Promise.all(eagerImages.map((img) => waitForImage(img, win)));
  }

  await new Promise<void>((resolve) => {
    win.requestAnimationFrame(() => {
      win.requestAnimationFrame(() => resolve());
    });
  });

  if (doc.body) {
    doc.body.id = 'screenshot-ready';
  }
}

function applyLayerTransform(
  entry: ParallaxLayerEntry,
  progress: number,
  pointerX: number,
  pointerY: number,
  stageHeight: number,
  isMobileHero: boolean,
): void {
  if (isMobileHero && entry.inHeroKit) {
    entry.element.style.transform = '';
    return;
  }
  const yScroll = progress * stageHeight * entry.scrollFactor;
  const xPointer = pointerX * entry.pointerFactor;
  const yPointer = pointerY * entry.pointerFactor * 0.65;
  const scale = entry.baseScale !== 1 ? ` scale(${entry.baseScale})` : '';
  entry.element.style.transform = `translate3d(${xPointer.toFixed(2)}px, ${(yScroll + yPointer).toFixed(2)}px, 0)${scale}`;
}

export function initParallax(root: ParentNode, win: Window = window): () => void {
  const stage = root.querySelector<HTMLElement>('[data-parallax-stage]');
  const layerEls = Array.from(root.querySelectorAll<HTMLElement>('[data-parallax-layer]'));
  const floatEls = Array.from(root.querySelectorAll<HTMLElement>('[data-parallax-float]'));

  if (!stage && floatEls.length === 0) {
    return () => {};
  }

  const layers: ParallaxLayerEntry[] = layerEls.map((element) => ({
    element,
    scrollFactor: parseNumericAttr(element.dataset.parallaxScroll, DEFAULT_SCROLL_FACTOR),
    pointerFactor: parseNumericAttr(element.dataset.parallaxPointer, DEFAULT_POINTER_FACTOR),
    baseScale: parseNumericAttr(element.dataset.parallaxScale, DEFAULT_BASE_SCALE),
    inHeroKit: element.closest('.hero-kit') !== null,
  }));

  let rafId = 0;
  let pointerTargetX = 0;
  let pointerTargetY = 0;
  let pointerCurrentX = 0;
  let pointerCurrentY = 0;
  let scrollDirty = true;
  let lastHeroProgress = -1;
  let destroyed = false;

  const clearTransforms = (): void => {
    for (const layer of layers) {
      layer.element.style.transform = '';
    }
    for (const el of floatEls) {
      el.style.transform = '';
    }
    lastHeroProgress = -1;
  };

  let reducedMotion = isReducedMotionActive(win);
  let coarsePointer = isCoarsePointer(win);
  const forcedProgress = getForcedProgress(win);
  const disableSmoothing = readQueryParam(win, 'screenshot') === '1' || forcedProgress !== null;

  const getStageHeight = (): number => Math.max(stage?.offsetHeight || win.innerHeight || 720, 1);

  const getProgress = (): number => {
    if (forcedProgress !== null) {
      return forcedProgress;
    }
    if (!stage) {
      return 0;
    }
    return clamp(win.scrollY / getStageHeight(), 0, 1.25);
  };

  const renderFrame = (): void => {
    rafId = 0;
    if (destroyed || reducedMotion) {
      clearTransforms();
      return;
    }

    const lerp = disableSmoothing || coarsePointer ? 1 : 0.14;
    pointerCurrentX += (pointerTargetX - pointerCurrentX) * lerp;
    pointerCurrentY += (pointerTargetY - pointerCurrentY) * lerp;

    const needsMoreLerp =
      !disableSmoothing &&
      (Math.abs(pointerTargetX - pointerCurrentX) > 0.002 ||
        Math.abs(pointerTargetY - pointerCurrentY) > 0.002);

    if (!needsMoreLerp) {
      pointerCurrentX = pointerTargetX;
      pointerCurrentY = pointerTargetY;
    }

    const progress = getProgress();
    const skipHeroLayers = progress >= 1.25 && lastHeroProgress >= 1.25;
    if (!skipHeroLayers) {
      const stageHeight = getStageHeight();
      const isMobileHero = win.innerWidth <= MOBILE_HERO_BREAKPOINT;
      for (const layer of layers) {
        applyLayerTransform(
          layer,
          progress,
          pointerCurrentX,
          pointerCurrentY,
          stageHeight,
          isMobileHero,
        );
      }
      lastHeroProgress = progress;
    }

    if (scrollDirty) {
      const viewportHeight = Math.max(win.innerHeight || 720, 1);
      // Read pass: measure untransformed parent bounds before any transform writes.
      const shifts = floatEls.map((el) => {
        const rect = (el.parentElement ?? el).getBoundingClientRect();
        const centerOffset = (rect.top + rect.height * 0.5 - viewportHeight * 0.5) / viewportHeight;
        return clamp(centerOffset * -10, -8, 8);
      });
      // Write pass: apply all float transforms together.
      for (let i = 0; i < floatEls.length; i += 1) {
        floatEls[i].style.transform = `translate3d(0, ${shifts[i].toFixed(2)}px, 0)`;
      }
      scrollDirty = false;
    }

    if (needsMoreLerp) {
      rafId = win.requestAnimationFrame(renderFrame);
    }
  };

  const schedule = (): void => {
    if (destroyed || reducedMotion || rafId !== 0) {
      return;
    }
    if (disableSmoothing) {
      renderFrame();
      return;
    }
    rafId = win.requestAnimationFrame(renderFrame);
  };

  const onScroll = (): void => {
    scrollDirty = true;
    schedule();
  };

  const onResize = (): void => {
    coarsePointer = isCoarsePointer(win);
    if (coarsePointer) {
      pointerTargetX = 0;
      pointerTargetY = 0;
    }
    scrollDirty = true;
    lastHeroProgress = -1;
    schedule();
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (coarsePointer || forcedProgress !== null) {
      return;
    }
    const vw = Math.max(win.innerWidth || 1, 1);
    const vh = Math.max(win.innerHeight || 1, 1);
    pointerTargetX = clamp((event.clientX / vw - 0.5) * 2, -1, 1);
    pointerTargetY = clamp((event.clientY / vh - 0.5) * 2, -1, 1);
    schedule();
  };

  const onPointerLeave = (): void => {
    pointerTargetX = 0;
    pointerTargetY = 0;
    schedule();
  };

  const onPageShow = (event: Event): void => {
    if ((event as PageTransitionEvent).persisted) {
      pointerTargetX = 0;
      pointerTargetY = 0;
      pointerCurrentX = 0;
      pointerCurrentY = 0;
      scrollDirty = true;
      lastHeroProgress = -1;
      schedule();
    }
  };

  const motionQuery =
    typeof win.matchMedia === 'function' ? win.matchMedia(REDUCED_MOTION_QUERY) : null;
  const onMotionChange = (event: MediaQueryListEvent): void => {
    reducedMotion = event.matches || readQueryParam(win, 'reducedMotion') === '1';
    if (reducedMotion) {
      if (rafId !== 0) {
        win.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      clearTransforms();
    } else {
      scrollDirty = true;
      lastHeroProgress = -1;
      schedule();
    }
  };

  const docEl = win.document.documentElement;
  win.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('resize', onResize, { passive: true });
  win.addEventListener('pointermove', onPointerMove, { passive: true });
  docEl.addEventListener('pointerleave', onPointerLeave, { passive: true });
  win.addEventListener('blur', onPointerLeave);
  win.addEventListener('pageshow', onPageShow);
  if (motionQuery && typeof motionQuery.addEventListener === 'function') {
    motionQuery.addEventListener('change', onMotionChange);
  }

  renderFrame();

  return () => {
    destroyed = true;
    if (rafId !== 0) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    win.removeEventListener('scroll', onScroll);
    win.removeEventListener('resize', onResize);
    win.removeEventListener('pointermove', onPointerMove);
    docEl.removeEventListener('pointerleave', onPointerLeave);
    win.removeEventListener('blur', onPointerLeave);
    win.removeEventListener('pageshow', onPageShow);
    if (motionQuery && typeof motionQuery.removeEventListener === 'function') {
      motionQuery.removeEventListener('change', onMotionChange);
    }
  };
}
