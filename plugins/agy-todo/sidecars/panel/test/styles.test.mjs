import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_CSS_PATH, TOKENS_CSS_PATH } from '@agy/sidecar-ui';

const __dirname = import.meta.dirname;
const SOURCE_STYLES_PATH = join(__dirname, '..', 'public', 'styles.css');
const BUILT_STYLES_PATH = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'dist',
  'plugins',
  'agy-todo',
  'sidecars',
  'panel',
  'public',
  'styles.css',
);

function readSourceStyles() {
  return readFileSync(SOURCE_STYLES_PATH, 'utf8');
}

function readStyles() {
  if (existsSync(BUILT_STYLES_PATH)) {
    return readFileSync(BUILT_STYLES_PATH, 'utf8');
  }
  return `${readFileSync(TOKENS_CSS_PATH, 'utf8')}\n${readFileSync(BASE_CSS_PATH, 'utf8')}\n${readSourceStyles()}`;
}

test('source styles.css delegates host tokens, dark-mode overrides, and shared base rules to @agy/sidecar-ui', () => {
  const sourceCss = readSourceStyles();

  assert.doesNotMatch(sourceCss, /--ui-bg\s*:/, 'source styles.css must not redefine --ui-bg');
  assert.doesNotMatch(sourceCss, /--ui-fg\s*:/, 'source styles.css must not redefine --ui-fg');
  assert.doesNotMatch(
    sourceCss,
    /--ui-hover\s*:/,
    'source styles.css must not redefine --ui-hover',
  );
  assert.doesNotMatch(
    sourceCss,
    /--ui-press\s*:/,
    'source styles.css must not redefine --ui-press',
  );
  assert.doesNotMatch(
    sourceCss,
    /:root\[data-theme="dark"\]/,
    'source styles.css must not redefine :root[data-theme="dark"]',
  );
  assert.doesNotMatch(
    sourceCss,
    /@media\s*\(prefers-color-scheme:\s*dark\)/,
    'source styles.css must not duplicate OS dark fallback',
  );
  assert.doesNotMatch(sourceCss, /--pad-x\s*:/, 'source styles.css must not redefine --pad-x');
  assert.doesNotMatch(sourceCss, /--col\s*:/, 'source styles.css must not redefine --col');
  assert.doesNotMatch(
    sourceCss,
    /^::-webkit-scrollbar/m,
    'source styles.css must not duplicate global scrollbar rules',
  );
  assert.doesNotMatch(
    sourceCss,
    /@keyframes\s+(ping|rise|shimmer)\b/,
    'source styles.css must not duplicate shared keyframes',
  );
  assert.doesNotMatch(
    sourceCss,
    /^\.skel\s*\{/m,
    'source styles.css must not duplicate .skel primitive',
  );
  assert.doesNotMatch(
    sourceCss,
    /\.select::after/,
    'source styles.css must not duplicate .select::after chevron',
  );
  assert.doesNotMatch(
    sourceCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
    'source styles.css must not duplicate global reduced-motion rule',
  );
});

test('styles.css binds all 20 AGY host tokens and avoids --destructive', () => {
  const css = readStyles();

  const requiredHostTokens = [
    '--background',
    '--foreground',
    '--card',
    '--card-foreground',
    '--card-border',
    '--border',
    '--primary',
    '--primary-foreground',
    '--secondary',
    '--secondary-foreground',
    '--muted',
    '--muted-foreground',
    '--accent',
    '--accent-foreground',
    '--error',
    '--placeholder',
    '--code-foreground',
    '--ring',
    '--font-family',
    '--editor-font-family',
  ];

  for (const token of requiredHostTokens) {
    assert.ok(css.includes(token), `Expected styles.css to bind host token ${token}`);
  }

  assert.ok(!css.includes('--destructive'), 'styles.css must use --error, not --destructive');
});

test('styles.css supports data-theme="dark" and scopes OS dark fallback to :root:not([data-theme="light"])', () => {
  const css = readStyles();

  assert.match(
    css,
    /:root\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark;/,
    'Expected :root[data-theme="dark"] with color-scheme: dark',
  );
  assert.match(
    css,
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)/,
    'Expected @media (prefers-color-scheme: dark) scoped to :root:not([data-theme="light"])',
  );
  assert.match(css, /--ui-success:\s*#63984f/, 'Expected light --ui-success hue');
  assert.match(css, /--ui-warning:\s*#9a7b0a/, 'Expected light --ui-warning hue');
  assert.match(css, /--ui-success:\s*#7aae66/, 'Expected dark --ui-success hue');
  assert.match(css, /--ui-warning:\s*#cab43e/, 'Expected dark --ui-warning hue');
});

test('styles.css overrides preload.js body font and configures Google Sans Flex variation axes', () => {
  const css = readStyles();

  assert.match(
    css,
    /font-family:\s*var\(--ui-font\)\s*!important;/,
    'Expected body font-family: var(--ui-font) !important',
  );
  assert.match(
    css,
    /font-variation-settings:\s*"ROND"\s*0,\s*"slnt"\s*0,\s*"wdth"\s*92/,
    'Expected body font-variation-settings',
  );
  assert.match(
    css,
    /font-variation-settings:\s*"ROND"\s*20,\s*"slnt"\s*0,\s*"wdth"\s*100/,
    'Expected heading font-variation-settings',
  );
  assert.match(css, /font-variant-ligatures:\s*no-contextual/, 'Expected no-contextual ligatures');
  assert.match(
    css,
    /font-variant-numeric:\s*tabular-nums/,
    'Expected tabular-nums on counts/sizes',
  );
});

test('styles.css defines centered 760px column, sticky header, skeleton/empty/toast states, controls, scrollbars, focus rings, and reduced motion', () => {
  const css = readStyles();

  assert.match(css, /--col:\s*760px;/, 'Expected 760px max column token');
  assert.match(
    css,
    /--inline:\s*max\(var\(--pad-x\),\s*calc\(\(100%\s*-\s*var\(--col\)\)\s*\/\s*2\)\);/,
    'Expected --inline centered gutter calculation',
  );

  const requiredSelectors = [
    '.app-shell',
    '.app-header',
    '.app-header.is-stuck',
    '.loading',
    '.skel',
    '.empty-state',
    '.empty-card',
    '.empty-icon',
    '.select',
    '.segmented',
    '.scope-tab',
    '.link-pill',
    '.todo-item',
    '.file-row',
    '.file-name',
    '.open-with-menu',
    '.notes-input',
    '.toast',
    ':focus-visible',
    '::-webkit-scrollbar',
    '@media (prefers-reduced-motion: reduce)',
  ];

  for (const sel of requiredSelectors) {
    assert.ok(css.includes(sel), `Expected styles.css to include ${sel}`);
  }

  assert.match(css, /position:\s*sticky;/, 'Expected sticky .app-header');
  assert.match(css, /@keyframes\s+shimmer\b/, 'Expected @keyframes shimmer for .skel');
  assert.match(css, /@keyframes\s+rise\b/, 'Expected @keyframes rise for .empty-card');
  assert.match(css, /scrollbar-width:\s*thin;/, 'Expected thin Hub scrollbar styling');
  assert.match(css, /var\(--ui-ring\)/, 'Expected :focus-visible ring using --ui-ring');
});

test('styles.css caps narrow-viewport selects at 140px, enforces header min-width: 0, and styles error recovery state', () => {
  const css = readStyles();

  assert.match(
    css,
    /@media\s*\(max-width:\s*420px\)\s*\{[^}]*\.select select,\s*\.workspace-select\s*\{[^}]*max-width:\s*140px;/,
    'Expected @media (max-width: 420px) select max-width: 140px',
  );
  assert.match(
    css,
    /\.app-header\s*\{[^}]*min-width:\s*0;/,
    'Expected min-width: 0 on .app-header',
  );
  assert.match(
    css,
    /\.project-identity\s*\{[^}]*min-width:\s*0;/,
    'Expected min-width: 0 on .project-identity',
  );
  assert.match(
    css,
    /\.select select,\s*\.workspace-select,\s*\.editor-select\s*\{[^}]*min-width:\s*0;/,
    'Expected min-width: 0 on .workspace-select',
  );
  assert.match(css, /\.error-state\s*\{/, 'Expected .error-state rule');
  assert.match(
    css,
    /\.error-card\s*\{[^}]*var\(--ui-card\)/,
    'Expected .error-card to use --ui-card',
  );
  assert.match(
    css,
    /\.error-icon-wrap\s*\{[^}]*var\(--ui-error\)/,
    'Expected .error-icon-wrap to use --ui-error',
  );
  assert.match(css, /\.error-retry-btn\s*\{/, 'Expected .error-retry-btn rule');
});

test('styles.css styles hybrid Markdown notes editor, Live Preview tokens, Source toggle, and 360px narrow wrapping', () => {
  const css = readStyles();

  const requiredNotesSelectors = [
    '.notes-mode-btn',
    '.notes-mode-btn[aria-pressed="true"]',
    '.notes-editor',
    '.notes-editor:focus-within',
    '.notes-editor.is-source',
    '.notes-editor.is-disabled',
    '.notes-editor.cm-mod-held .cm-md-link:hover',
    '.cm-md-h1',
    '.cm-md-h2',
    '.cm-md-h3',
    '.cm-md-h4',
    '.cm-md-h5',
    '.cm-md-h6',
    '.cm-md-strong',
    '.cm-md-em',
    '.cm-md-strike',
    '.cm-md-code',
    '.cm-md-syntax',
    '.cm-md-checkbox',
    '.cm-md-task-done',
    '.cm-md-bullet',
    '.cm-md-indent-guide',
    '.cm-md-list-num',
    '.cm-md-link',
    '.cm-md-link-url',
    '.cm-md-quote',
    '.cm-md-hr',
  ];

  for (const sel of requiredNotesSelectors) {
    assert.ok(css.includes(sel), `Expected styles.css to include ${sel}`);
  }

  assert.match(
    css,
    /\.notes-editor[\s\S]*min-height:\s*160px;/,
    'Expected min-height: 160px on .notes-editor',
  );
  assert.match(
    css,
    /\.notes-editor[\s\S]*min-width:\s*0;/,
    'Expected min-width: 0 on .notes-editor',
  );
  assert.match(
    css,
    /\.cm-editor\.cm-focused\s*\{[^}]*outline:\s*none;/,
    'Expected CM6 focused outline removal',
  );
  assert.match(
    css,
    /\.cm-scroller\s*\{[^}]*overflow:\s*visible;/,
    'Expected single outer scroll via .cm-scroller overflow: visible',
  );
  assert.match(
    css,
    /\.cm-content\s*\{[^}]*overflow-wrap:\s*anywhere;/,
    'Expected overflow-wrap: anywhere on .cm-content',
  );
  assert.match(
    css,
    /\.cm-content\s*\{[^}]*min-width:\s*0;/,
    'Expected min-width: 0 on .cm-content',
  );
  assert.match(
    css,
    /\.cm-md-checkbox[\s\S]*--ui-primary/,
    'Expected checkbox styling to use --ui-primary',
  );
  assert.match(
    css,
    /\.cm-md-checkbox[\s\S]*--ui-primary-fg/,
    'Expected checkbox styling to use --ui-primary-fg',
  );
  assert.match(
    css,
    /\.cm-md-code\s*\{[^}]*--ui-mono[\s\S]*--ui-fill[\s\S]*--ui-code-fg/,
    'Expected inline code styling with AGY mono/fill/code tokens',
  );
  assert.match(
    css,
    /\.cm-md-quote\s*\{[^}]*2px solid var\(--ui-line\)/,
    'Expected blockquote 2px solid var(--ui-line)',
  );
  assert.match(
    css,
    /\.cm-md-hr\s*\{[^}]*var\(--ui-line\)/,
    'Expected horizontal rule styling with var(--ui-line)',
  );
  assert.match(css, /--ui-line/, 'Expected indent guides/dividers to use var(--ui-line)');
});

test('styles.css styles Kanban full-bleed track, lanes, cards, drawer, modal, and List progressive disclosure', () => {
  const css = readStyles();

  const requiredKanbanSelectors = [
    '.todos-section.is-kanban',
    '.todos-board-track',
    '.kanban-lane',
    '.kanban-lane-header',
    '.kanban-lane-role',
    '.kanban-card',
    '.kanban-card-dragging',
    '.kanban-drop-target',
    '.kanban-drop-before',
    '.kanban-drop-after',
    '.kanban-jump-pills',
    '.kanban-jump-pill',
    '.kanban-lanes-drawer',
    '.kanban-modal-backdrop',
    '.kanban-modal',
    '.kanban-modal-header',
    '.kanban-modal-body',
    '.kanban-modal-footer',
    '.feed-empty',
    '.todo-details-toggle',
    '.todo-desc-preview',
    '.todo-inline-editor',
  ];

  for (const sel of requiredKanbanSelectors) {
    assert.ok(css.includes(sel), `Expected styles.css to include ${sel}`);
  }

  assert.match(
    css,
    /\.todos-section\.is-kanban\s*\{[^}]*padding:\s*12px\s+var\(--pad-x\);/,
    'Expected full-bleed breakout padding: 12px var(--pad-x) on .todos-section.is-kanban',
  );
  assert.match(
    css,
    /\.todos-section\.is-kanban\s+\.todos-header\s*\{[^}]*max-width:\s*var\(--col\);[^}]*margin-inline:\s*auto;/,
    'Expected .todos-section.is-kanban .todos-header to stay centered at var(--col)',
  );
  assert.match(
    css,
    /\.kanban-lanes-drawer\s*\{[^}]*max-width:\s*var\(--col\);[^}]*margin-inline:\s*auto;/,
    'Expected .kanban-lanes-drawer to stay centered at var(--col)',
  );
  assert.match(
    css,
    /\.kanban-jump-pills\s*\{[^}]*justify-content:\s*safe\s+center;/,
    'Expected safe-centered alignment on .kanban-jump-pills',
  );
  assert.match(
    css,
    /\.kanban-modal-backdrop\s*\{[^}]*z-index:\s*45;/,
    'Expected z-index: 45 on .kanban-modal-backdrop',
  );
  assert.match(
    css,
    /\.todos-board-track\s*\{[^}]*justify-content:\s*safe\s+center;/,
    'Expected safe-centered alignment on .todos-board-track',
  );
  assert.match(
    css,
    /\.todos-board-track\s*\{[^}]*overflow-x:\s*auto;/,
    'Expected horizontal scroll containment on .todos-board-track',
  );
});

test('styles.css defines loading caption, live/stale warning indicator, and export modal reusing modal primitives', () => {
  const css = readStyles();

  const requiredDriftSelectors = ['.loading-caption', '.live', '.live.stale', '.export-modal'];

  for (const sel of requiredDriftSelectors) {
    assert.ok(css.includes(sel), `Expected styles.css to include ${sel}`);
  }

  assert.match(
    css,
    /\.live\.stale\s*\{[^}]*var\(--ui-warning\)/,
    'Expected .live.stale to use var(--ui-warning)',
  );
  assert.match(css, /\.empty-card\s*\{/, 'Expected .empty-card selector to remain preserved');
});

test('styles.css places CM6 editor overrides after .notes-editor .cm-content and styles disabled buttons, active mode buttons, and todo description layout', () => {
  const css = readStyles();

  const cmContentIdx = css.indexOf('.notes-editor .cm-content');
  const kanbanModalEditorIdx = css.indexOf('.notes-editor.kanban-modal-editor');
  const todoInlineEditorIdx = css.indexOf('.notes-editor.todo-inline-desc-editor');
  assert.ok(cmContentIdx !== -1, 'Expected .notes-editor .cm-content rule');
  assert.ok(
    kanbanModalEditorIdx > cmContentIdx,
    'Expected .notes-editor.kanban-modal-editor after .notes-editor .cm-content',
  );
  assert.ok(
    todoInlineEditorIdx > cmContentIdx,
    'Expected .notes-editor.todo-inline-desc-editor after .notes-editor .cm-content',
  );

  assert.match(
    css,
    /\.notes-editor\.kanban-modal-editor:focus-within\s*\{[^}]*border-color:/,
    'Expected .notes-editor.kanban-modal-editor:focus-within focus border rule',
  );
  assert.match(
    css,
    /\.todo-desc-wrap\s*\{[^}]*flex-direction:\s*column;/,
    'Expected .todo-desc-wrap to use flex-direction: column',
  );
  assert.match(
    css,
    /\.todo-desc-row\s*\{[^}]*display:\s*flex;/,
    'Expected .todo-desc-row horizontal flex rule',
  );
  assert.match(css, /\.btn:disabled\s*\{/, 'Expected .btn:disabled rule');
  assert.match(css, /\.icon-btn:disabled\s*\{/, 'Expected .icon-btn:disabled rule');
  assert.match(
    css,
    /\.kanban-modal-mode-btn\[aria-pressed="true"\]/,
    'Expected .kanban-modal-mode-btn[aria-pressed="true"] rule',
  );
  assert.match(
    css,
    /\.todo-inline-mode-btn\[aria-pressed="true"\]/,
    'Expected .todo-inline-mode-btn[aria-pressed="true"] rule',
  );
});
