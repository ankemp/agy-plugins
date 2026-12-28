const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const COARSE_POINTER_QUERY = '(pointer: coarse)';
const DEFAULT_SCROLL_FACTOR = -0.2;
const DEFAULT_POINTER_FACTOR = 0;
const DEFAULT_BASE_SCALE = 1;

interface ParallaxLayerEntry {
  element: HTMLElement;
  scrollFactor: number;
  pointerFactor: number;
  baseScale: number;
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

function getForcedProgress(win: Window): number | null {
  const raw = readQueryParam(win, 'p');
  if (raw === null) {
    return null;
  }
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return clamp(parsed, 0, 1);
}

function applyLayerTransform(
  entry: ParallaxLayerEntry,
  progress: number,
  pointerX: number,
  pointerY: number,
  stageHeight: number,
): void {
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
  }));

  const clearTransforms = (): void => {
    for (const layer of layers) {
      layer.element.style.transform = '';
    }
    for (const el of floatEls) {
      el.style.transform = '';
    }
  };

  let reducedMotion = isReducedMotionActive(win);
  let coarsePointer = isCoarsePointer(win);
  const forcedProgress = getForcedProgress(win);
  const disableSmoothing = readQueryParam(win, 'screenshot') === '1' || forcedProgress !== null;

  if (reducedMotion) {
    clearTransforms();
    return () => {};
  }

  let rafId = 0;
  let pointerTargetX = 0;
  let pointerTargetY = 0;
  let pointerCurrentX = 0;
  let pointerCurrentY = 0;
  let destroyed = false;

  const getProgress = (): number => {
    if (forcedProgress !== null) {
      return forcedProgress;
    }
    if (!stage) {
      return 0;
    }
    const stageHeight = Math.max(stage.offsetHeight || win.innerHeight || 720, 1);
    return clamp(win.scrollY / stageHeight, 0, 1.25);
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

    const progress = getProgress();
    const stageHeight = Math.max(stage?.offsetHeight || win.innerHeight || 720, 1);

    for (const layer of layers) {
      applyLayerTransform(layer, progress, pointerCurrentX, pointerCurrentY, stageHeight);
    }

    const viewportHeight = Math.max(win.innerHeight || 720, 1);
    for (const el of floatEls) {
      const rect = el.getBoundingClientRect();
      const centerOffset = (rect.top + rect.height * 0.5 - viewportHeight * 0.5) / viewportHeight;
      const shiftY = clamp(centerOffset * -10, -8, 8);
      el.style.transform = `translate3d(0, ${shiftY.toFixed(2)}px, 0)`;
    }

    const needsMoreLerp =
      !disableSmoothing &&
      (Math.abs(pointerTargetX - pointerCurrentX) > 0.002 ||
        Math.abs(pointerTargetY - pointerCurrentY) > 0.002);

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
    schedule();
  };

  const onResize = (): void => {
    coarsePointer = isCoarsePointer(win);
    if (coarsePointer) {
      pointerTargetX = 0;
      pointerTargetY = 0;
    }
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
      schedule();
    }
  };

  win.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('resize', onResize, { passive: true });
  win.addEventListener('pointermove', onPointerMove, { passive: true });
  win.document.addEventListener('pointerleave', onPointerLeave, { passive: true });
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
    win.document.removeEventListener('pointerleave', onPointerLeave);
    if (motionQuery && typeof motionQuery.removeEventListener === 'function') {
      motionQuery.removeEventListener('change', onMotionChange);
    }
  };
}
