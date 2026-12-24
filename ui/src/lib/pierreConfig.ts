import { createElement, type ReactNode } from 'react';
import {
  WorkerPoolContextProvider,
  type FileDiffOptions,
  type SelectedLineRange,
} from '@pierre/diffs/react';
import DiffsWorker from '@pierre/diffs/worker/worker.js?worker';
import type { CommentSide, DiffTheme, DiffViewStyle } from '../api/types';

/**
 * Verified `@pierre/diffs@1.7.3` architecture spike findings:
 *
 * 1. Highlighting & zero-WASM worker bundling:
 *    - `DEFAULT_HIGHLIGHTER` is `'shiki-js'` (JS regex engine via
 *      `shiki/engine/javascript`).
 *    - `@pierre/diffs/worker/worker.js` is bundled as an ES worker via Vite's
 *      `?worker` import with `worker: { format: 'es' }`.
 *    - Although `dist/worker/shiki-*.js` contains a branch referencing
 *      `import('shiki/wasm')`, `shiki@4.8.2` exports `shiki/wasm` from
 *      `@shikijs/engine-oniguruma/wasm-inlined` (pure JS, zero `.wasm` files
 *      emitted into `sidecars/review/dist/`). With
 *      `preferredHighlighter: 'shiki-js'`, `shiki-wasm` is never executed.
 *    - `worker-portable.js` embeds a 1.4 MB inlined WASM bundle unnecessarily,
 *      so we intentionally use `worker.js?worker`.
 *
 * 2. Annotation DOM mounting & styling (`renderAnnotation`):
 *    - `<diffs-container>` creates an open Shadow DOM (`attachShadow({ mode: 'open' })`).
 *    - `renderDiffChildren` renders each `lineAnnotations` entry as a
 *      **light-DOM** `<div slot="annotation-${side}-${lineNumber}">` child of
 *      `<diffs-container>`, projected into `[data-annotation-slot]` inside the
 *      Shadow DOM.
 *    - `[data-annotation-slot]` resets whitespace (`text-wrap-mode: wrap;
 *      word-break: normal; white-space-collapse: collapse`).
 *    - Because React annotation nodes remain in the document light DOM, normal
 *      CSS Modules and `:root` / `[data-theme="dark"]` CSS variables (`--ui-*`)
 *      style `CommentThread` directly — NO `unsafeCSS` injection or Shadow DOM
 *      piercing is needed.
 *
 * 3. Exact React / option signatures verified from `.d.ts`:
 *    - `WorkerPoolContextProvider`: `{ children, poolOptions: { workerFactory }, highlighterOptions: { theme, preferredHighlighter } }`
 *    - `PatchDiff<LAnnotation, Caret>`: `{ patch, options, lineAnnotations, selectedLines, renderAnnotation, disableWorkerPool, ... }`
 *    - `FileDiff<LAnnotation, Caret>`: `{ fileDiff, options, lineAnnotations, selectedLines, renderAnnotation, disableWorkerPool, ... }`
 *    - `options.enableLineSelection?: boolean`
 *    - `options.onLineSelectionEnd?: (range: SelectedLineRange | null) => void`
 *    - `SelectedLineRange`: `{ start: number; side?: 'deletions' | 'additions'; end: number; endSide?: 'deletions' | 'additions' }`
 *    - `DiffLineAnnotation<LAnnotation>`: `{ side: 'deletions' | 'additions'; lineNumber: number } & (LAnnotation extends undefined ? { metadata?: undefined } : { metadata: LAnnotation })`
 *    - Slot name format (`getLineAnnotationName.js`): `annotation-${side}-${lineNumber}`
 */
export const ANNOTATION_SLOT_MODE = 'light-dom-slot' as const;

export const DEFAULT_DIFF_THEMES = {
  light: 'pierre-light',
  dark: 'pierre-dark',
} as const;

export const DEFAULT_DIFF_LANGS = [
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'json',
  'css',
  'html',
  'markdown',
  'bash',
  'yaml',
  'toml',
  'sql',
  'python',
  'go',
  'rust',
] as const;

export function getAnnotationSlotName(
  side: CommentSide,
  lineNumber: number,
): string {
  return `annotation-${side}-${lineNumber}`;
}

export function buildBaseDiffOptions<
  LAnnotation = undefined,
  Caret = undefined,
>(
  theme: DiffTheme,
  viewStyle: DiffViewStyle,
  overrides?: Partial<FileDiffOptions<LAnnotation, Caret>>,
): FileDiffOptions<LAnnotation, Caret> {
  return {
    theme: DEFAULT_DIFF_THEMES,
    themeType: theme,
    diffStyle: viewStyle,
    diffIndicators: 'bars',
    hunkSeparators: 'line-info',
    overflow: 'scroll',
    preferredHighlighter: 'highlights',
    ...overrides,
  };
}

const POOL_OPTIONS = {
  workerFactory: () => new DiffsWorker(),
  poolSize: 1,
  mainThreadMaxCharacters: 50_000,
};

const HIGHLIGHTER_OPTIONS = {
  theme: DEFAULT_DIFF_THEMES,
  preferredHighlighter: 'highlights' as const,
};

export interface DiffWorkerProviderProps {
  children: ReactNode;
}

export function DiffWorkerProvider({ children }: DiffWorkerProviderProps) {
  return createElement(WorkerPoolContextProvider, {
    poolOptions: POOL_OPTIONS,
    highlighterOptions: HIGHLIGHTER_OPTIONS,
    children,
  });
}

export type { FileDiffOptions, SelectedLineRange };
