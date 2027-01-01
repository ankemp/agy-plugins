import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeThemeFromColor } from '@agy/sidecar-ui';

import vm from 'node:vm';
import * as boardSchema from '../board-schema.mjs';

const panelDir = join(import.meta.dirname, '..');
const publicDir = join(panelDir, 'public');
const builtSidecarUiPath = join(
  panelDir,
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
  'vendor',
  'sidecar-ui.js',
);

const loadHelpers = vm.runInThisContext(
  `(function (window, globalThis) {\n${readFileSync(join(publicDir, 'helpers.js'), 'utf8')}\nreturn window.AGYTodoHelpers;\n})`,
  { filename: 'public/helpers.js' },
);
const helpersTarget = { AGYTodoBoardSchema: boardSchema };
const {
  escapeHtml,
  partitionTodos,
  formatMarkdown,
  createNotesAutosaver,
  extractWorkspaceUrisFromMetadata,
  formatAttachMention,
  formatFileSize,
  normalizeNewMarkdownFilename,
  arrayBufferToBase64,
  shouldApplyNotesRefresh,
  haveFilesListChanged,
  scratchpadRenderSignature,
  filePathToUri,
} = loadHelpers(helpersTarget, helpersTarget);

test('escapeHtml neutralizes HTML tags and attribute quotes', () => {
  const payload = `<img src=x onerror="alert('xss')">&`;
  const escaped = escapeHtml(payload);

  assert.equal(escaped.includes('<'), false);
  assert.equal(escaped.includes('>'), false);
  assert.equal(escaped.includes('"'), false);
  assert.equal(escaped.includes("'"), false);
  assert.equal(escaped, '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
});

test('partitionTodos separates open and done todos while preserving relative order', () => {
  const todos = [
    { id: '1', text: 'First open', done: false },
    { id: '2', text: 'First done', done: true },
    { id: '3', text: 'Second open', done: false },
    { id: '4', text: 'Second done', done: true },
    { id: '5', text: 'Third open', done: false },
  ];

  const { open, done } = partitionTodos(todos);
  assert.deepEqual(
    open.map((t) => t.id),
    ['1', '3', '5'],
  );
  assert.deepEqual(
    done.map((t) => t.id),
    ['2', '4'],
  );

  assert.deepEqual(partitionTodos([]), { open: [], done: [] });
});

test('formatMarkdown formats project heading, links, todos, and notes deterministically', () => {
  const scratchpad = {
    displayName: 'my-api-service',
    links: [
      { id: 'l1', label: 'Staging', url: 'https://staging.example.com' },
      { id: 'l2', label: 'Runbook', url: 'https://docs.example.com/runbook' },
    ],
    todos: [
      { id: 't1', text: 'Verify Redis TLS', done: false },
      { id: 't2', text: 'Rotate staging key', done: true },
    ],
    notes: 'Check connection pool limits\nbefore deploy.',
  };

  const md = formatMarkdown(scratchpad);
  assert.equal(
    md,
    [
      '# my-api-service',
      '',
      '## Links',
      '- [Staging](https://staging.example.com)',
      '- [Runbook](https://docs.example.com/runbook)',
      '',
      '## Todos',
      '- [ ] Verify Redis TLS',
      '- [x] Rotate staging key',
      '',
      '## Notes',
      'Check connection pool limits',
      'before deploy.',
      '',
    ].join('\n'),
  );
});

test('createNotesAutosaver debounces rapid edits and flushes pending notes to original workspace', async () => {
  const calls = [];
  const saveFn = async (workspaceUri, notes) => {
    calls.push({ workspaceUri, notes });
  };

  const autosaver = createNotesAutosaver({ saveFn, delayMs: 30 });

  // Rapid edits on proj-a coalesce into a single save after delayMs.
  autosaver.schedule('file:///proj-a', 'draft 1');
  autosaver.schedule('file:///proj-a', 'draft 2');
  assert.equal(autosaver.hasPending(), true);
  assert.equal(calls.length, 0);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(autosaver.hasPending(), false);
  assert.deepEqual(calls, [{ workspaceUri: 'file:///proj-a', notes: 'draft 2' }]);

  // Pending edit on proj-a flushes immediately on explicit flush().
  autosaver.schedule('file:///proj-a', 'note A');
  assert.equal(autosaver.hasPending(), true);
  await autosaver.flush();
  assert.equal(autosaver.hasPending(), false);
  assert.deepEqual(calls, [
    { workspaceUri: 'file:///proj-a', notes: 'draft 2' },
    { workspaceUri: 'file:///proj-a', notes: 'note A' },
  ]);

  // Scheduling a different workspace while previous workspace is pending flushes previous first.
  autosaver.schedule('file:///proj-a', 'unsaved A2');
  autosaver.schedule('file:///proj-b', 'note B');
  // Flush synchronously or immediately triggers save of proj-a before proj-b settles.
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(calls, [
    { workspaceUri: 'file:///proj-a', notes: 'draft 2' },
    { workspaceUri: 'file:///proj-a', notes: 'note A' },
    { workspaceUri: 'file:///proj-a', notes: 'unsaved A2' },
    { workspaceUri: 'file:///proj-b', notes: 'note B' },
  ]);
});

test('public/index.html loads preload, styles, classic helpers/app scripts, and required UI landmarks', () => {
  const html = readFileSync(join(publicDir, 'index.html'), 'utf8');

  assert.match(html, /<script\s+src="\/preload\.js"><\/script>/);
  assert.match(html, /<head>[\s\S]*?<script\s+src="\/preload\.js"><\/script>/);
  const headHtml = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
  assert.equal(
    headHtml.indexOf('<script '),
    headHtml.indexOf('<script src="/preload.js"></script>'),
  );

  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/styles\.css"\s*\/?>/);
  assert.match(html, /<script\s+src="\/vendor\/sidecar-ui\.js"><\/script>/);
  assert.match(html, /<script\s+src="\/vendor\/cm6-bundle\.js"><\/script>/);
  assert.match(html, /<script\s+src="\/vendor\/board-schema\.js"><\/script>/);
  assert.match(html, /<script\s+src="\/helpers\.js"><\/script>/);
  assert.match(html, /<script\s+src="\/notes-editor\.js"><\/script>/);
  assert.match(html, /<script\s+src="\/app\.js"><\/script>/);
  assert.doesNotMatch(html, /type="module"/);

  const preloadIdx = html.indexOf('<script src="/preload.js"></script>');
  const sidecarUiIdx = html.indexOf('<script src="/vendor/sidecar-ui.js"></script>');
  const cmIdx = html.indexOf('<script src="/vendor/cm6-bundle.js"></script>');
  const boardSchemaIdx = html.indexOf('<script src="/vendor/board-schema.js"></script>');
  const helpersIdx = html.indexOf('<script src="/helpers.js"></script>');
  const notesEdIdx = html.indexOf('<script src="/notes-editor.js"></script>');
  const appIdx = html.indexOf('<script src="/app.js"></script>');
  assert.ok(
    preloadIdx !== -1 &&
      sidecarUiIdx !== -1 &&
      cmIdx !== -1 &&
      boardSchemaIdx !== -1 &&
      helpersIdx !== -1 &&
      notesEdIdx !== -1 &&
      appIdx !== -1,
  );
  assert.ok(
    preloadIdx < sidecarUiIdx &&
      sidecarUiIdx < cmIdx &&
      cmIdx < boardSchemaIdx &&
      boardSchemaIdx < helpersIdx &&
      helpersIdx < notesEdIdx &&
      notesEdIdx < appIdx,
    'Classic scripts must load in dependency order after preload.js and before app.js',
  );

  // Required landmarks and controls
  assert.match(html, /id="empty-state"/);
  assert.match(html, /<header\b/);
  assert.match(html, /Export \.md/);
  assert.match(html, /\+ Link/);
  assert.match(html, /id="links-section"/);
  assert.match(html, /id="todos-section"/);
  assert.match(html, /id="notes-section"/);
  assert.match(html, /id="notes-mode-btn"[^>]*aria-pressed="false"/);
  assert.match(html, /<div\b[^>]*id="notes-editor"[^>]*\bhidden\b/);
  assert.match(html, /<textarea\b[^>]*id="notes-input"/);

  const notesSectionStart = html.indexOf('id="notes-section"');
  const notesSectionEnd = html.indexOf('</section>', notesSectionStart);
  const notesSectionHtml = html.slice(notesSectionStart, notesSectionEnd);
  assert.ok(notesSectionHtml.includes('id="notes-mode-btn"'));
  assert.ok(notesSectionHtml.includes('id="notes-editor"'));
  assert.ok(notesSectionHtml.includes('id="notes-input"'));
});

test('extractWorkspaceUrisFromMetadata extracts and deduplicates workspace URIs', () => {
  assert.deepEqual(
    extractWorkspaceUrisFromMetadata({
      response: {
        conversationMetadata: {
          metadata: {
            workspaceUris: ['file:///Users/akemp/Workspace/agy-todo'],
            workspaces: [
              { workspaceFolderAbsoluteUri: 'file:///Users/akemp/Workspace/agy-todo' },
              { workspaceFolderAbsoluteUri: 'file:///Users/akemp/Workspace/ledger' },
            ],
          },
        },
      },
    }),
    ['file:///Users/akemp/Workspace/agy-todo', 'file:///Users/akemp/Workspace/ledger'],
  );

  assert.deepEqual(
    extractWorkspaceUrisFromMetadata({
      response: {
        conversation_metadata: {
          metadata: {
            workspaces: [{ git_root_absolute_uri: 'file:///tmp/repo' }],
          },
        },
      },
    }),
    ['file:///tmp/repo'],
  );

  assert.deepEqual(extractWorkspaceUrisFromMetadata(null), []);
});

test('formatAttachMention formats @path mentions and quotes paths containing whitespace', () => {
  assert.equal(formatAttachMention('/tmp/data/plan.md'), '@/tmp/data/plan.md');
  assert.equal(
    formatAttachMention('/Users/my user/data/plan.md'),
    '@"/Users/my user/data/plan.md"',
  );
  assert.equal(formatAttachMention(''), '');
  assert.equal(formatAttachMention('   '), '');
  assert.equal(formatAttachMention(null), '');
});

test('formatFileSize formats bytes, KB, and MB cleanly', () => {
  assert.equal(formatFileSize(0), '0 B');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(1536), '1.5 KB');
  assert.equal(formatFileSize(2 * 1024 * 1024), '2.0 MB');
  assert.equal(formatFileSize(-1), '0 B');
  assert.equal(formatFileSize(NaN), '0 B');
});

test('normalizeNewMarkdownFilename defaults to .md when no extension is given', () => {
  assert.equal(normalizeNewMarkdownFilename('notes'), 'notes.md');
  assert.equal(normalizeNewMarkdownFilename('  notes  '), 'notes.md');
  assert.equal(normalizeNewMarkdownFilename('spec.md'), 'spec.md');
  assert.equal(normalizeNewMarkdownFilename('config.json'), 'config.json');
  assert.equal(normalizeNewMarkdownFilename('.gitignore'), '.gitignore');
  assert.equal(normalizeNewMarkdownFilename('   '), '');
  assert.equal(normalizeNewMarkdownFilename(null), '');
});

test('arrayBufferToBase64 encodes arbitrary binary bytes and chunked buffers accurately', () => {
  const bytes = new Uint8Array([0x00, 0x01, 0x89, 0x50, 0x4e, 0x47, 0xff]);
  assert.equal(arrayBufferToBase64(bytes.buffer), Buffer.from(bytes).toString('base64'));
  assert.equal(arrayBufferToBase64(bytes), Buffer.from(bytes).toString('base64'));

  // Verify chunking across > 8192-byte buffers without call stack overflow
  const large = new Uint8Array(25000);
  for (let i = 0; i < large.length; i += 1) {
    large[i] = (i * 31) & 0xff;
  }
  assert.equal(arrayBufferToBase64(large.buffer), Buffer.from(large).toString('base64'));
  assert.equal(arrayBufferToBase64(new ArrayBuffer(0)), '');
});

test('public/index.html includes #files-section above #notes-section with Project and Global tabs and controls', () => {
  const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
  const todosIdx = html.indexOf('id="todos-section"');
  const filesIdx = html.indexOf('id="files-section"');
  const notesIdx = html.indexOf('id="notes-section"');

  assert.ok(todosIdx !== -1 && filesIdx !== -1 && notesIdx !== -1);
  assert.ok(
    todosIdx < filesIdx && filesIdx < notesIdx,
    'Files section must sit between Todos and Notes',
  );

  assert.match(html, /id="files-tab-project"[^>]*role="tab"[^>]*aria-selected="/);
  assert.match(html, /id="files-tab-global"[^>]*role="tab"[^>]*aria-selected="/);
  assert.match(html, /id="file-upload-input"[^>]*type="file"[^>]*multiple/);
  assert.match(html, /id="file-new-form"/);
  assert.match(html, /id="file-path-form"/);
  assert.match(html, /id="editor-default-select"/);
  assert.match(html, /id="editor-custom-form"/);
  assert.match(html, /id="files-list"/);
});

test('public/notes-editor.js and public/app.js are valid classic JS, avoid raw HTML sinks, and wire hybrid notes + file routes', () => {
  const notesEditorJs = readFileSync(join(publicDir, 'notes-editor.js'), 'utf8');
  const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');

  // Must parse cleanly as classic script without ESM syntax
  assert.doesNotThrow(() => new vm.Script(notesEditorJs, { filename: 'public/notes-editor.js' }));
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'public/app.js' }));

  // Must avoid unsafe HTML injection sinks
  const sinkRe = /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|document\.write\b/;
  assert.doesNotMatch(notesEditorJs, sinkRe);
  assert.doesNotMatch(appJs, sinkRe);

  // Must wire AGYNotesEditor + history reset / focus / export contracts
  assert.ok(appJs.includes('AGYNotesEditor'), 'Expected app.js to wire AGYNotesEditor');
  assert.ok(
    appJs.includes('createFallbackNotesAdapter'),
    'Expected app.js to define createFallbackNotesAdapter',
  );
  assert.ok(appJs.includes('notes-mode-btn'), 'Expected app.js to wire #notes-mode-btn');
  assert.ok(appJs.includes('notes-editor'), 'Expected app.js to wire #notes-editor');
  assert.match(appJs, /resetHistory:\s*true/, 'Expected switchWorkspace to reset notes history');
  assert.match(
    appJs,
    /resetHistory:\s*false/,
    'Expected background refresh to preserve notes history',
  );
  assert.match(
    appJs,
    /isFocused:\s*notesEditor\.isFocused\(\)/,
    'Expected refresh check to use notesEditor.isFocused()',
  );
  assert.ok(
    appJs.includes('notesEditor.getValue()'),
    'Expected app.js to read notes via notesEditor.getValue()',
  );

  // Must integrate all files and settings routes
  for (const route of [
    '/api/files?',
    '/api/files/save',
    '/api/files/import',
    '/api/files/rename',
    '/api/files/delete',
    '/api/files/open',
    '/api/settings',
  ]) {
    assert.ok(appJs.includes(route), `Expected app.js to reference ${route}`);
  }
});

test('shouldApplyNotesRefresh only allows refresh when notes input is blurred and has no pending autosave', () => {
  assert.equal(shouldApplyNotesRefresh(), true);
  assert.equal(shouldApplyNotesRefresh({}), true);
  assert.equal(shouldApplyNotesRefresh({ isFocused: false, hasPending: false }), true);
  assert.equal(shouldApplyNotesRefresh({ isFocused: true, hasPending: false }), false);
  assert.equal(shouldApplyNotesRefresh({ isFocused: false, hasPending: true }), false);
  assert.equal(shouldApplyNotesRefresh({ isFocused: true, hasPending: true }), false);
});

test('haveFilesListChanged detects additions, deletions, renames, and size or updatedAt changes', () => {
  const base = [
    { name: 'notes.md', size: 120, updatedAt: '2026-01-01T00:00:00.000Z', path: '/tmp/notes.md' },
    { name: 'plan.md', size: 450, updatedAt: '2026-01-01T00:01:00.000Z', path: '/tmp/plan.md' },
  ];

  // Identical entries (cloned objects)
  assert.equal(
    haveFilesListChanged(
      base,
      base.map((f) => ({ ...f })),
    ),
    false,
  );
  assert.equal(haveFilesListChanged([], []), false);
  assert.equal(haveFilesListChanged(null, []), false);

  // Addition
  assert.equal(
    haveFilesListChanged(base, [
      ...base,
      { name: 'extra.md', size: 10, updatedAt: '2026-01-01T00:02:00.000Z', path: '/tmp/extra.md' },
    ]),
    true,
  );

  // Deletion
  assert.equal(haveFilesListChanged(base, [base[0]]), true);

  // Rename
  assert.equal(
    haveFilesListChanged(base, [
      { ...base[0], name: 'renamed.md', path: '/tmp/renamed.md' },
      base[1],
    ]),
    true,
  );

  // Size change
  assert.equal(haveFilesListChanged(base, [{ ...base[0], size: 125 }, base[1]]), true);

  // updatedAt change
  assert.equal(
    haveFilesListChanged(base, [base[0], { ...base[1], updatedAt: '2026-01-01T00:05:00.000Z' }]),
    true,
  );
});

test('public/index.html includes loading caption and live status wrapper preserving #save-status', () => {
  const html = readFileSync(join(publicDir, 'index.html'), 'utf8');

  assert.match(
    html,
    /id="loading-state"[\s\S]*<p\s+class="loading-caption">Connecting…<\/p>[\s\S]*<\/section>/,
  );
  assert.match(
    html,
    /<span\b[^>]*id="live-status"[^>]*class="live"[^>]*role="status"[^>]*aria-live="polite"[^>]*>[\s\S]*<span\b[^>]*id="status-dot"[^>]*>[\s\S]*<span\b[^>]*id="live-status-text"[^>]*hidden[^>]*>Reconnecting…<\/span>[\s\S]*<\/span>/,
  );
  assert.match(html, /id="save-status"/);
});

test('public/app.js implements refreshActiveWorkspace and wires focus, visibilitychange, resize, 0x0 detection, and 3-tier dynamic polling', () => {
  const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');

  assert.match(appJs, /function\s+refreshActiveWorkspace\s*\(/);
  assert.ok(
    appJs.includes('shouldApplyNotesRefresh'),
    'Expected app.js to use shouldApplyNotesRefresh',
  );
  assert.ok(appJs.includes('haveFilesListChanged'), 'Expected app.js to use haveFilesListChanged');
  assert.match(appJs, /window\.addEventListener\(\s*['"]focus['"]/);
  assert.match(appJs, /document\.addEventListener\(\s*['"]visibilitychange['"]/);
  assert.match(appJs, /window\.addEventListener\(\s*['"]resize['"]/);
  assert.match(appJs, /innerWidth\s*===\s*0\s*\|\|\s*window\.innerHeight\s*===\s*0/);
  assert.match(appJs, /1500/);
  assert.match(appJs, /3000/);
  assert.match(appJs, /60000/);
  assert.doesNotMatch(appJs, /setInterval\([\s\S]*refreshActiveWorkspace[\s\S]*3000/);
});

test('computeThemeFromColor classifies rgb, rgba, and color(srgb) strings and rejects transparent or invalid values', () => {
  assert.equal(computeThemeFromColor('rgb(247, 247, 248)'), 'light');
  assert.equal(computeThemeFromColor('rgb(17, 19, 24)'), 'dark');
  assert.equal(computeThemeFromColor('color(srgb 0.08 0.09 0.1)'), 'dark');
  assert.equal(computeThemeFromColor('color(srgb 0.96 0.96 0.97)'), 'light');
  assert.equal(computeThemeFromColor('rgba(0, 0, 0, 0)'), null);
  assert.equal(computeThemeFromColor('color(srgb 0 0 0 / 0)'), null);
  assert.equal(computeThemeFromColor('rgba(17, 19, 24, 0.9)'), 'dark');
  assert.equal(computeThemeFromColor(''), null);
  assert.equal(computeThemeFromColor('transparent'), null);
  assert.equal(computeThemeFromColor(null), null);
});

test('scratchpadRenderSignature ignores notes/updatedAt and changes when identity, links, or todos change', () => {
  const base = {
    displayName: 'agy-todo',
    canonicalPath: '/Users/akemp/Workspace/agy-todo',
    links: [{ id: 'l1', label: 'Docs', url: 'https://example.com' }],
    todos: [{ id: 't1', text: 'Ship UI', done: false }],
    notes: 'initial draft',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const cloneWithNewNotes = {
    ...base,
    links: [{ id: 'l1', label: 'Docs', url: 'https://example.com' }],
    todos: [{ id: 't1', text: 'Ship UI', done: false }],
    notes: 'edited notes while typing',
    updatedAt: '2026-01-01T00:05:00.000Z',
  };

  const baseSig = scratchpadRenderSignature(base);
  assert.ok(baseSig.length > 0);
  assert.equal(baseSig, scratchpadRenderSignature(cloneWithNewNotes));

  assert.notEqual(baseSig, scratchpadRenderSignature({ ...base, displayName: 'other-repo' }));
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      links: [{ id: 'l1', label: 'API Docs', url: 'https://example.com' }],
    }),
  );
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      links: [{ id: 'l1', label: 'Docs', url: 'https://example.org' }],
    }),
  );
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      todos: [{ id: 't1', text: 'Ship UI', done: true }],
    }),
  );
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      todos: [
        { id: 't2', text: 'Second', done: false },
        { id: 't1', text: 'Ship UI', done: false },
      ],
    }),
  );
  assert.equal(scratchpadRenderSignature(null), '');
  assert.equal(scratchpadRenderSignature('invalid'), '');
});

test('filePathToUri normalizes POSIX and Windows paths and percent-encodes special characters', () => {
  assert.equal(
    filePathToUri('/Users/my user/doc #1?.md'),
    'file:///Users/my%20user/doc%20%231%3F.md',
  );
  assert.equal(
    filePathToUri('/Users/my user/sprint #1 & 100%?.md'),
    'file:///Users/my%20user/sprint%20%231%20%26%20100%25%3F.md',
  );
  assert.equal(filePathToUri('C:\\my dir\\plan.md'), 'file:///C:/my%20dir/plan.md');
  assert.equal(filePathToUri(''), '');
  assert.equal(filePathToUri('   '), '');
  assert.equal(filePathToUri(null), '');
});

test('public/index.html loads Hub fonts, starts on skeleton loader, and includes toast and tablist a11y attributes', () => {
  const html = readFileSync(join(publicDir, 'index.html'), 'utf8');

  assert.match(
    html,
    /<link\b[^>]*rel="stylesheet"[^>]*media="print"[^>]*onload="this\.media='all'"[^>]*Google\+Sans\+Flex[^>]*Google\+Sans\+Code/,
  );

  assert.match(html, /<section\b[^>]*id="loading-state"[^>]*class="loading"/);
  assert.doesNotMatch(html, /<section\b[^>]*id="loading-state"[^>]*\bhidden\b/);
  assert.match(html, /<section\b[^>]*id="empty-state"[^>]*\bhidden\b/);
  assert.match(html, /<div\b[^>]*id="app-shell"[^>]*\bhidden\b/);

  assert.match(
    html,
    /<span\b[^>]*id="workspace-select-wrap"[^>]*class="select"[^>]*\bhidden\b[^>]*>\s*<select\b[^>]*id="workspace-select"/,
  );
  assert.match(html, /<span\b[^>]*class="select"[^>]*>\s*<select\b[^>]*id="editor-default-select"/);

  assert.match(
    html,
    /<div\b[^>]*id="toast"[^>]*class="toast"[^>]*role="status"[^>]*aria-live="polite"[^>]*\bhidden\b/,
  );

  assert.match(html, /id="files-tab-project"[^>]*aria-controls="files-list"[^>]*tabindex="0"/);
  assert.match(html, /id="files-tab-global"[^>]*aria-controls="files-list"[^>]*tabindex="-1"/);
  assert.match(
    html,
    /<div\b[^>]*id="todo-desc-wrap"[^>]*>[\s\S]*?<button\b[^>]*type="submit"[^>]*id="todo-add-submit"[^>]*>[\s\S]*?<\/div>/,
    'Expected #todo-add-submit inside #todo-desc-wrap',
  );
});

test('public/app.js wires @agy/sidecar-ui theme sync, diffed polling, native file preview, toast, view states, and keyboard a11y', () => {
  const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');
  const helpersJs = readFileSync(join(publicDir, 'helpers.js'), 'utf8');

  assert.ok(appJs.includes('AGYSidecarUI'), 'Expected app.js to use bundled AGYSidecarUI');
  assert.ok(
    appJs.includes('observeHostTheme'),
    'Expected app.js to delegate theme observation to observeHostTheme()',
  );
  assert.ok(
    appJs.includes('createSidecarClient'),
    'Expected app.js to delegate fetch to createSidecarClient()',
  );
  assert.ok(
    appJs.includes('copyTextSafe'),
    'Expected app.js to delegate clipboard writes to sidecarUi.copyTextSafe()',
  );
  assert.doesNotMatch(
    appJs,
    /\bexecCommand\b/,
    'app.js must not retain an inline document.execCommand clipboard fallback',
  );
  assert.doesNotMatch(
    appJs,
    /\bnavigator\.clipboard\b/,
    'app.js must not retain an inline navigator.clipboard fallback',
  );
  assert.doesNotMatch(appJs, /function\s+syncScheme\b/, 'app.js must not define local syncScheme');
  assert.doesNotMatch(
    appJs,
    /\bMutationObserver\b/,
    'app.js must not define local theme MutationObserver',
  );
  assert.doesNotMatch(
    helpersJs,
    /function\s+computeThemeFromColor\b/,
    'helpers.js must not duplicate computeThemeFromColor',
  );
  assert.ok(
    appJs.includes('scratchpadRenderSignature'),
    'Expected app.js to use scratchpadRenderSignature',
  );
  assert.ok(appJs.includes('filePathToUri'), 'Expected app.js to use filePathToUri');
  assert.match(appJs, /toggleAuxPane\s*\(\s*\{\s*tabType:\s*['"]fileView['"]\s*,\s*uri\s*\}/);
  assert.match(appJs, /function\s+setViewState\s*\(/);
  assert.match(appJs, /function\s+showToast\s*\(/);
  assert.match(appJs, /function\s+previewFileInAgy\s*\(/);
  assert.match(appJs, /function\s+selectFilesScope\s*\(/);
  assert.ok(
    appJs.includes('workspace-select-wrap'),
    'Expected app.js to sync workspace-select-wrap',
  );
  assert.ok(appJs.includes('conversationId'), 'Expected app.js to support conversationId fallback');
  assert.doesNotMatch(appJs, /nameSpan\.addEventListener\(\s*['"]dblclick['"]/);
});

function createMockDomSandbox({
  search = '',
  initialColor = 'rgb(247, 247, 248)',
  prefersDark = false,
  sidecar = {},
  withNotesEditor = true,
  wrapNotesEditor = null,
  wrapBoard = null,
  clipboard = null,
  innerWidth = 400,
  innerHeight = 700,
  hidden = false,
  execCommand = null,
  openImpl = null,
  fetchImpl = null,
  dateNow = null,
} = {}) {
  const timers = new Set();
  const scheduledTimeouts = [];
  const rafQueue = [];
  let nextRafId = 1;
  const intervals = new Set();
  const observers = [];
  const openCalls = [];
  const createdBlobUrls = [];
  const revokedBlobUrls = [];
  let blobUrlSeq = 1;
  const storageMap = new Map();
  const localStorageMock = {
    getItem: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => {
      storageMap.set(key, String(value));
    },
    removeItem: (key) => {
      storageMap.delete(key);
    },
  };

  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    _sync(value) {
      this.set = new Set(
        String(value || '')
          .split(/\s+/)
          .filter(Boolean),
      );
    }
    add(...tokens) {
      for (const t of tokens) if (t) this.set.add(t);
      this.el._className = Array.from(this.set).join(' ');
    }
    remove(...tokens) {
      for (const t of tokens) this.set.delete(t);
      this.el._className = Array.from(this.set).join(' ');
    }
    toggle(token, force) {
      const next = force === undefined ? !this.set.has(token) : Boolean(force);
      if (next) this.set.add(token);
      else this.set.delete(token);
      this.el._className = Array.from(this.set).join(' ');
      return next;
    }
    contains(token) {
      return this.set.has(token);
    }
  }

  class MockEventTarget {
    constructor() {
      this._listeners = new Map();
    }
    _phaseKey(type, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      return `${type}:${capture ? 'cap' : 'bub'}`;
    }
    addEventListener(type, fn, options = false) {
      const key = this._phaseKey(type, options);
      if (!this._listeners.has(key)) this._listeners.set(key, []);
      this._listeners.get(key).push(fn);
    }
    removeEventListener(type, fn, options = false) {
      const key = this._phaseKey(type, options);
      const list = this._listeners.get(key);
      if (!list) return;
      this._listeners.set(
        key,
        list.filter((entry) => entry !== fn),
      );
    }
    dispatchEvent(event) {
      if (!event.target) event.target = this;
      if (typeof event.preventDefault !== 'function') {
        event.preventDefault = () => {
          event.defaultPrevented = true;
        };
      }
      if (typeof event.stopPropagation !== 'function') {
        event.stopPropagation = () => {
          event.propagationStopped = true;
        };
      }
      const path = [];
      let cur = this;
      while (cur) {
        path.push(cur);
        cur = cur.parentNode || null;
      }
      // Capture phase (root -> target)
      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i];
        const list = node._listeners?.get(`${event.type}:cap`);
        if (list) {
          event.currentTarget = node;
          for (const fn of [...list]) {
            fn.call(node, event);
          }
        }
        if (event.propagationStopped) return event;
      }
      // Bubble phase (target -> root)
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i];
        const list = node._listeners?.get(`${event.type}:bub`);
        if (list) {
          event.currentTarget = node;
          for (const fn of [...list]) {
            fn.call(node, event);
          }
        }
        if (event.propagationStopped) return event;
      }
      return event;
    }
  }

  class MockElement extends MockEventTarget {
    constructor(tagName, ownerDocument) {
      super();
      this.tagName = String(tagName || 'div').toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
      this.dataset = new Proxy(
        {},
        {
          get: (_, prop) =>
            this._attrs.get(`data-${String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`),
          set: (_, prop, val) => {
            this._attrs.set(
              `data-${String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`,
              String(val),
            );
            return true;
          },
        },
      );
      this.style = {};
      this.classList = new MockClassList(this);
      this._className = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.placeholder = '';
      this.textContent = '';
      this.title = '';
      this.checked = false;
      this.selected = false;
      this.offsetHeight = 140;
      this.isConnected = true;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || '');
      this.classList._sync(this._className);
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get parentElement() {
      return this.parentNode;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(name, value) {
      const str = String(value);
      this._attrs.set(name, str);
      if (name === 'id') this.id = str;
      if (name === 'role') this.role = str;
      if (name === 'placeholder') this.placeholder = str;
      if (name === 'title') this.title = str;
    }
    getAttribute(name) {
      if (name === 'id') return this.id ?? null;
      if (name === 'title' && this.title) return this.title;
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    select() {}
    click() {
      this.dispatchEvent({ type: 'click', target: this });
    }
    getBoundingClientRect() {
      return { top: 20, bottom: 44, right: 320, left: 280, width: 40, height: 24 };
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  function matchesSimpleSelector(el, selector) {
    if (!el || !el.classList) return false;
    if (selector.startsWith('.')) return el.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return el.id === selector.slice(1);
    const attrMatch = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const val = el.getAttribute(attrMatch[1]);
      return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
    }
    if (/^[a-z][a-z0-9-]*$/i.test(selector)) {
      return el.tagName === selector.toUpperCase();
    }
    return false;
  }

  const doc = new MockEventTarget();
  doc.hidden = Boolean(hidden);
  doc.visibilityState = hidden ? 'hidden' : 'visible';
  doc.activeElement = null;
  doc.execCommand = typeof execCommand === 'function' ? execCommand : () => false;
  doc.documentElement = new MockElement('html', doc);
  doc.documentElement.parentNode = doc;
  doc.body = new MockElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  const byId = new Map();
  doc.createElement = (tag) => new MockElement(tag, doc);
  doc.getElementById = (id) => byId.get(id) || null;
  doc.querySelector = (selector) => doc.body.querySelector(selector);

  const register = (id, tag = 'div', attrs = {}, parent = doc.body) => {
    const el = new MockElement(tag, doc);
    el.id = id;
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'hidden') el.hidden = Boolean(v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v);
    }
    byId.set(id, el);
    parent.appendChild(el);
    return el;
  };

  register('loading-state', 'section', { class: 'loading', 'aria-busy': 'true', hidden: false });
  const emptyState = register('empty-state', 'section', { class: 'empty-state', hidden: true });
  register('empty-description', 'p', { class: 'empty-description' }, emptyState);
  const appShell = register('app-shell', 'div', { class: 'app-shell', hidden: true });
  const appHeader = register('app-header', 'header', { class: 'app-header' }, appShell);
  const liveStatus = register(
    'live-status',
    'span',
    { class: 'live', role: 'status', 'aria-live': 'polite' },
    appHeader,
  );
  register('status-dot', 'span', { class: 'status-dot', 'aria-hidden': 'true' }, liveStatus);
  const liveStatusText = register(
    'live-status-text',
    'span',
    { class: 'live-text', hidden: true },
    liveStatus,
  );
  liveStatusText.textContent = 'Reconnecting…';
  register('project-name', 'h1', {}, appHeader);
  const wsWrap = register(
    'workspace-select-wrap',
    'span',
    { class: 'select', hidden: true },
    appHeader,
  );
  register('workspace-select', 'select', { hidden: true }, wsWrap);
  register('save-status', 'span', {}, appHeader);
  register('export-btn', 'button', {}, appHeader);

  const errorState = register(
    'error-state',
    'section',
    { class: 'error-state', role: 'alert', hidden: true },
    appShell,
  );
  register('error-message', 'p', { class: 'error-description' }, errorState);
  register('error-retry-btn', 'button', { class: 'btn btn-primary error-retry-btn' }, errorState);

  const linksSection = register('links-section', 'section', { class: 'links-section' }, appShell);
  register('links-list', 'div', {}, linksSection);
  register('toggle-link-form-btn', 'button', {}, linksSection);
  register('link-form', 'form', { hidden: true }, linksSection);
  register('link-label-input', 'input', {}, linksSection);
  register('link-url-input', 'input', {}, linksSection);
  register('link-cancel-btn', 'button', {}, linksSection);
  register('link-error', 'span', { hidden: true }, linksSection);

  const todosSection = register('todos-section', 'section', { class: 'todos-section' }, appShell);
  register('todos-counts', 'span', {}, todosSection);
  const todosModeTabs = register(
    'todos-mode-tabs',
    'div',
    { class: 'segmented todos-mode-tabs', role: 'tablist' },
    todosSection,
  );
  register(
    'todos-mode-list',
    'button',
    { class: 'todos-mode-tab is-active', role: 'tab', 'aria-selected': 'true', tabindex: '0' },
    todosModeTabs,
  );
  register(
    'todos-mode-kanban',
    'button',
    { class: 'todos-mode-tab', role: 'tab', 'aria-selected': 'false', tabindex: '-1' },
    todosModeTabs,
  );
  register('lanes-toggle-btn', 'button', { hidden: true, 'aria-expanded': 'false' }, todosSection);
  register('clear-done-btn', 'button', { hidden: true }, todosSection);
  const todoAddForm = register('todo-add-form', 'form', {}, todosSection);
  register('todo-input', 'input', {}, todoAddForm);
  register(
    'todo-details-toggle',
    'button',
    { 'aria-expanded': 'false', 'aria-controls': 'todo-desc-wrap' },
    todoAddForm,
  );
  const todoDescWrap = register('todo-desc-wrap', 'div', { hidden: true }, todoAddForm);
  register('todo-desc-input', 'textarea', {}, todoDescWrap);
  register('todos-list', 'ul', {}, todosSection);
  const todosBoardWrap = register(
    'todos-board-wrap',
    'div',
    { class: 'todos-board-wrap', hidden: true },
    todosSection,
  );
  register(
    'todos-lanes-drawer',
    'div',
    { class: 'kanban-lanes-drawer', hidden: true },
    todosBoardWrap,
  );
  register('todos-jump-pills', 'div', { class: 'kanban-jump-pills' }, todosBoardWrap);
  register('todos-board', 'div', { class: 'todos-board-track' }, todosBoardWrap);

  const filesSection = register('files-section', 'section', {}, appShell);
  const tablist = register(
    'files-tablist',
    'div',
    { class: 'segmented scope-tabs', role: 'tablist' },
    filesSection,
  );
  register(
    'files-tab-project',
    'button',
    { class: 'scope-tab is-active', role: 'tab', 'aria-selected': 'true', tabindex: '0' },
    tablist,
  );
  register(
    'files-tab-global',
    'button',
    { class: 'scope-tab', role: 'tab', 'aria-selected': 'false', tabindex: '-1' },
    tablist,
  );
  register('file-new-btn', 'button', {}, filesSection);
  register('file-upload-btn', 'button', {}, filesSection);
  register('file-path-btn', 'button', {}, filesSection);
  register('editor-settings-btn', 'button', {}, filesSection);
  register('file-upload-input', 'input', {}, filesSection);
  register('editor-settings-panel', 'div', { hidden: true }, filesSection);
  register('editor-default-select', 'select', {}, filesSection);
  register('editor-custom-form', 'form', { hidden: true }, filesSection);
  register('editor-custom-input', 'input', {}, filesSection);
  register('editor-settings-error', 'span', { hidden: true }, filesSection);
  register('file-new-form', 'form', { hidden: true }, filesSection);
  register('file-new-name-input', 'input', {}, filesSection);
  register('file-new-content-input', 'textarea', {}, filesSection);
  register('file-new-error', 'span', { hidden: true }, filesSection);
  register('file-new-cancel-btn', 'button', {}, filesSection);
  register('file-path-form', 'form', { hidden: true }, filesSection);
  register('file-path-input', 'input', {}, filesSection);
  register('file-path-error', 'span', { hidden: true }, filesSection);
  register('file-path-cancel-btn', 'button', {}, filesSection);
  register('files-status', 'div', { hidden: true }, filesSection);
  register('files-drop-hint', 'div', { hidden: true }, filesSection);
  register('files-list', 'ul', {}, filesSection);

  const notesSection = register('notes-section', 'section', { class: 'notes-section' }, appShell);
  register(
    'notes-mode-btn',
    'button',
    {
      class: 'btn btn-ghost btn-xs notes-mode-btn',
      'aria-pressed': 'false',
      title: 'Toggle raw Markdown source',
    },
    notesSection,
  );
  register('notes-editor', 'div', { class: 'notes-editor', hidden: true }, notesSection);
  register(
    'notes-input',
    'textarea',
    { class: 'notes-input', placeholder: 'Jot down project notes…' },
    notesSection,
  );
  register('toast', 'div', { class: 'toast', role: 'status', hidden: true });

  let currentBgColor = initialColor;
  const win = new MockEventTarget();
  win.scrollY = 0;
  win.innerWidth = innerWidth;
  win.innerHeight = innerHeight;
  win.location = { search };
  win.sidecar = sidecar;
  if (typeof fetchImpl === 'function') {
    win.fetch = fetchImpl;
  }
  win.matchMedia = () => ({ matches: prefersDark });
  win.localStorage = localStorageMock;
  win.open = (...args) => {
    openCalls.push(args);
    if (typeof openImpl === 'function') {
      return openImpl(...args);
    }
    return undefined;
  };
  win.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.push({ id, cb, cancelled: false });
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    const entry = rafQueue.find((item) => item.id === id);
    if (entry) entry.cancelled = true;
  };

  class MockURL extends URL {
    static createObjectURL(blob) {
      const url = `blob:mock/${blobUrlSeq++}`;
      createdBlobUrls.push({ url, blob });
      return url;
    }
    static revokeObjectURL(url) {
      revokedBlobUrls.push(url);
    }
  }

  class MockDate extends Date {
    static now() {
      return typeof dateNow === 'function' ? dateNow() : super.now();
    }
  }

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe() {}
    disconnect() {}
    trigger() {
      this.cb([], this);
    }
  }

  const sandbox = {
    window: win,
    document: doc,
    Element: MockElement,
    URL: MockURL,
    URLSearchParams,
    Headers,
    Date: MockDate,
    MutationObserver: MockMutationObserver,
    getComputedStyle: () => ({ color: currentBgColor }),
    queueMicrotask,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    navigator: clipboard ? { clipboard } : {},
    localStorage: localStorageMock,
    Blob,
    console,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, id: null, cancelled: false };
      const id = setTimeout(() => {
        timers.delete(id);
        if (!entry.cancelled) fn();
      }, ms);
      entry.id = id;
      timers.add(id);
      scheduledTimeouts.push(entry);
      return id;
    },
    clearTimeout: (id) => {
      const entry = scheduledTimeouts.find((item) => item.id === id);
      if (entry) entry.cancelled = true;
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      intervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
      clearInterval(id);
    },
  };
  win.window = win;
  sandbox.globalThis = sandbox;
  win.AGYTodoBoardSchema = boardSchema;
  win.AGYTodoHelpers = loadHelpers(win, win);

  const context = vm.createContext(sandbox);
  const sidecarUiJs = readFileSync(builtSidecarUiPath, 'utf8');
  vm.runInContext(sidecarUiJs, context, { filename: 'vendor/sidecar-ui.js' });
  win.AGYSidecarUI = sandbox.AGYSidecarUI;
  if (withNotesEditor) {
    const notesEditorJs = readFileSync(join(publicDir, 'notes-editor.js'), 'utf8');
    vm.runInContext(notesEditorJs, context, { filename: 'public/notes-editor.js' });
    if (typeof wrapNotesEditor === 'function') {
      wrapNotesEditor(win.AGYNotesEditor, { doc, win, context });
    }
  }
  const boardJs = readFileSync(join(publicDir, 'board.js'), 'utf8');
  vm.runInContext(boardJs, context, { filename: 'public/board.js' });
  win.AGYTodoBoard = sandbox.AGYTodoBoard;
  if (typeof wrapBoard === 'function') {
    wrapBoard(win.AGYTodoBoard, { doc, win, context });
  }
  const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');
  vm.runInContext(appJs, context, { filename: 'public/app.js' });

  return {
    window: win,
    document: doc,
    storage: localStorageMock,
    openCalls,
    scheduledTimeouts,
    createdBlobUrls,
    revokedBlobUrls,
    flushRaf() {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const entry of pending) {
        if (!entry.cancelled) entry.cb();
      }
    },
    setBgColor(color) {
      currentBgColor = color;
      for (const obs of observers) obs.trigger();
    },
    cleanup() {
      for (const id of timers) clearTimeout(id);
      for (const id of intervals) clearInterval(id);
      timers.clear();
      intervals.clear();
      rafQueue.length = 0;
    },
  };
}

test('app.js runtime handles theme sync, loading->empty/app transitions, diffed polling, native preview, toast, tablist & menu keyboard nav', async (t) => {
  const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 20));

  // 1. Empty workspace resolution transitions loading -> empty
  {
    let resolveUris;
    const dom = createMockDomSandbox({
      sidecar: {
        getWorkspaceUris: () =>
          new Promise((r) => {
            resolveUris = r;
          }),
      },
    });
    t.after(() => dom.cleanup());

    assert.equal(dom.document.getElementById('loading-state').hidden, false);
    assert.equal(dom.document.getElementById('empty-state').hidden, true);
    assert.equal(dom.document.getElementById('app-shell').hidden, true);
    assert.equal(dom.document.documentElement.dataset.theme, 'light');

    // Live theme change to dark via color(srgb ...)
    dom.setBgColor('color(srgb 0.08 0.09 0.1)');
    assert.equal(dom.document.documentElement.dataset.theme, 'dark');

    resolveUris([]);
    await flushMicrotasks();

    assert.equal(dom.document.getElementById('loading-state').hidden, true);
    assert.equal(dom.document.getElementById('empty-state').hidden, false);
    assert.equal(dom.document.getElementById('app-shell').hidden, true);
  }

  // 2. Multi-workspace, diffed polling, native preview + toast fallback, keyboard nav, and conversationId query fallback
  {
    const previewCalls = [];
    const metadataCalls = [];
    let currentNotes = 'hello';
    let currentTodos = [{ id: 't1', text: 'First task', done: false }];
    const currentFiles = [
      {
        name: 'doc #1?.md',
        path: '/Users/my user/doc #1?.md',
        size: 120,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    const fakeFetch = async (url) => {
      if (url.startsWith('/api/scratchpad')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              displayName: 'agy-todo',
              canonicalPath: '/Users/akemp/Workspace/agy-todo',
              links: [{ id: 'l1', label: 'Repo', url: 'https://example.com' }],
              todos: currentTodos,
              notes: currentNotes,
            }),
        };
      }
      if (url.startsWith('/api/files?')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              files: currentFiles,
              settings: { defaultEditor: 'system', customEditorCommand: '' },
            }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const dom = createMockDomSandbox({
      search: '?conversationId=conv-fallback-123',
      sidecar: {
        fetch: fakeFetch,
        agent: {
          getConversationMetadata: async (cid) => {
            metadataCalls.push(cid);
            return {
              response: {
                conversationMetadata: {
                  metadata: {
                    workspaceUris: [
                      'file:///Users/akemp/Workspace/agy-todo',
                      'file:///Users/akemp/Workspace/other',
                    ],
                  },
                },
              },
            };
          },
        },
        ui: {
          toggleAuxPane: async (opts) => {
            previewCalls.push(opts);
          },
        },
      },
    });
    t.after(() => dom.cleanup());

    await flushMicrotasks();

    assert.deepEqual(metadataCalls, ['conv-fallback-123']);
    assert.equal(dom.document.getElementById('loading-state').hidden, true);
    assert.equal(dom.document.getElementById('app-shell').hidden, false);
    assert.equal(dom.document.getElementById('workspace-select').hidden, false);
    assert.equal(dom.document.getElementById('workspace-select-wrap').hidden, false);

    // Verify 3s focus/visibility refresh skips re-rendering todos/links when only notes change
    const initialTodoNode = dom.document.getElementById('todos-list').children[0];
    currentNotes = 'updated externally';
    dom.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();
    assert.equal(dom.document.getElementById('todos-list').children[0], initialTodoNode);
    assert.equal(dom.document.getElementById('notes-input').value, 'updated externally');

    // When todos change, refresh re-renders todos
    currentTodos = [{ id: 't1', text: 'First task', done: true }];
    dom.window.dispatchEvent({ type: 'focus' });
    await flushMicrotasks();
    assert.notEqual(dom.document.getElementById('todos-list').children[0], initialTodoNode);

    // Clicking .file-name button opens native AGY preview via filePathToUri
    const fileNameBtn = dom.document.getElementById('files-list').querySelector('.file-name');
    assert.equal(fileNameBtn.tagName, 'BUTTON');
    fileNameBtn.click();
    await flushMicrotasks();
    assert.deepEqual(JSON.parse(JSON.stringify(previewCalls)), [
      { tabType: 'fileView', uri: 'file:///Users/my%20user/doc%20%231%3F.md' },
    ]);

    // Standalone fallback without toggleAuxPane shows #toast without throwing
    delete dom.window.sidecar.ui;
    fileNameBtn.click();
    await flushMicrotasks();
    const toastEl = dom.document.getElementById('toast');
    assert.equal(toastEl.hidden, false);
    assert.match(toastEl.textContent, /Native file preview requires Antigravity/);

    // Tablist ArrowRight / ArrowLeft roving tabindex + focus
    const projectTab = dom.document.getElementById('files-tab-project');
    const globalTab = dom.document.getElementById('files-tab-global');
    projectTab.focus();
    projectTab.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    assert.equal(dom.document.activeElement, globalTab);
    assert.equal(globalTab.getAttribute('aria-selected'), 'true');
    assert.equal(globalTab.getAttribute('tabindex'), '0');
    assert.equal(projectTab.getAttribute('tabindex'), '-1');

    globalTab.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    assert.equal(dom.document.activeElement, projectTab);
    assert.equal(projectTab.getAttribute('aria-selected'), 'true');
    await flushMicrotasks();

    // .open-with-menu focuses first menuitem, navigates with ArrowDown, and restores focus on Escape
    const toggleBtn = dom.document.getElementById('files-list').querySelector('.open-split-toggle');
    toggleBtn.click();
    await flushMicrotasks();
    const menu = dom.document.getElementById('files-list').querySelector('.open-with-menu');
    assert.ok(menu, 'Expected .open-with-menu to open');
    const menuItems = menu.querySelectorAll('[role="menuitem"]');
    assert.equal(menuItems[0].textContent, 'Preview in AGY');
    assert.equal(dom.document.activeElement, menuItems[0]);

    menu.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(dom.document.activeElement, menuItems[1]);

    menu.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(dom.document.getElementById('files-list').querySelector('.open-with-menu'), null);
    const restoredToggleBtn = dom.document
      .getElementById('files-list')
      .querySelector('.open-split-toggle');
    assert.equal(dom.document.activeElement, restoredToggleBtn);
  }
});

test('app.js wires AGYNotesEditor for workspace switching, polling refresh guard, Source mode toggle, autosave, openUrl, and export', async (t) => {
  const flushMicrotasks = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

  const workspaces = {
    'file:///ws-a': {
      displayName: 'ws-a',
      canonicalPath: '/ws-a',
      links: [],
      todos: [],
      notes: '# Workspace A',
    },
    'file:///ws-b': {
      displayName: 'ws-b',
      canonicalPath: '/ws-b',
      links: [],
      todos: [],
      notes: '## Workspace B',
    },
  };

  const savedNotesPosts = [];
  const copiedMarkdown = [];
  const createCalls = [];
  const setValueCalls = [];
  const setDisabledCalls = [];
  let forceFocused = false;

  const dom = createMockDomSandbox({
    clipboard: {
      writeText: async (text) => {
        copiedMarkdown.push(text);
      },
    },
    wrapNotesEditor: (api) => {
      const origCreate = api.createNotesEditor;
      api.createNotesEditor = (opts) => {
        createCalls.push(opts);
        const ctrl = origCreate(opts);
        const origSetValue = ctrl.setValue;
        const origSetDisabled = ctrl.setDisabled;
        const origIsFocused = ctrl.isFocused;
        return {
          ...ctrl,
          setValue(nextText, setOpts) {
            setValueCalls.push({
              nextText,
              resetHistory: Boolean(setOpts && setOpts.resetHistory),
            });
            return origSetValue(nextText, setOpts);
          },
          setDisabled(disabled) {
            setDisabledCalls.push(Boolean(disabled));
            return origSetDisabled(disabled);
          },
          isFocused() {
            return forceFocused || origIsFocused();
          },
        };
      };
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-a', 'file:///ws-b'],
      fetch: async (url, options = {}) => {
        if (url.startsWith('/api/scratchpad?')) {
          const uri = decodeURIComponent(url.split('workspaceUri=')[1] || '');
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(workspaces[uri]),
          };
        }
        if (url === '/api/notes') {
          const body = JSON.parse(options.body || '{}');
          savedNotesPosts.push(body);
          workspaces[body.workspaceUri].notes = body.notes;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(workspaces[body.workspaceUri]),
          };
        }
        if (url.startsWith('/api/files?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                files: [],
                settings: { defaultEditor: 'system', customEditorCommand: '' },
              }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flushMicrotasks();

  // Verify createNotesEditor wiring and initial workspace load
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].mountEl, dom.document.getElementById('notes-editor'));
  assert.equal(createCalls[0].fallbackEl, dom.document.getElementById('notes-input'));
  assert.equal(createCalls[0].modeToggleEl, dom.document.getElementById('notes-mode-btn'));
  assert.equal(typeof createCalls[0].openUrl, 'function');

  // openUrl forwards to window.open(..., '_blank', 'noopener,noreferrer')
  createCalls[0].openUrl('https://example.com/docs');
  assert.deepEqual(dom.openCalls, [['https://example.com/docs', '_blank', 'noopener,noreferrer']]);

  // Initial switchWorkspace called setValue('', { resetHistory: true }) then setValue('# Workspace A', { resetHistory: true })
  assert.deepEqual(setValueCalls.slice(0, 2), [
    { nextText: '', resetHistory: true },
    { nextText: '# Workspace A', resetHistory: true },
  ]);
  assert.deepEqual(setDisabledCalls.slice(0, 2), [true, false]);
  assert.equal(dom.document.getElementById('notes-input').value, '# Workspace A');

  // Source mode button toggles aria-pressed, .is-source, and localStorage
  const modeBtn = dom.document.getElementById('notes-mode-btn');
  const editorMount = dom.document.getElementById('notes-editor');
  assert.equal(modeBtn.getAttribute('aria-pressed'), 'false');
  modeBtn.click();
  assert.equal(modeBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(editorMount.classList.contains('is-source'), true);
  assert.equal(dom.storage.getItem('agy-todo.notes-mode'), 'source');

  // Polling refresh skips update when notesEditor.isFocused() is true
  workspaces['file:///ws-a'].notes = '# Workspace A remote';
  forceFocused = true;
  dom.window.dispatchEvent({ type: 'focus' });
  await flushMicrotasks();
  assert.equal(dom.document.getElementById('notes-input').value, '# Workspace A');

  // Polling refresh applies update with { resetHistory: false } when blurred
  forceFocused = false;
  dom.window.dispatchEvent({ type: 'focus' });
  await flushMicrotasks();
  assert.equal(dom.document.getElementById('notes-input').value, '# Workspace A remote');
  assert.deepEqual(setValueCalls[setValueCalls.length - 1], {
    nextText: '# Workspace A remote',
    resetHistory: false,
  });

  // Switching workspace via #workspace-select flushes and resets history for workspace B
  const wsSelect = dom.document.getElementById('workspace-select');
  wsSelect.value = 'file:///ws-b';
  wsSelect.dispatchEvent({ type: 'change' });
  await flushMicrotasks();
  assert.deepEqual(setValueCalls.slice(-2), [
    { nextText: '', resetHistory: true },
    { nextText: '## Workspace B', resetHistory: true },
  ]);

  // Typing triggers debounced autosave and Export .md reads notesEditor.getValue()
  const notesInput = dom.document.getElementById('notes-input');
  notesInput.value = '## Workspace B\n- [x] Shipped';
  notesInput.dispatchEvent({ type: 'input' });
  assert.equal(dom.document.getElementById('save-status').textContent, 'Saving…');
  await flushMicrotasks(450);
  assert.deepEqual(savedNotesPosts, [
    { workspaceUri: 'file:///ws-b', notes: '## Workspace B\n- [x] Shipped' },
  ]);
  assert.equal(dom.document.getElementById('save-status').textContent, 'Saved');

  dom.document.getElementById('export-btn').click();
  await flushMicrotasks();
  assert.equal(copiedMarkdown.length, 1);
  assert.match(copiedMarkdown[0], /## Notes\n## Workspace B\n- \[x\] Shipped\n$/);

  // Fallback adapter works when AGYNotesEditor is unavailable
  const fallbackDom = createMockDomSandbox({
    withNotesEditor: false,
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-a'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(workspaces['file:///ws-a']),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => fallbackDom.cleanup());
  await flushMicrotasks();
  assert.equal(fallbackDom.document.getElementById('notes-input').value, '# Workspace A remote');
  assert.equal(fallbackDom.document.getElementById('notes-mode-btn').hidden, true);
});

test('app.js integrates List progressive disclosure, Kanban mode switching, deferred poll flush, migration toast, and workspace reset', async (t) => {
  const flush = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

  const defaultLanes = () => [
    { id: 'lane_todo', title: 'To Do', role: 'default' },
    { id: 'lane_in_progress', title: 'In Progress', role: 'active' },
    { id: 'lane_done', title: 'Done', role: 'done' },
  ];

  const workspaces = {
    'file:///ws-1': {
      version: 1,
      projectKey: 'ws-1',
      displayName: 'WS One',
      canonicalPath: '/ws-1',
      links: [],
      todos: [
        { id: 't1', text: 'Plain task', done: false, createdAt: '2026-01-01T00:00:00.000Z' },
        {
          id: 't2',
          text: 'Rich task',
          description: '**Bold** [docs](https://example.com)',
          done: false,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      notes: '',
    },
    'file:///ws-2': {
      version: 1,
      projectKey: 'ws-2',
      displayName: 'WS Two',
      canonicalPath: '/ws-2',
      links: [],
      todos: [
        {
          id: 't9',
          text: 'Second workspace task',
          done: false,
          createdAt: '2026-01-03T00:00:00.000Z',
          laneId: 'lane_todo',
          order: 0,
        },
      ],
      board: { mode: 'kanban', lanes: defaultLanes() },
      notes: '',
    },
  };

  const requests = [];
  const editorEvents = [];
  let workspaceChangeCb = null;

  const dom = createMockDomSandbox({
    search: '?token=tok-kanban',
    wrapNotesEditor: (api) => {
      const origCreate = api.createNotesEditor;
      api.createNotesEditor = (opts) => {
        const entry = {
          ariaLabel: opts.ariaLabel,
          storage: opts.storage,
          initialValue: opts.initialValue,
          fallbackValueAtCreate: opts.fallbackEl ? opts.fallbackEl.value : undefined,
          setValueCalls: [],
          destroyed: 0,
        };
        editorEvents.push(entry);
        const ctrl = origCreate(opts);
        const origSetValue = ctrl.setValue;
        const origDestroy = ctrl.destroy;
        return {
          ...ctrl,
          setValue(text, setOpts) {
            entry.setValueCalls.push(text);
            return origSetValue(text, setOpts);
          },
          destroy() {
            entry.destroyed += 1;
            return origDestroy();
          },
        };
      };
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-1', 'file:///ws-2'],
      onWorkspaceChange: (cb) => {
        workspaceChangeCb = cb;
      },
      // Omit sidecar.fetch so sidecarClient.fetch uses window.fetch + X-Sidecar-Token fallback
    },
  });
  t.after(() => dom.cleanup());

  dom.window.fetch = async (url, options = {}) => {
    const headers = options.headers || {};
    const tokenHeader =
      headers instanceof Headers
        ? headers.get('X-Sidecar-Token')
        : headers['X-Sidecar-Token'] || headers['x-sidecar-token'];
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url, method: options.method || 'GET', tokenHeader, body });

    const ok = (payload) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
    });

    if (url.startsWith('/api/scratchpad?')) {
      const uri = decodeURIComponent(url.split('workspaceUri=')[1] || '');
      return ok(workspaces[uri]);
    }
    if (url.startsWith('/api/files?')) {
      return ok({ files: [], settings: { defaultEditor: 'system', customEditorCommand: '' } });
    }
    if (url === '/api/todos/add') {
      const ws = workspaces[body.workspaceUri];
      const todo = {
        id: `t-${ws.todos.length + 1}`,
        text: body.text,
        ...(body.description ? { description: body.description } : {}),
        ...(body.laneId ? { laneId: body.laneId, order: ws.todos.length } : {}),
        done: false,
        createdAt: '2026-01-04T00:00:00.000Z',
      };
      ws.todos.push(todo);
      return ok(ws);
    }
    if (url === '/api/todos/update') {
      const ws = workspaces[body.workspaceUri];
      const target = ws.todos.find((item) => item.id === body.id);
      if (body.text !== undefined) target.text = body.text;
      if (body.description !== undefined) {
        if (body.description.trim()) target.description = body.description;
        else delete target.description;
      }
      if (body.laneId !== undefined) target.laneId = body.laneId;
      return ok(ws);
    }
    if (url === '/api/todos/move') {
      const ws = workspaces[body.workspaceUri];
      const target = ws.todos.find((item) => item.id === body.id);
      target.laneId = body.laneId;
      target.order = body.index ?? 0;
      target.done = body.laneId === 'lane_done';
      return ok(ws);
    }
    if (url === '/api/board/configure') {
      const ws = workspaces[body.workspaceUri];
      if (!ws.board) {
        ws.board = { mode: 'list', lanes: defaultLanes() };
      }
      if (body.mode) ws.board.mode = body.mode;
      if (body.deleteLane) {
        ws.board.lanes = ws.board.lanes.filter((l) => l.id !== body.deleteLane);
        const migratedCount = 2;
        return ok({ ...ws, migratedCount });
      }
      return ok(ws);
    }
    return ok({});
  };

  await flush();

  // 1. Default List mode renders untouched project cleanly
  const todosSection = dom.document.getElementById('todos-section');
  const todosList = dom.document.getElementById('todos-list');
  const todoAddForm = dom.document.getElementById('todo-add-form');
  const boardWrap = dom.document.getElementById('todos-board-wrap');
  const lanesBtn = dom.document.getElementById('lanes-toggle-btn');
  const listTab = dom.document.getElementById('todos-mode-list');
  const kanbanTab = dom.document.getElementById('todos-mode-kanban');

  assert.equal(todosSection.classList.contains('is-kanban'), false);
  assert.equal(todosList.hidden, false);
  assert.equal(todoAddForm.hidden, false);
  assert.equal(boardWrap.hidden, true);
  assert.equal(lanesBtn.hidden, true);
  assert.equal(listTab.getAttribute('aria-selected'), 'true');
  assert.equal(kanbanTab.getAttribute('aria-selected'), 'false');

  // Progressive disclosure preview appears ONLY on todos with description
  const previews = todosList.querySelectorAll('.todo-desc-preview');
  assert.equal(previews.length, 1);
  assert.equal(previews[0].textContent, 'Bold docs');

  // + Details toggle reveals #todo-desc-input and submits description
  const detailsToggle = dom.document.getElementById('todo-details-toggle');
  const descWrap = dom.document.getElementById('todo-desc-wrap');
  const descInput = dom.document.getElementById('todo-desc-input');
  assert.equal(descWrap.hidden, true);
  detailsToggle.click();
  assert.equal(descWrap.hidden, false);
  assert.equal(detailsToggle.getAttribute('aria-expanded'), 'true');
  dom.document.getElementById('todo-input').value = 'With desc';
  descInput.value = 'Line one details';
  todoAddForm.dispatchEvent({ type: 'submit', preventDefault() {} });
  await flush();
  const addReq = requests.find((r) => r.url === '/api/todos/add');
  assert.deepEqual(addReq.body, {
    workspaceUri: 'file:///ws-1',
    text: 'With desc',
    description: 'Line one details',
  });
  assert.equal(addReq.tokenHeader, 'tok-kanban');

  // 2. Inline List editor initializes with storage: null + fallbackEl.value + setValue
  const editBtns = todosList.querySelectorAll('.todo-edit-btn');
  assert.ok(editBtns.length >= 2);
  editBtns[1].click();
  await flush();
  const inlineEntry = editorEvents[editorEvents.length - 1];
  assert.equal(inlineEntry.storage, null);
  assert.equal(inlineEntry.fallbackValueAtCreate, '**Bold** [docs](https://example.com)');
  assert.equal(inlineEntry.setValueCalls[0], '**Bold** [docs](https://example.com)');

  // Deferred poll while inline List edit is open skips render and flushes on cancel
  workspaces['file:///ws-1'].todos.push({
    id: 't-remote',
    text: 'Remote while editing',
    done: false,
    createdAt: '2026-01-05T00:00:00.000Z',
  });
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  assert.equal(
    todosList.querySelectorAll('.todo-item').some((el) => el.textContent.includes('Remote')),
    false,
  );
  const inlineCancel = todosList.querySelector('.todo-inline-cancel');
  assert.ok(inlineCancel);
  inlineCancel.click();
  await flush();
  assert.ok(inlineEntry.destroyed >= 1);
  assert.ok(
    todosList
      .querySelectorAll('.todo-text')
      .some((el) => el.textContent === 'Remote while editing'),
  );

  // 3. Switching List -> Kanban cancels open inline editor and sends X-Sidecar-Token
  todosList.querySelectorAll('.todo-edit-btn')[0].click();
  await flush();
  const entryBeforeKanban = editorEvents[editorEvents.length - 1];
  kanbanTab.click();
  await flush();

  const cfgKanban = requests.find(
    (r) => r.url === '/api/board/configure' && r.body.mode === 'kanban',
  );
  assert.ok(cfgKanban);
  assert.equal(cfgKanban.tokenHeader, 'tok-kanban');
  assert.ok(entryBeforeKanban.destroyed >= 1);
  assert.equal(todosSection.classList.contains('is-kanban'), true);
  assert.equal(todosList.hidden, true);
  assert.equal(todoAddForm.hidden, true);
  assert.equal(boardWrap.hidden, false);
  assert.equal(lanesBtn.hidden, false);
  assert.equal(kanbanTab.getAttribute('aria-selected'), 'true');
  assert.equal(
    dom.document.getElementById('todos-board').querySelectorAll('.kanban-lane').length,
    3,
  );

  // 4. Remote poll while Kanban card modal is open defers render and flushes on close
  const cardEditBtn = dom.document
    .getElementById('todos-board')
    .querySelector('[aria-label="Edit card"]');
  assert.ok(cardEditBtn);
  cardEditBtn.click();
  await flush();
  assert.ok(dom.document.body.querySelector('.kanban-modal-backdrop'));
  workspaces['file:///ws-1'].todos[0].text = 'Updated remotely';
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  assert.ok(
    !dom.document
      .getElementById('todos-board')
      .querySelectorAll('.kanban-card-title')
      .some((el) => el.textContent === 'Updated remotely'),
  );
  dom.document.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {},
  });
  await flush();
  assert.equal(dom.document.body.querySelector('.kanban-modal-backdrop'), null);
  assert.ok(
    dom.document
      .getElementById('todos-board')
      .querySelectorAll('.kanban-card-title')
      .some((el) => el.textContent === 'Updated remotely'),
  );

  // 5. Deleting a non-empty lane via drawer shows migratedCount toast
  lanesBtn.click();
  assert.equal(dom.document.getElementById('todos-lanes-drawer').hidden, false);
  const deleteLaneBtn = dom.document
    .getElementById('todos-lanes-drawer')
    .querySelector('[aria-label="Delete lane To Do"]');
  assert.ok(deleteLaneBtn);
  deleteLaneBtn.click();
  await flush();
  assert.match(dom.document.getElementById('toast').textContent, /2/);

  // 6. Switching workspace resets open Kanban modal/drawer cleanly
  dom.document.getElementById('todos-board').querySelector('[aria-label="Edit card"]').click();
  await flush();
  assert.ok(dom.document.body.querySelector('.kanban-modal-backdrop'));
  const wsSelect = dom.document.getElementById('workspace-select');
  wsSelect.value = 'file:///ws-2';
  wsSelect.dispatchEvent({ type: 'change' });
  await flush();
  assert.equal(dom.document.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(dom.document.getElementById('todos-lanes-drawer').hidden, true);
  assert.equal(todosSection.classList.contains('is-kanban'), true);

  // 7. Switching back to List restores List UI with zero task loss
  listTab.click();
  await flush();
  assert.equal(todosSection.classList.contains('is-kanban'), false);
  assert.equal(todosList.hidden, false);
  assert.equal(todoAddForm.hidden, false);
  assert.equal(boardWrap.hidden, true);
  assert.equal(lanesBtn.hidden, true);
  assert.ok(
    todosList
      .querySelectorAll('.todo-text')
      .some((el) => el.textContent === 'Second workspace task'),
  );

  // 8. Clearing workspaces resets transient state without throwing
  workspaces['file:///ws-2'].board.mode = 'kanban';
  kanbanTab.click();
  await flush();
  dom.document.getElementById('todos-board').querySelector('[aria-label="Edit card"]').click();
  await flush();
  assert.ok(dom.document.body.querySelector('.kanban-modal-backdrop'));
  workspaceChangeCb([]);
  await flush();
  assert.equal(dom.document.body.querySelector('.kanban-modal-backdrop'), null);
  assert.equal(dom.document.getElementById('empty-state').hidden, false);
});

test('app.js enforces 0x0 hidden-pane detection, 3-tier dynamic polling, and rAF-coalesced wake', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let nowMs = 10000;
  let scratchpadCalls = 0;
  let scratchpadPayload = {
    displayName: 'empty-ws',
    canonicalPath: '/empty-ws',
    links: [],
    todos: [],
    notes: '',
  };

  const dom = createMockDomSandbox({
    innerWidth: 0,
    innerHeight: 0,
    hidden: false,
    dateNow: () => nowMs,
    sidecar: {
      getWorkspaceUris: async () => ['file:///empty-ws'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          scratchpadCalls += 1;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(scratchpadPayload),
          };
        }
        if (url.startsWith('/api/files?')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ files: [], settings: {} }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  // Hidden via 0x0 viewport even though document.hidden === false -> 60000ms cadence
  const latestPollDelay = () => {
    const active = dom.scheduledTimeouts.filter(
      (item) => !item.cancelled && (item.ms === 1500 || item.ms === 3000 || item.ms === 60000),
    );
    return active.length > 0 ? active[active.length - 1].ms : null;
  };
  assert.equal(latestPollDelay(), 60000);

  // Resize events coalesce via rAF; waking from 0x0 refreshes immediately and resets stale baseline
  const callsBeforeWake = scratchpadCalls;
  nowMs += 120000;
  dom.window.innerWidth = 420;
  dom.window.innerHeight = 800;
  dom.window.dispatchEvent({ type: 'resize' });
  dom.window.dispatchEvent({ type: 'resize' });
  assert.equal(scratchpadCalls, callsBeforeWake, 'resize wake must wait for rAF');
  dom.flushRaf();
  await flush();
  assert.equal(scratchpadCalls, callsBeforeWake + 1, 'rAF-coalesced resize wakes once');
  assert.equal(dom.document.getElementById('live-status').classList.contains('stale'), false);
  assert.equal(dom.document.getElementById('live-status-text').hidden, true);
  // Empty scratchpad when visible polls at 3000ms
  assert.equal(latestPollDelay(), 3000);

  // Becoming active (has todo) switches cadence to 1500ms
  scratchpadPayload = {
    ...scratchpadPayload,
    todos: [{ id: 't1', text: 'Active', done: false }],
  };
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  assert.equal(latestPollDelay(), 1500);

  // Transitioning document.hidden -> true switches back to 60000ms
  dom.document.hidden = true;
  dom.document.visibilityState = 'hidden';
  dom.document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(latestPollDelay(), 60000);

  // Waking via visibilitychange resets lastOkAt and refreshes without flashing .stale
  const callsBeforeVisWake = scratchpadCalls;
  nowMs += 180000;
  dom.document.hidden = false;
  dom.document.visibilityState = 'visible';
  dom.document.dispatchEvent({ type: 'visibilitychange' });
  await flush();
  assert.equal(scratchpadCalls, callsBeforeVisWake + 1);
  assert.equal(dom.document.getElementById('live-status').classList.contains('stale'), false);
  assert.equal(latestPollDelay(), 1500);
});

test('app.js shows .live.stale after 4x visible poll interval failures while keeping #save-status intact', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let nowMs = 50000;
  let failPoll = false;

  const dom = createMockDomSandbox({
    dateNow: () => nowMs,
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-live'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          if (failPoll) {
            return {
              ok: false,
              status: 503,
              text: async () => JSON.stringify({ error: 'Offline' }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'ws-live',
                canonicalPath: '/ws-live',
                links: [],
                todos: [{ id: 't1', text: 'Item', done: false }],
                notes: '',
              }),
          };
        }
        if (url.startsWith('/api/files?')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ files: [], settings: {} }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();
  const liveStatus = dom.document.getElementById('live-status');
  const liveText = dom.document.getElementById('live-status-text');
  const saveStatus = dom.document.getElementById('save-status');

  assert.equal(liveStatus.classList.contains('stale'), false);
  assert.equal(liveText.hidden, true);
  assert.equal(saveStatus.textContent, 'Saved');

  // Single failure within 4 * 1500ms stays calm
  failPoll = true;
  nowMs += 4000;
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  assert.equal(liveStatus.classList.contains('stale'), false);
  assert.equal(saveStatus.textContent, 'Saved');

  // Failure past 4 * 1500ms (6000ms) toggles .live.stale and reveals Reconnecting…
  nowMs += 3000;
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  assert.equal(liveStatus.classList.contains('stale'), true);
  assert.equal(liveText.hidden, false);
  assert.equal(liveText.textContent, 'Reconnecting…');
  assert.equal(saveStatus.textContent, 'Saved');

  // Recovery clears .live.stale
  failPoll = false;
  nowMs += 1500;
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  assert.equal(liveStatus.classList.contains('stale'), false);
  assert.equal(liveText.hidden, true);

  // Hidden pane suspends .stale transitions
  failPoll = true;
  dom.document.hidden = true;
  dom.document.visibilityState = 'hidden';
  nowMs += 60000;
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  assert.equal(liveStatus.classList.contains('stale'), false);
});

test('app.js falls back to hidden textarea execCommand copy and opens sandbox-safe Export modal when copy fails', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  const execCalls = [];
  let copiedValue = null;

  // 1. writeText rejects -> execCommand('copy') succeeds -> NO modal, NO window.open
  {
    const dom = createMockDomSandbox({
      clipboard: {
        writeText: async () => {
          throw new Error('Permissions policy blocked clipboard');
        },
      },
      execCommand: (cmd) => {
        execCalls.push(cmd);
        const ta = dom.document.activeElement;
        copiedValue = ta && ta.tagName === 'TEXTAREA' ? ta.value : null;
        return true;
      },
      sidecar: {
        getWorkspaceUris: async () => ['file:///ws-export'],
        fetch: async (url) => {
          if (url.startsWith('/api/scratchpad?')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  displayName: 'Export Demo',
                  canonicalPath: '/ws-export',
                  links: [],
                  todos: [{ id: 't1', text: 'Ship drift fix', done: false }],
                  notes: 'Notes line',
                }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ files: [], settings: {} }),
          };
        },
      },
    });
    t.after(() => dom.cleanup());

    await flush();
    const exportBtn = dom.document.getElementById('export-btn');
    exportBtn.click();
    await flush();

    assert.deepEqual(execCalls, ['copy']);
    assert.match(copiedValue || '', /Ship drift fix/);
    assert.equal(dom.openCalls.length, 0);
    assert.equal(dom.document.body.querySelector('.export-modal'), null);
    assert.equal(exportBtn.textContent, 'Copied!');
  }

  // 2. Both writeText and execCommand fail -> Export modal opens with Download .md popup handoff
  {
    const popupListeners = new Map();
    const popupLinks = [];
    let popupClicked = 0;
    let returnPopup = true;
    const fakePopup = {
      document: {
        body: {
          appendChild: (el) => popupLinks.push(el),
        },
        createElement: () => ({
          href: '',
          download: '',
          click() {
            popupClicked += 1;
          },
          remove() {},
        }),
      },
      location: { href: '' },
      addEventListener: (type, fn) => {
        popupListeners.set(type, fn);
      },
    };

    const dom = createMockDomSandbox({
      execCommand: () => false,
      openImpl: () => (returnPopup ? fakePopup : null),
      sidecar: {
        getWorkspaceUris: async () => ['file:///ws-export-2'],
        fetch: async (url) => {
          if (url.startsWith('/api/scratchpad?')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  displayName: 'Sandbox Export',
                  canonicalPath: '/ws-export-2',
                  links: [],
                  todos: [{ id: 't1', text: 'Verify export', done: false }],
                  notes: 'Body notes',
                }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ files: [], settings: {} }),
          };
        },
      },
    });
    t.after(() => dom.cleanup());

    await flush();
    const exportBtn = dom.document.getElementById('export-btn');
    exportBtn.focus();
    exportBtn.click();
    await flush();

    const backdrop = dom.document.body.querySelector('.kanban-modal-backdrop');
    const modal = dom.document.body.querySelector('.export-modal');
    assert.ok(
      backdrop && modal,
      'Expected body-mounted .export-modal inside .kanban-modal-backdrop',
    );
    assert.equal(modal.getAttribute('role'), 'dialog');
    assert.equal(modal.getAttribute('aria-modal'), 'true');
    const textarea = modal.querySelector('textarea');
    assert.ok(textarea && textarea.value.includes('Verify export'));

    const downloadBtn = modal
      .querySelectorAll('button')
      .find((btn) => btn.textContent === 'Download .md');
    assert.ok(downloadBtn, 'Expected Download .md button in export modal');

    // Popup success: synchronous window.open('', '_blank'), DOM Blob download, revoke on pagehide
    downloadBtn.click();
    assert.deepEqual(dom.openCalls[0], ['', '_blank']);
    assert.equal(popupClicked, 1);
    assert.equal(dom.createdBlobUrls.length, 1);
    assert.equal(popupLinks[0].download, 'Sandbox-Export-scratchpad.md');
    assert.equal(popupLinks[0].href, dom.createdBlobUrls[0].url);
    assert.equal(dom.document.getElementById('toast').textContent, 'Opened download in a new tab');
    assert.equal(dom.revokedBlobUrls.length, 0);
    assert.equal(typeof popupListeners.get('pagehide'), 'function');
    popupListeners.get('pagehide')();
    assert.deepEqual(dom.revokedBlobUrls, [dom.createdBlobUrls[0].url]);

    // Popup blocked -> falls back to document anchor download and revokes on window pagehide
    returnPopup = false;
    const origCreateElement = dom.document.createElement;
    const anchorLinks = [];
    let anchorClicked = 0;
    dom.document.createElement = (tag) => {
      const el = origCreateElement(tag);
      if (tag === 'a') {
        anchorLinks.push(el);
        const origClick = el.click.bind(el);
        el.click = () => {
          anchorClicked += 1;
          origClick();
        };
      }
      return el;
    };
    try {
      downloadBtn.click();
    } finally {
      dom.document.createElement = origCreateElement;
    }
    assert.equal(anchorLinks.length, 1);
    assert.equal(anchorClicked, 1);
    assert.equal(anchorLinks[0].download, 'Sandbox-Export-scratchpad.md');
    assert.equal(anchorLinks[0].href, dom.createdBlobUrls[1].url);
    assert.equal(anchorLinks[0].parentNode, null);
    assert.equal(dom.document.getElementById('toast').textContent, 'Download started');
    dom.window.dispatchEvent({ type: 'pagehide' });
    assert.deepEqual(dom.revokedBlobUrls, [dom.createdBlobUrls[0].url, dom.createdBlobUrls[1].url]);

    // Both popup and anchor unavailable ({ method: 'none', ok: false }) -> shows copy-from-dialog toast
    dom.document.createElement = undefined;
    try {
      downloadBtn.click();
    } finally {
      dom.document.createElement = origCreateElement;
    }
    assert.match(dom.document.getElementById('toast').textContent, /copy/i);

    // Escape closes modal and restores focus to #export-btn
    dom.document.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(dom.document.body.querySelector('.export-modal'), null);
    assert.equal(dom.document.activeElement, exportBtn);
  }
});

test('app.js routes openExternalUrl through window.sidecar.ui.openExternal and stops propagation on roving tabs', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  const hostOpenCalls = [];
  const createCalls = [];
  const requests = [];

  const dom = createMockDomSandbox({
    wrapNotesEditor: (api) => {
      api.createNotesEditor = (opts) => {
        createCalls.push(opts);
        return {
          getValue: () => '',
          setValue: () => {},
          setDisabled: () => {},
          isFocused: () => false,
          destroy: () => {},
        };
      };
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-tabs'],
      ui: {
        openExternal: (url) => {
          hostOpenCalls.push(url);
        },
      },
      fetch: async (url, opts) => {
        requests.push({ url, method: opts?.method || 'GET', body: opts?.body || null });
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Tabs WS',
                canonicalPath: '/ws-tabs',
                links: [],
                todos: [],
                notes: '',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  // openExternalUrl delegates to window.sidecar.ui.openExternal
  assert.equal(createCalls.length, 1);
  createCalls[0].openUrl('https://example.com/via-host');
  assert.deepEqual(hostOpenCalls, ['https://example.com/via-host']);
  assert.equal(dom.openCalls.length, 0);

  // Clicking the already-active List tab sends zero /api/board/configure requests
  dom.document.getElementById('todos-mode-list').click();
  await flush();
  assert.equal(
    requests.filter((r) => r.url === '/api/board/configure').length,
    0,
    'clicking active List tab must not POST /api/board/configure',
  );

  // Roving tab keydown calls preventDefault() and stopPropagation() on both tablists
  for (const [id, key] of [
    ['todos-mode-tabs', 'ArrowRight'],
    ['files-tablist', 'Home'],
  ]) {
    let prevented = false;
    let stopped = false;
    dom.document.getElementById(id).dispatchEvent({
      type: 'keydown',
      key,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    });
    assert.equal(prevented, true, `${id} ${key} should call preventDefault`);
    assert.equal(stopped, true, `${id} ${key} should call stopPropagation`);
  }
  await flush();
});

test('app.js List inline editor handles save error recovery, in-flight Escape guard, deletion, wrapper Escape, click-to-edit, desc row, and Mod+Enter add', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let updateGate = null;
  let failNextUpdate = false;
  let addedTodos = [];
  let workspaceData = {
    displayName: 'Inline WS',
    canonicalPath: '/ws-inline',
    links: [],
    todos: [
      { id: 't1', text: 'First task', description: '**Bold** detail', done: false },
      { id: 't2', text: 'Done task', description: '', done: true },
    ],
    notes: '',
  };
  const inlineEditors = [];

  const dom = createMockDomSandbox({
    wrapNotesEditor: (api) => {
      api.createNotesEditor = (opts) => {
        const entry = {
          value: opts.initialValue || '',
          disabled: false,
          destroyed: 0,
          getValue() {
            return this.value;
          },
          setValue(v) {
            this.value = v;
          },
          setDisabled(d) {
            this.disabled = Boolean(d);
          },
          isFocused: () => false,
          destroy() {
            this.destroyed += 1;
          },
        };
        if (opts.storage === null) {
          inlineEditors.push(entry);
        }
        return entry;
      };
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-inline'],
      fetch: async (url, opts) => {
        const body = opts?.body ? JSON.parse(opts.body) : {};
        if (url.startsWith('/api/scratchpad?')) {
          return { ok: true, status: 200, text: async () => JSON.stringify(workspaceData) };
        }
        if (url === '/api/todos/add') {
          addedTodos.push(body);
          workspaceData.todos.push({
            id: `t-add-${addedTodos.length}`,
            text: body.text,
            description: body.description || '',
            done: false,
          });
          return { ok: true, status: 200, text: async () => JSON.stringify(workspaceData) };
        }
        if (url === '/api/todos/update') {
          if (updateGate) {
            await updateGate;
          }
          if (failNextUpdate) {
            failNextUpdate = false;
            return {
              ok: false,
              status: 500,
              text: async () => JSON.stringify({ error: 'Save failed' }),
            };
          }
          workspaceData.todos = workspaceData.todos.map((item) =>
            item.id === body.id
              ? { ...item, text: body.text, description: body.description ?? item.description }
              : item,
          );
          return { ok: true, status: 200, text: async () => JSON.stringify(workspaceData) };
        }
        if (url === '/api/todos/delete') {
          workspaceData.todos = workspaceData.todos.filter((item) => item.id !== body.id);
          return { ok: true, status: 200, text: async () => JSON.stringify(workspaceData) };
        }
        if (url === '/api/todos/clear-done') {
          workspaceData.todos = workspaceData.todos.filter((item) => !item.done);
          return { ok: true, status: 200, text: async () => JSON.stringify(workspaceData) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  const todosList = dom.document.getElementById('todos-list');

  // Desc preview row renders .todo-desc-row containing .todo-desc-indicator and stripped .todo-desc-preview
  const descRow = todosList.querySelector('.todo-desc-row');
  assert.ok(descRow, 'Expected .todo-desc-row for todo with description');
  assert.ok(descRow.querySelector('.todo-desc-indicator'), 'Expected .todo-desc-indicator');
  assert.equal(descRow.querySelector('.todo-desc-preview')?.textContent, 'Bold detail');

  // Clicking .todo-text opens inline editing (when selection is empty)
  dom.window.getSelection = () => ({ toString: () => '' });
  const firstText = todosList.querySelector('.todo-text');
  firstText.click();
  await flush();
  assert.ok(todosList.querySelector('.todo-inline-editor'), 'click on .todo-text opens editor');

  // Escape on editorWrap cancels editing
  todosList.querySelector('.todo-inline-editor').dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    preventDefault() {},
  });
  await flush();
  assert.equal(todosList.querySelector('.todo-inline-editor'), null);

  // Rejecting POST /api/todos/update keeps editor mounted and re-enabled; Escape ignored while in-flight
  todosList.querySelector('.todo-text').click();
  await flush();
  const editInput = todosList.querySelector('.todo-edit-input');
  editInput.value = 'Updated task';
  let releaseUpdate;
  updateGate = new Promise((resolve) => {
    releaseUpdate = resolve;
  });
  failNextUpdate = true;
  todosList.querySelector('.todo-inline-save').click();
  await flush(5);
  const inFlightEditor = inlineEditors[inlineEditors.length - 1];
  assert.equal(inFlightEditor.disabled, true, 'editor should be disabled while save is in-flight');
  todosList.querySelector('.todo-inline-editor').dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    preventDefault() {},
  });
  assert.ok(
    todosList.querySelector('.todo-inline-editor'),
    'Escape must be ignored while save is in-flight',
  );
  releaseUpdate();
  updateGate = null;
  await flush();
  assert.ok(
    todosList.querySelector('.todo-inline-editor'),
    'failed update keeps inline editor open',
  );
  assert.equal(inFlightEditor.disabled, false, 'failed update re-enables editor');

  // Cancel after failure flushes deferred remote poll
  workspaceData.todos.push({ id: 't-remote', text: 'Remote after fail', done: false });
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();
  todosList.querySelector('.todo-inline-cancel').click();
  await flush();
  assert.ok(
    todosList.querySelectorAll('.todo-text').some((el) => el.textContent === 'Remote after fail'),
  );

  // Deleting the currently-edited todo clears editingTodoId & destroys inline editor
  todosList.querySelector('.todo-text').click();
  await flush();
  const editorBeforeDelete = inlineEditors[inlineEditors.length - 1];
  todosList.querySelector('.todo-delete-btn').click();
  await flush();
  assert.equal(todosList.querySelector('.todo-inline-editor'), null);
  assert.ok(editorBeforeDelete.destroyed >= 1);

  // Clear done on currently-edited done todo clears editingTodoId & destroys inline editor
  const doneItemText = todosList
    .querySelectorAll('.todo-text')
    .find((el) => el.textContent === 'Done task');
  assert.ok(doneItemText);
  doneItemText.click();
  await flush();
  const editorBeforeClear = inlineEditors[inlineEditors.length - 1];
  dom.document.getElementById('clear-done-btn').click();
  await flush();
  assert.equal(todosList.querySelector('.todo-inline-editor'), null);
  assert.ok(editorBeforeClear.destroyed >= 1);

  // Mod+Enter in #todo-desc-input submits #todo-add-form without requestSubmit()
  dom.document.getElementById('todo-input').value = 'From mod enter';
  dom.document.getElementById('todo-desc-input').value = 'Details via hotkey';
  dom.document.getElementById('todo-desc-input').dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    metaKey: true,
    preventDefault() {},
  });
  await flush();
  assert.equal(addedTodos.length, 1);
  assert.equal(addedTodos[0].text, 'From mod enter');
  assert.equal(addedTodos[0].description, 'Details via hotkey');
});

test('app.js 0x0 resize transition without hidden rAF flush sets wasHidden synchronously and wakes cleanly', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let nowMs = 20000;
  let scratchpadCalls = 0;

  const dom = createMockDomSandbox({
    innerWidth: 400,
    innerHeight: 700,
    hidden: false,
    dateNow: () => nowMs,
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-hysteresis'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          scratchpadCalls += 1;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Hysteresis WS',
                canonicalPath: '/ws-hysteresis',
                links: [],
                todos: [{ id: 't1', text: 'Task', done: false }],
                notes: '',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();
  const initialCalls = scratchpadCalls;

  // Transition 400x700 -> 0x0 WITHOUT flushing rAF while hidden
  dom.window.innerWidth = 0;
  dom.window.innerHeight = 0;
  dom.window.dispatchEvent({ type: 'resize' });

  // Advance clock and reopen 400x700 -> resize + flushRaf wakes immediately and resets stale baseline
  nowMs += 120000;
  dom.window.innerWidth = 400;
  dom.window.innerHeight = 700;
  dom.window.dispatchEvent({ type: 'resize' });
  dom.flushRaf();
  await flush();

  assert.equal(scratchpadCalls, initialCalls + 1, 'should wake refresh immediately on reopen');
  assert.equal(dom.document.getElementById('live-status').classList.contains('stale'), false);
});

test('app.js closes export modal & desc wrap on workspace switch/clear and revokes fallback popup on pagehide', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let workspaceChangeCb = null;
  const popupListeners = new Map();
  const fakeFallbackPopup = {
    document: null,
    location: { href: '' },
    addEventListener: (type, fn) => {
      popupListeners.set(type, fn);
    },
  };

  const dom = createMockDomSandbox({
    execCommand: () => false,
    openImpl: () => fakeFallbackPopup,
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-1', 'file:///ws-2'],
      onWorkspaceChange: (cb) => {
        workspaceChangeCb = cb;
      },
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Export WS',
                canonicalPath: '/ws-1',
                links: [],
                todos: [{ id: 't1', text: 'Item', done: false }],
                notes: '',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  // Open details wrap + export modal, verify location fallback binds pagehide revoke via downloadBlobSafe
  dom.document.getElementById('todo-details-toggle').click();
  assert.equal(dom.document.getElementById('todo-desc-wrap').hidden, false);
  dom.document.getElementById('export-btn').click();
  await flush();
  const modal = dom.document.body.querySelector('.export-modal');
  assert.ok(modal);
  const downloadBtn = modal
    .querySelectorAll('button')
    .find((btn) => btn.textContent === 'Download .md');
  downloadBtn.click();
  assert.equal(fakeFallbackPopup.location.href, dom.createdBlobUrls[0].url);
  assert.equal(dom.document.getElementById('toast').textContent, 'Opened download in a new tab');
  assert.equal(typeof popupListeners.get('pagehide'), 'function');
  assert.equal(dom.revokedBlobUrls.length, 0);
  popupListeners.get('pagehide')();
  dom.window.dispatchEvent({ type: 'pagehide' });
  assert.deepEqual(dom.revokedBlobUrls, [dom.createdBlobUrls[0].url]);

  // switchWorkspace closes export modal and collapses #todo-desc-wrap
  const wsSelect = dom.document.getElementById('workspace-select');
  wsSelect.value = 'file:///ws-2';
  wsSelect.dispatchEvent({ type: 'change' });
  await flush();
  assert.equal(dom.document.body.querySelector('.export-modal'), null);
  assert.equal(dom.document.getElementById('todo-desc-wrap').hidden, true);

  // enqueueWorkspaceUris([]) also closes export modal and collapses #todo-desc-wrap
  dom.document.getElementById('todo-details-toggle').click();
  dom.document.getElementById('export-btn').click();
  await flush();
  assert.ok(dom.document.body.querySelector('.export-modal'));
  workspaceChangeCb([]);
  await flush();
  assert.equal(dom.document.body.querySelector('.export-modal'), null);
  assert.equal(dom.document.getElementById('todo-desc-wrap').hidden, true);
});

test('app.js Nearby Bug #1: filesSectionEl ignores non-Files drags and highlights Files drags', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  const dom = createMockDomSandbox({
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-drag'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Drag WS',
                canonicalPath: '/ws-drag',
                links: [],
                todos: [],
                notes: '',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();
  const filesSection = dom.document.getElementById('files-section');
  const dropHint = dom.document.getElementById('files-drop-hint');

  filesSection.dispatchEvent({
    type: 'dragenter',
    dataTransfer: { types: ['text/plain'] },
    preventDefault() {},
  });
  assert.equal(filesSection.classList.contains('is-drag-over'), false);
  assert.equal(dropHint.hidden, true);

  filesSection.dispatchEvent({
    type: 'dragenter',
    dataTransfer: { types: ['Files'] },
    preventDefault() {},
  });
  assert.equal(filesSection.classList.contains('is-drag-over'), true);
  assert.equal(dropHint.hidden, false);

  filesSection.dispatchEvent({
    type: 'dragleave',
    dataTransfer: { types: ['Files'] },
    preventDefault() {},
  });
  assert.equal(filesSection.classList.contains('is-drag-over'), false);
  assert.equal(dropHint.hidden, true);
});

test('app.js Nearby Bug #2: defers flushDeferredTodosRender to next macrotask on kanban interaction blur', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let capturedOpts = null;
  let interactionActive = false;
  let renderCount = 0;

  const dom = createMockDomSandbox({
    wrapBoard: (api) => {
      api.createKanbanBoard = (opts) => {
        capturedOpts = opts;
        return {
          render() {
            renderCount += 1;
          },
          resetTransientState() {},
          toggleLanesDrawer() {},
          isLanesDrawerOpen: () => false,
          isInteractionActive: () => interactionActive,
        };
      };
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-defer'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Defer WS',
                canonicalPath: '/ws-defer',
                links: [],
                todos: [{ id: 't1', text: 'Card', done: false, laneId: 'todo', order: 0 }],
                board: { mode: 'kanban', lanes: [{ id: 'todo', title: 'To Do', role: 'default' }] },
                notes: '',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();
  assert.ok(capturedOpts);

  // Trigger a deferred poll while Kanban interaction is active
  interactionActive = true;
  const rendersBeforePoll = renderCount;
  dom.window.dispatchEvent({ type: 'focus' });
  await flush();

  // Blur interaction: must NOT synchronously call render() on the same tick
  interactionActive = false;
  capturedOpts.onInteractionChange(false);
  assert.equal(
    renderCount,
    rendersBeforePoll,
    'flushDeferredTodosRender must not run synchronously on blur',
  );

  // Flushes cleanly on next macrotask
  await flush(20);
  assert.ok(
    renderCount >= rendersBeforePoll,
    'deferred flush macrotask completes without throwing',
  );
});

test('app.js switches to #error-state on workspace load failure and recovers on Retry click', async (t) => {
  const flushMicrotasks = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let shouldFail = true;
  let scratchpadRequests = 0;

  const dom = createMockDomSandbox({
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-fail'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          scratchpadRequests += 1;
          if (shouldFail) {
            return {
              ok: false,
              status: 500,
              text: async () => JSON.stringify({ error: 'Database unavailable' }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'ws-fail',
                canonicalPath: '/ws-fail',
                links: [],
                todos: [{ id: 't1', text: 'Recovered task', done: false }],
                notes: 'Back online',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flushMicrotasks();

  assert.equal(scratchpadRequests, 1);
  assert.equal(dom.document.getElementById('error-state').hidden, false);
  assert.equal(dom.document.getElementById('error-message').textContent, 'Database unavailable');
  assert.equal(dom.document.getElementById('links-section').hidden, true);
  assert.equal(dom.document.getElementById('todos-section').hidden, true);
  assert.equal(dom.document.getElementById('save-status').textContent, 'Load failed');

  shouldFail = false;
  dom.document.getElementById('error-retry-btn').click();
  await flushMicrotasks();

  assert.equal(scratchpadRequests, 2);
  assert.equal(dom.document.getElementById('error-state').hidden, true);
  assert.equal(dom.document.getElementById('links-section').hidden, false);
  assert.equal(dom.document.getElementById('todos-section').hidden, false);
  assert.equal(dom.document.getElementById('save-status').textContent, 'Saved');
  assert.equal(dom.document.getElementById('notes-input').value, 'Back online');
});

test('app.js sends Content-Type: application/json in standalone postJson, uses textarea copy fallback, and opens export modal on copy failure', async (t) => {
  const flushMicrotasks = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  const fetchCalls = [];
  let execCopyResult = true;
  let execCopyCalls = 0;

  const dom = createMockDomSandbox({
    search: '?workspace=file%3A%2F%2F%2Fws-standalone&token=tok-123',
    clipboard: {
      writeText: async () => {
        throw new Error('Clipboard blocked in sandbox');
      },
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-standalone'],
      // No sidecar.fetch -> standalone mode
    },
  });
  t.after(() => dom.cleanup());

  dom.document.execCommand = (cmd) => {
    if (cmd === 'copy') {
      execCopyCalls += 1;
      return execCopyResult;
    }
    return false;
  };
  dom.window.fetch = async (url, opts = {}) => {
    fetchCalls.push({ url, method: opts.method || 'GET', headers: opts.headers });
    if (url.startsWith('/api/scratchpad?')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            displayName: 'ws-standalone',
            canonicalPath: '/ws-standalone',
            links: [],
            todos: [],
            notes: 'Hello standalone',
          }),
      };
    }
    if (url === '/api/todos/add') {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            displayName: 'ws-standalone',
            canonicalPath: '/ws-standalone',
            links: [],
            todos: [{ id: 't1', text: 'Ship it', done: false }],
            notes: 'Hello standalone',
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ files: [], settings: {} }),
    };
  };

  // Trigger initial load via retry after installing window.fetch
  await flushMicrotasks();
  dom.document.getElementById('error-retry-btn').click();
  await flushMicrotasks();

  // Standalone postJson sends Content-Type: application/json
  const todoInput = dom.document.getElementById('todo-input');
  todoInput.value = 'Ship it';
  dom.document.getElementById('todo-add-form').dispatchEvent({ type: 'submit' });
  await flushMicrotasks();

  const postCall = fetchCalls.find((c) => c.url === '/api/todos/add');
  assert.ok(postCall, 'Expected POST /api/todos/add');
  assert.equal(postCall.headers.get('Content-Type'), 'application/json');
  assert.equal(postCall.headers.get('X-Sidecar-Token'), 'tok-123');

  // Export uses textarea execCommand fallback when clipboard.writeText rejects
  dom.document.getElementById('export-btn').click();
  await flushMicrotasks();
  assert.equal(execCopyCalls, 1);
  assert.equal(dom.document.getElementById('export-btn').textContent, 'Copied!');

  // When both clipboard and execCommand fail, export opens the fallback export modal
  execCopyResult = false;
  dom.document.getElementById('export-btn').click();
  await flushMicrotasks();
  const modal = dom.document.body.querySelector('.export-modal');
  assert.ok(modal, 'Expected fallback export modal to open when copy fails');
});

test('app.js refreshActiveWorkspace starts /api/files and /api/scratchpad concurrently while preserving stale guards and independent error handling', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let initialDone = false;
  let refreshPhase = false;
  let filesRequested = false;
  let scratchpadRequested = false;
  let releaseBarrier;
  let barrierPromise = new Promise((resolve) => {
    releaseBarrier = resolve;
  });
  let failFilesNext = false;

  const dom = createMockDomSandbox({
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-par'],
      fetch: async (url) => {
        if (refreshPhase) {
          if (url.startsWith('/api/files?')) {
            filesRequested = true;
            if (filesRequested && scratchpadRequested) releaseBarrier();
            await Promise.race([
              barrierPromise,
              new Promise((_, reject) =>
                setTimeout(
                  () =>
                    reject(new Error('refreshActiveWorkspace waited for /api/files sequentially')),
                  400,
                ),
              ),
            ]);
            if (failFilesNext) {
              return {
                ok: false,
                status: 500,
                text: async () => JSON.stringify({ error: 'files down' }),
              };
            }
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  files: [
                    {
                      name: 'fresh.md',
                      size: 10,
                      updatedAt: '2026-01-02T00:00:00.000Z',
                      path: '/tmp/fresh.md',
                    },
                  ],
                  settings: {},
                }),
            };
          }
          if (url.startsWith('/api/scratchpad?')) {
            scratchpadRequested = true;
            if (filesRequested && scratchpadRequested) releaseBarrier();
            await Promise.race([
              barrierPromise,
              new Promise((_, reject) =>
                setTimeout(
                  () =>
                    reject(
                      new Error(
                        'refreshActiveWorkspace did not start /api/scratchpad concurrently',
                      ),
                    ),
                  400,
                ),
              ),
            ]);
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  displayName: 'Parallel WS',
                  canonicalPath: '/ws-par',
                  links: [],
                  todos: [{ id: 't1', text: 'Updated Todo', done: false }],
                  notes: 'Updated notes',
                }),
            };
          }
        }

        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Parallel WS',
                canonicalPath: '/ws-par',
                links: [],
                todos: [],
                notes: '',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: [], settings: {} }),
        };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();
  initialDone = true;
  assert.equal(initialDone, true);

  // 1. Concurrent refresh: both /api/files and /api/scratchpad must be in-flight together
  refreshPhase = true;
  dom.window.dispatchEvent({ type: 'focus' });
  await flush(40);
  assert.equal(filesRequested, true);
  assert.equal(scratchpadRequested, true);
  const filesListEl = dom.document.getElementById('files-list');
  assert.ok(filesListEl.children.some((c) => c.className === 'file-row'));

  // 2. Single-request failure does not prevent the other concurrent request from updating
  filesRequested = false;
  scratchpadRequested = false;
  failFilesNext = true;
  barrierPromise = new Promise((resolve) => {
    releaseBarrier = resolve;
  });
  dom.window.dispatchEvent({ type: 'focus' });
  await flush(40);
  assert.equal(filesRequested, true);
  assert.equal(scratchpadRequested, true);
});

test('app.js handleUploadFiles uploads with concurrency <= 4, includeListing: false, aggregates errors, and fetches/renders once', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let activeSaves = 0;
  let maxConcurrentSaves = 0;
  let saveCalls = 0;
  let trailingGetFilesCalls = 0;
  let uploadPhase = false;
  const savePayloads = [];

  const dom = createMockDomSandbox({
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-up'],
      fetch: async (url, opts) => {
        if (url === '/api/files/save' && opts?.method === 'POST') {
          const body = JSON.parse(opts.body);
          savePayloads.push(body);
          saveCalls += 1;
          activeSaves += 1;
          if (activeSaves > maxConcurrentSaves) {
            maxConcurrentSaves = activeSaves;
          }
          await new Promise((r) => setTimeout(r, 15));
          activeSaves -= 1;
          if (body.filename === 'fail-server.txt') {
            return {
              ok: false,
              status: 500,
              text: async () => JSON.stringify({ error: 'disk full' }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                scope: body.scope,
                savedFile: { name: body.filename, size: 4, path: `/tmp/${body.filename}` },
                existedBefore: false,
              }),
          };
        }
        if (url.startsWith('/api/files?')) {
          if (uploadPhase) {
            trailingGetFilesCalls += 1;
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                files: savePayloads
                  .filter((p) => p.filename !== 'fail-server.txt')
                  .map((p) => ({
                    name: p.filename,
                    size: 4,
                    updatedAt: '2026-01-01T00:00:00.000Z',
                    path: `/tmp/${p.filename}`,
                  })),
                settings: {},
              }),
          };
        }
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Upload WS',
                canonicalPath: '/ws-up',
                links: [],
                todos: [],
                notes: '',
              }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  // Instrument filesListEl.removeChild to count renderFiles() rebuilds during upload
  const filesListEl = dom.document.getElementById('files-list');
  let renderRebuilds = 0;
  const origAppendChild = filesListEl.appendChild.bind(filesListEl);
  const origRemoveChild = filesListEl.removeChild.bind(filesListEl);
  let clearedThisPass = false;
  filesListEl.removeChild = (child) => {
    if (!clearedThisPass) {
      clearedThisPass = true;
      renderRebuilds += 1;
      queueMicrotask(() => {
        clearedThisPass = false;
      });
    }
    return origRemoveChild(child);
  };
  filesListEl.appendChild = origAppendChild;

  const makeMockFile = (name, size = 4) => ({
    name,
    size,
    async arrayBuffer() {
      return new Uint8Array([1, 2, 3, 4]).buffer;
    },
  });

  const batch = [
    ...Array.from({ length: 10 }, (_, i) => makeMockFile(`file-${i}.txt`)),
    makeMockFile('too-large.bin', 11 * 1024 * 1024),
    makeMockFile('fail-server.txt'),
  ];

  uploadPhase = true;
  const uploadInput = dom.document.getElementById('file-upload-input');
  uploadInput.files = batch;
  await uploadInput.dispatchEvent({ type: 'change' });
  await flush(150);

  // 10 valid + 1 server-failed = 11 POSTs (oversized skipped client-side)
  assert.equal(saveCalls, 11);
  assert.ok(maxConcurrentSaves > 1, `Expected concurrent uploads, saw max=${maxConcurrentSaves}`);
  assert.ok(maxConcurrentSaves <= 4, `Expected concurrency <= 4, saw max=${maxConcurrentSaves}`);
  for (const payload of savePayloads) {
    assert.equal(payload.includeListing, false);
  }
  assert.equal(trailingGetFilesCalls, 1, 'Expected exactly one trailing GET /api/files');
  assert.equal(renderRebuilds, 1, 'Expected exactly one renderFiles() rebuild after batch');

  const statusEl = dom.document.getElementById('files-status');
  assert.match(statusEl.textContent, /too-large\.bin.*exceeds 10 MB limit/);
  assert.match(statusEl.textContent, /fail-server\.txt.*disk full/);
});

test('createNotesAutosaver defers getter evaluation until flush and captures notes synchronously before reset', async () => {
  const saved = [];
  let editorText = 'initial';
  let getterCalls = 0;
  const readEditor = () => {
    getterCalls += 1;
    return editorText;
  };

  const autosaver = createNotesAutosaver({
    delayMs: 30,
    saveFn: async (workspaceUri, notes) => {
      saved.push({ workspaceUri, notes });
    },
  });

  // 200 rapid keystrokes invoke getter 0 times until the debounce timer flushes once
  for (let i = 0; i < 200; i += 1) {
    editorText = `draft-${i}`;
    autosaver.schedule('file:///proj-a', readEditor);
  }
  assert.equal(getterCalls, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(getterCalls, 1);
  assert.deepEqual(saved, [{ workspaceUri: 'file:///proj-a', notes: 'draft-199' }]);

  // Explicit flush captures editor text synchronously before caller clears editor
  editorText = 'unsaved before switch';
  autosaver.schedule('file:///proj-a', readEditor);
  const flushPromise = autosaver.flush();
  editorText = '';
  await flushPromise;
  assert.equal(getterCalls, 2);
  assert.deepEqual(saved[1], { workspaceUri: 'file:///proj-a', notes: 'unsaved before switch' });
});

test('app.js pauses hidden runPollTick requests, sends conditional tokens, and skips work on 304 and compact unchanged responses', async (t) => {
  const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  let nowMs = 10000;
  const requests = [];
  let scratchpadVersion = 's:ws:1';
  const filesVersion = 'f:project:ws:1';
  let returnCompactMode = false;
  let scratchpadPayload = {
    displayName: 'ws-cond',
    canonicalPath: '/ws-cond',
    links: [],
    todos: [{ id: 't1', text: 'Task 1', done: false }],
    notes: 'Hello notes',
    version: scratchpadVersion,
  };
  const filesPayload = {
    scope: 'project',
    files: [{ name: 'a.md', size: 10, updatedAt: '2026-01-01T00:00:00.000Z', path: '/ws/a.md' }],
    settings: { defaultEditor: 'code', customEditorCommand: '' },
    version: filesVersion,
  };

  let setDisabledCalls = 0;
  let getValueCalls = 0;
  let lastSetValue = '';

  const dom = createMockDomSandbox({
    dateNow: () => nowMs,
    wrapNotesEditor: (api) => {
      const origCreate = api.createNotesEditor;
      api.createNotesEditor = (opts) => {
        const ctrl = origCreate(opts);
        const origGetValue = ctrl.getValue;
        const origSetValue = ctrl.setValue;
        const origSetDisabled = ctrl.setDisabled;
        return {
          ...ctrl,
          getValue() {
            getValueCalls += 1;
            return origGetValue();
          },
          setValue(v, setOpts) {
            lastSetValue = String(v ?? '');
            return origSetValue(v, setOpts);
          },
          setDisabled(d) {
            setDisabledCalls += 1;
            return origSetDisabled(d);
          },
        };
      };
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-cond'],
      fetch: async (url, options = {}) => {
        const headers = options?.headers || {};
        const ifNoneMatch =
          typeof headers.get === 'function'
            ? headers.get('if-none-match')
            : headers['If-None-Match'] || headers['if-none-match'] || null;
        requests.push({ url, ifNoneMatch });

        if (url.startsWith('/api/scratchpad?')) {
          const params = new URLSearchParams(url.split('?')[1] || '');
          const matched =
            params.get('version') === scratchpadVersion || ifNoneMatch === `"${scratchpadVersion}"`;
          if (matched) {
            if (returnCompactMode) {
              return {
                ok: true,
                status: 200,
                headers: {
                  get: (k) => (k.toLowerCase() === 'etag' ? `"${scratchpadVersion}"` : null),
                },
                text: async () => JSON.stringify({ unchanged: true, version: scratchpadVersion }),
              };
            }
            return {
              ok: true,
              status: 304,
              headers: {
                get: (k) => (k.toLowerCase() === 'etag' ? `"${scratchpadVersion}"` : null),
              },
              text: async () => {
                throw new Error('Should not read body on 304');
              },
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'etag' ? `"${scratchpadVersion}"` : null) },
            text: async () => JSON.stringify({ ...scratchpadPayload, version: scratchpadVersion }),
          };
        }

        if (url.startsWith('/api/files?')) {
          const params = new URLSearchParams(url.split('?')[1] || '');
          const matched =
            params.get('version') === filesVersion || ifNoneMatch === `"${filesVersion}"`;
          if (matched) {
            if (returnCompactMode) {
              return {
                ok: true,
                status: 200,
                headers: { get: (k) => (k.toLowerCase() === 'etag' ? `"${filesVersion}"` : null) },
                text: async () => JSON.stringify({ unchanged: true, version: filesVersion }),
              };
            }
            return {
              ok: true,
              status: 304,
              headers: { get: (k) => (k.toLowerCase() === 'etag' ? `"${filesVersion}"` : null) },
              text: async () => {
                throw new Error('Should not read body on 304');
              },
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'etag' ? `"${filesVersion}"` : null) },
            text: async () => JSON.stringify({ ...filesPayload, version: filesVersion }),
          };
        }

        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  // Initial load passes includeSettings=1 for /api/files
  const initialFilesReq = requests.find((r) => r.url.startsWith('/api/files?'));
  assert.ok(initialFilesReq.url.includes('includeSettings=1'));

  const getPollTimer = () => {
    const active = dom.scheduledTimeouts.filter(
      (item) => !item.cancelled && (item.ms === 1500 || item.ms === 3000 || item.ms === 60000),
    );
    return active[active.length - 1];
  };

  // Visible idle poll tick receives 304 -> sends version + If-None-Match + includeSettings=0,
  // skips setDisabled and getValue (renderNotes), and keeps live status healthy
  requests.length = 0;
  setDisabledCalls = 0;
  getValueCalls = 0;
  nowMs += 2000;
  getPollTimer().fn();
  await flush();

  assert.equal(requests.length, 2);
  const pollFiles = requests.find((r) => r.url.startsWith('/api/files?'));
  const pollScratch = requests.find((r) => r.url.startsWith('/api/scratchpad?'));
  assert.ok(pollFiles.url.includes('includeSettings=0'));
  assert.ok(pollFiles.url.includes(`version=${encodeURIComponent(filesVersion)}`));
  assert.equal(pollFiles.ifNoneMatch, `"${filesVersion}"`);
  assert.ok(pollScratch.url.includes(`version=${encodeURIComponent(scratchpadVersion)}`));
  assert.equal(pollScratch.ifNoneMatch, `"${scratchpadVersion}"`);
  assert.equal(setDisabledCalls, 0);
  assert.equal(getValueCalls, 0);
  assert.equal(dom.document.getElementById('live-status').classList.contains('stale'), false);

  // SidecarApp compact { unchanged: true } also skips setDisabled and renderNotes
  returnCompactMode = true;
  requests.length = 0;
  nowMs += 2000;
  getPollTimer().fn();
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(setDisabledCalls, 0);
  assert.equal(getValueCalls, 0);
  assert.equal(dom.document.getElementById('live-status').classList.contains('stale'), false);

  // Hidden panel sends ZERO requests when poll timer fires
  dom.document.hidden = true;
  dom.document.visibilityState = 'hidden';
  dom.document.dispatchEvent({ type: 'visibilitychange' });
  requests.length = 0;
  const hiddenTimer = getPollTimer();
  assert.equal(hiddenTimer.ms, 60000);
  hiddenTimer.fn();
  await flush();
  assert.equal(requests.length, 0, 'Hidden runPollTick must send zero HTTP requests');

  // External change while hidden -> returning to visibility refreshes immediately with 200
  scratchpadVersion = 's:ws:2';
  scratchpadPayload = { ...scratchpadPayload, notes: 'External MCP update' };
  dom.document.hidden = false;
  dom.document.visibilityState = 'visible';
  dom.document.dispatchEvent({ type: 'visibilitychange' });
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(lastSetValue, 'External MCP update');
});

test('public/index.html declares role="tabpanel" and aria-labelledby on todo and file panels', () => {
  const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
  assert.match(
    html,
    /<ul id="todos-list"[^>]*role="tabpanel"[^>]*aria-labelledby="todos-mode-list"/,
  );
  assert.match(
    html,
    /<div id="todos-board-wrap"[^>]*role="tabpanel"[^>]*aria-labelledby="todos-mode-kanban"/,
  );
  assert.match(
    html,
    /<ul id="files-list"[^>]*role="tabpanel"[^>]*aria-labelledby="files-tab-project"/,
  );
});

test('app.js restores inline form focus, focuses editor settings select, updates files tabpanel aria-labelledby, and avoids stealing focus on programmatic closes', async (t) => {
  const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  const scratchpad = {
    displayName: 'Focus WS',
    canonicalPath: '/ws-focus',
    links: [],
    todos: [],
    notes: '',
  };
  let workspaces = ['file:///ws-focus'];
  let onWsChange = null;

  const dom = createMockDomSandbox({
    sidecar: {
      getWorkspaceUris: async () => workspaces,
      onWorkspaceChange: (cb) => {
        onWsChange = cb;
      },
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          return { ok: true, status: 200, text: async () => JSON.stringify(scratchpad) };
        }
        if (url === '/api/links/add') {
          return { ok: true, status: 200, text: async () => JSON.stringify(scratchpad) };
        }
        if (url.startsWith('/api/files?')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ files: [], settings: { defaultEditor: 'system' } }),
          };
        }
        if (url === '/api/files/save' || url === '/api/files/import') {
          return { ok: true, status: 200, text: async () => JSON.stringify({ files: [] }) };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  // 1. renderFilesTabs updates #files-list aria-labelledby
  const filesListEl = dom.document.getElementById('files-list');
  assert.equal(filesListEl.getAttribute('aria-labelledby'), 'files-tab-project');
  dom.document.getElementById('files-tab-global').dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(filesListEl.getAttribute('aria-labelledby'), 'files-tab-global');
  dom.document.getElementById('files-tab-project').dispatchEvent({ type: 'click' });
  await flush();
  assert.equal(filesListEl.getAttribute('aria-labelledby'), 'files-tab-project');

  // 2. Link form: Escape (with stopPropagation), Cancel, and submit restore focus to toggle button
  const toggleLinkBtn = dom.document.getElementById('toggle-link-form-btn');
  const linkForm = dom.document.getElementById('link-form');
  const linkUrlInput = dom.document.getElementById('link-url-input');
  const linkCancelBtn = dom.document.getElementById('link-cancel-btn');

  toggleLinkBtn.dispatchEvent({ type: 'click' });
  assert.equal(linkForm.hidden, false);
  const linkEscEvent = { type: 'keydown', key: 'Escape' };
  linkForm.dispatchEvent(linkEscEvent);
  assert.equal(linkEscEvent.defaultPrevented, true);
  assert.equal(linkEscEvent.propagationStopped, true);
  assert.equal(linkForm.hidden, true);
  assert.equal(dom.document.activeElement, toggleLinkBtn);

  toggleLinkBtn.dispatchEvent({ type: 'click' });
  linkCancelBtn.dispatchEvent({ type: 'click' });
  assert.equal(dom.document.activeElement, toggleLinkBtn);

  toggleLinkBtn.dispatchEvent({ type: 'click' });
  linkUrlInput.value = 'https://example.com';
  await linkForm.dispatchEvent({ type: 'submit' });
  await flush();
  assert.equal(linkForm.hidden, true);
  assert.equal(dom.document.activeElement, toggleLinkBtn);

  // 3. New file form: Escape (with stopPropagation), Cancel, and submit restore focus
  const fileNewBtn = dom.document.getElementById('file-new-btn');
  const fileNewForm = dom.document.getElementById('file-new-form');
  const fileNewName = dom.document.getElementById('file-new-name-input');
  const fileNewCancel = dom.document.getElementById('file-new-cancel-btn');

  fileNewBtn.dispatchEvent({ type: 'click' });
  const newFileEsc = { type: 'keydown', key: 'Escape' };
  fileNewForm.dispatchEvent(newFileEsc);
  assert.equal(newFileEsc.defaultPrevented, true);
  assert.equal(newFileEsc.propagationStopped, true);
  assert.equal(dom.document.activeElement, fileNewBtn);

  fileNewBtn.dispatchEvent({ type: 'click' });
  fileNewCancel.dispatchEvent({ type: 'click' });
  assert.equal(dom.document.activeElement, fileNewBtn);

  fileNewBtn.dispatchEvent({ type: 'click' });
  fileNewName.value = 'plan.md';
  await fileNewForm.dispatchEvent({ type: 'submit' });
  await flush();
  assert.equal(dom.document.activeElement, fileNewBtn);

  // 4. Path import form: Escape (with stopPropagation), Cancel, and submit restore focus
  const filePathBtn = dom.document.getElementById('file-path-btn');
  const filePathForm = dom.document.getElementById('file-path-form');
  const filePathInput = dom.document.getElementById('file-path-input');
  const filePathCancel = dom.document.getElementById('file-path-cancel-btn');

  filePathBtn.dispatchEvent({ type: 'click' });
  const pathEsc = { type: 'keydown', key: 'Escape' };
  filePathForm.dispatchEvent(pathEsc);
  assert.equal(pathEsc.defaultPrevented, true);
  assert.equal(pathEsc.propagationStopped, true);
  assert.equal(dom.document.activeElement, filePathBtn);

  filePathBtn.dispatchEvent({ type: 'click' });
  filePathCancel.dispatchEvent({ type: 'click' });
  assert.equal(dom.document.activeElement, filePathBtn);

  filePathBtn.dispatchEvent({ type: 'click' });
  filePathInput.value = '/tmp/notes.md';
  await filePathForm.dispatchEvent({ type: 'submit' });
  await flush();
  assert.equal(dom.document.activeElement, filePathBtn);

  // 5. Editor settings panel: initial focus on #editor-default-select & Escape restores focus
  const editorSettingsBtn = dom.document.getElementById('editor-settings-btn');
  const editorSettingsPanel = dom.document.getElementById('editor-settings-panel');
  const editorDefaultSelect = dom.document.getElementById('editor-default-select');

  editorSettingsBtn.dispatchEvent({ type: 'click' });
  assert.equal(editorSettingsPanel.hidden, false);
  assert.equal(dom.document.activeElement, editorDefaultSelect);

  const editorEsc = { type: 'keydown', key: 'Escape' };
  editorSettingsPanel.dispatchEvent(editorEsc);
  assert.equal(editorEsc.defaultPrevented, true);
  assert.equal(editorEsc.propagationStopped, true);
  assert.equal(editorSettingsPanel.hidden, true);
  assert.equal(dom.document.activeElement, editorSettingsBtn);

  // 6. Programmatic closes do NOT steal focus from newly opened forms or workspace clears
  fileNewBtn.dispatchEvent({ type: 'click' });
  assert.equal(dom.document.activeElement, fileNewName);
  filePathBtn.dispatchEvent({ type: 'click' });
  assert.equal(fileNewForm.hidden, true);
  assert.equal(dom.document.activeElement, filePathInput);

  editorSettingsBtn.dispatchEvent({ type: 'click' });
  assert.equal(filePathForm.hidden, true);
  assert.equal(dom.document.activeElement, editorDefaultSelect);

  // Clear workspaces while link form and editor settings are open
  toggleLinkBtn.dispatchEvent({ type: 'click' });
  const otherTarget = dom.document.getElementById('todo-input');
  otherTarget.focus();
  workspaces = [];
  assert.ok(typeof onWsChange === 'function', 'Expected onWorkspaceChange listener');
  onWsChange([]);
  await flush(50);
  assert.equal(linkForm.hidden, true);
  assert.equal(editorSettingsPanel.hidden, true);
  assert.equal(dom.document.activeElement, otherTarget);
});

test('app.js traps Tab/Shift+Tab in export modal and handles file menu Escape in capture phase with stopPropagation', async (t) => {
  const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  const dom = createMockDomSandbox({
    execCommand: () => false,
    clipboardWrite: async () => {
      throw new Error('Blocked');
    },
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-trap'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Trap WS',
                canonicalPath: '/ws-trap',
                links: [],
                todos: [{ id: 't1', text: 'Ship fix', done: false }],
                notes: 'Notes body',
              }),
          };
        }
        if (url.startsWith('/api/files?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                files: [
                  {
                    name: 'guide.md',
                    size: 120,
                    updatedAt: '2026-01-01T00:00:00.000Z',
                    path: '/ws-trap/guide.md',
                  },
                ],
                settings: { defaultEditor: 'system' },
              }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  // 1. Export modal focus trap
  const exportBtn = dom.document.getElementById('export-btn');
  exportBtn.focus();
  await exportBtn.dispatchEvent({ type: 'click' });
  await flush();

  const modalEl = dom.document.querySelector('.export-modal');
  assert.ok(modalEl, 'Expected export modal to open');
  assert.equal(modalEl.getAttribute('tabindex'), '-1');

  const buttons = modalEl.querySelectorAll('button');
  const firstBtn = buttons[0];
  const lastBtn = buttons[buttons.length - 1];

  lastBtn.focus();
  const tabWrap = dom.document.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: false });
  assert.equal(tabWrap.defaultPrevented, true);
  assert.equal(tabWrap.propagationStopped, true);
  assert.equal(dom.document.activeElement, firstBtn);

  firstBtn.focus();
  const shiftTabWrap = dom.document.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true });
  assert.equal(shiftTabWrap.defaultPrevented, true);
  assert.equal(shiftTabWrap.propagationStopped, true);
  assert.equal(dom.document.activeElement, lastBtn);

  // Close export modal via Escape
  const exportEsc = dom.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(exportEsc.defaultPrevented, true);
  assert.equal(exportEsc.propagationStopped, true);
  assert.equal(dom.document.querySelector('.export-modal'), null);
  assert.equal(dom.document.activeElement, exportBtn);

  // 2. File menu arrow key stopPropagation and capture-phase Escape
  const filesListEl = dom.document.getElementById('files-list');
  const menuToggleBtn = filesListEl.querySelector('.open-split-toggle');
  assert.ok(menuToggleBtn, 'Expected file open menu toggle button');
  menuToggleBtn.dispatchEvent({ type: 'click' });
  await flush();

  const menuEl = filesListEl.querySelector('[role="menu"]');
  assert.ok(menuEl, 'Expected file menu to render');
  const menuItems = menuEl.querySelectorAll('[role="menuitem"]');
  assert.ok(menuItems.length >= 2);
  assert.equal(dom.document.activeElement, menuItems[0]);

  const arrowDownEvent = { type: 'keydown', key: 'ArrowDown' };
  menuEl.dispatchEvent(arrowDownEvent);
  assert.equal(arrowDownEvent.defaultPrevented, true);
  assert.equal(arrowDownEvent.propagationStopped, true);
  assert.equal(dom.document.activeElement, menuItems[1]);

  // Attach a bubbling Escape listener on the focused menu item; capture listener on document must run first and stopPropagation
  let bubbleReached = false;
  menuItems[1].addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      bubbleReached = true;
    }
  });
  const menuEscEvent = { type: 'keydown', key: 'Escape' };
  menuItems[1].dispatchEvent(menuEscEvent);
  assert.equal(menuEscEvent.defaultPrevented, true);
  assert.equal(menuEscEvent.propagationStopped, true);
  assert.equal(
    bubbleReached,
    false,
    'Capture-phase Escape listener should stop propagation before bubbling',
  );
  assert.equal(filesListEl.querySelector('[role="menu"]'), null);
  const restoredToggleBtn = filesListEl.querySelector('.open-split-toggle');
  assert.equal(dom.document.activeElement, restoredToggleBtn);
});

test('app.js closes .open-with-menu on Tab, Shift+Tab, and focusout to an external element', async (t) => {
  const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  const dom = createMockDomSandbox({
    sidecar: {
      getWorkspaceUris: async () => ['file:///ws-menu-tab'],
      fetch: async (url) => {
        if (url.startsWith('/api/scratchpad?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                displayName: 'Menu Tab WS',
                canonicalPath: '/ws-menu-tab',
                links: [],
                todos: [],
                notes: '',
              }),
          };
        }
        if (url.startsWith('/api/files?')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                files: [
                  {
                    name: 'guide.md',
                    size: 120,
                    updatedAt: '2026-01-01T00:00:00.000Z',
                    path: '/ws-menu-tab/guide.md',
                  },
                ],
                settings: { defaultEditor: 'system' },
              }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      },
    },
  });
  t.after(() => dom.cleanup());

  await flush();

  const filesListEl = dom.document.getElementById('files-list');
  const openMenu = async () => {
    const toggleBtn = filesListEl.querySelector('.open-split-toggle');
    assert.ok(toggleBtn, 'Expected file open menu toggle button');
    toggleBtn.dispatchEvent({ type: 'click' });
    await flush();
    const menuEl = filesListEl.querySelector('[role="menu"]');
    assert.ok(menuEl, 'Expected file menu to render');
    const items = menuEl.querySelectorAll('[role="menuitem"]');
    assert.ok(items.length >= 2);
    return { menuEl, items };
  };

  // 1. Tab closes menu and restores focus to .open-split-toggle
  {
    const { items } = await openMenu();
    const tabEv = { type: 'keydown', key: 'Tab', shiftKey: false };
    items[0].dispatchEvent(tabEv);
    assert.equal(filesListEl.querySelector('[role="menu"]'), null);
    assert.equal(dom.document.activeElement, filesListEl.querySelector('.open-split-toggle'));
  }

  // 2. Shift+Tab closes menu and restores focus to .open-split-toggle
  {
    const { items } = await openMenu();
    const shiftTabEv = { type: 'keydown', key: 'Tab', shiftKey: true };
    items[0].dispatchEvent(shiftTabEv);
    assert.equal(filesListEl.querySelector('[role="menu"]'), null);
    assert.equal(dom.document.activeElement, filesListEl.querySelector('.open-split-toggle'));
  }

  // 3. focusout to another item inside the menu keeps menu open; focusout outside closes it
  {
    const { menuEl, items } = await openMenu();
    items[0].dispatchEvent({ type: 'focusout', relatedTarget: items[1] });
    assert.equal(filesListEl.querySelector('[role="menu"]'), menuEl);

    const externalEl = dom.document.getElementById('todo-input');
    items[1].dispatchEvent({ type: 'focusout', relatedTarget: externalEl });
    assert.equal(filesListEl.querySelector('[role="menu"]'), null);
  }
});

test('app.js delegates workspace startup, standalone query fallbacks, conversation metadata, and onWorkspaceChange to sidecarClient', async (t) => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

  const createWorkspaceFetch = (requestedUris) => async (url) => {
    if (url.startsWith('/api/scratchpad')) {
      const parsed = new URL(url, 'http://127.0.0.1');
      const uri = parsed.searchParams.get('workspaceUri') || '';
      requestedUris.push(uri);
      const name = uri.split('/').filter(Boolean).pop() || 'workspace';
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            displayName: name,
            canonicalPath: uri.replace(/^file:\/\//, ''),
            links: [],
            todos: [],
            notes: '',
          }),
      };
    }
    if (url.startsWith('/api/files?')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            files: [],
            settings: { defaultEditor: 'system', customEditorCommand: '' },
          }),
      };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };

  // 1. Standalone ?workspace= query parameter loads without window.sidecar
  {
    const requestedUris = [];
    const dom = createMockDomSandbox({
      search: '?workspace=file%3A%2F%2F%2Ftmp%2Fstandalone-ws',
      sidecar: null,
      fetchImpl: createWorkspaceFetch(requestedUris),
    });
    t.after(() => dom.cleanup());

    await flush();

    assert.deepEqual(requestedUris, ['file:///tmp/standalone-ws']);
    assert.equal(dom.document.getElementById('loading-state').hidden, true);
    assert.equal(dom.document.getElementById('empty-state').hidden, true);
    assert.equal(dom.document.getElementById('app-shell').hidden, false);
    assert.equal(dom.document.getElementById('project-name').textContent, 'standalone-ws');
  }

  // 2. Standalone ?workspaceUri= query parameter loads without window.sidecar
  {
    const requestedUris = [];
    const dom = createMockDomSandbox({
      search: '?workspaceUri=file%3A%2F%2F%2Ftmp%2Fstandalone-uri',
      sidecar: null,
      fetchImpl: createWorkspaceFetch(requestedUris),
    });
    t.after(() => dom.cleanup());

    await flush();

    assert.deepEqual(requestedUris, ['file:///tmp/standalone-uri']);
    assert.equal(dom.document.getElementById('loading-state').hidden, true);
    assert.equal(dom.document.getElementById('empty-state').hidden, true);
    assert.equal(dom.document.getElementById('app-shell').hidden, false);
    assert.equal(dom.document.getElementById('project-name').textContent, 'standalone-uri');
  }

  // 3. When getWorkspaceUris returns empty (or rejects), falls back to conversation metadata without empty flash
  {
    const requestedUris = [];
    const metadataCalls = [];
    let resolveMeta;
    const dom = createMockDomSandbox({
      sidecar: {
        conversationId: 'conv-empty-fallback',
        fetch: createWorkspaceFetch(requestedUris),
        getWorkspaceUris: async () => [],
        agent: {
          getConversationMetadata: (cid) => {
            metadataCalls.push(cid);
            return new Promise((resolve) => {
              resolveMeta = resolve;
            });
          },
        },
      },
    });
    t.after(() => dom.cleanup());

    await flush();
    // While metadata is still pending, stay in loading state (no premature empty flash)
    assert.deepEqual(metadataCalls, ['conv-empty-fallback']);
    assert.equal(dom.document.getElementById('loading-state').hidden, false);
    assert.equal(dom.document.getElementById('empty-state').hidden, true);

    resolveMeta({
      response: {
        conversationMetadata: {
          metadata: {
            workspaceUris: ['file:///tmp/from-conversation'],
          },
        },
      },
    });
    await flush();

    assert.deepEqual(requestedUris, ['file:///tmp/from-conversation']);
    assert.equal(dom.document.getElementById('loading-state').hidden, true);
    assert.equal(dom.document.getElementById('empty-state').hidden, true);
    assert.equal(dom.document.getElementById('app-shell').hidden, false);
  }

  // 4. When getWorkspaceUris rejects, catches as [] and still falls back to conversation metadata
  {
    const requestedUris = [];
    const dom = createMockDomSandbox({
      sidecar: {
        conversationId: 'conv-after-reject',
        fetch: createWorkspaceFetch(requestedUris),
        getWorkspaceUris: async () => {
          throw new Error('bridge unavailable');
        },
        agent: {
          getConversationMetadata: async () => ({
            response: {
              conversationMetadata: {
                metadata: {
                  workspaceUris: ['file:///tmp/after-reject'],
                },
              },
            },
          }),
        },
      },
    });
    t.after(() => dom.cleanup());

    await flush();

    assert.deepEqual(requestedUris, ['file:///tmp/after-reject']);
    assert.equal(dom.document.getElementById('app-shell').hidden, false);
  }

  // 5. Metadata rejection surfaces error detail in empty-state description
  {
    const dom = createMockDomSandbox({
      sidecar: {
        conversationId: 'conv-meta-error',
        getWorkspaceUris: async () => [],
        agent: {
          getConversationMetadata: async () => {
            throw new Error('metadata RPC timeout');
          },
        },
      },
    });
    t.after(() => dom.cleanup());

    await flush();

    assert.equal(dom.document.getElementById('loading-state').hidden, true);
    assert.equal(dom.document.getElementById('empty-state').hidden, false);
    assert.match(
      dom.document.getElementById('empty-description').textContent,
      /Unable to read workspace metadata \((?:Error: )?metadata RPC timeout\)/,
    );
  }

  // 6. onWorkspaceChange respects hasHostWorkspace guard and handles live workspace transitions
  {
    const requestedUris = [];
    let workspaceListener = null;
    const dom = createMockDomSandbox({
      sidecar: {
        conversationId: 'conv-live-ws',
        fetch: createWorkspaceFetch(requestedUris),
        getWorkspaceUris: async () => [],
        onWorkspaceChange: (cb) => {
          workspaceListener = cb;
          return () => {};
        },
        agent: {
          getConversationMetadata: async () => ({
            response: {
              conversationMetadata: {
                metadata: {
                  workspaceUris: ['file:///tmp/conv-initial'],
                },
              },
            },
          }),
        },
      },
    });
    t.after(() => dom.cleanup());

    await flush();
    assert.equal(typeof workspaceListener, 'function');
    assert.deepEqual(requestedUris, ['file:///tmp/conv-initial']);
    assert.equal(dom.document.getElementById('app-shell').hidden, false);

    // Empty onWorkspaceChange before any host workspace is ignored (preserves conversation workspace)
    workspaceListener([]);
    await flush();
    assert.equal(dom.document.getElementById('app-shell').hidden, false);
    assert.equal(dom.document.getElementById('empty-state').hidden, true);

    // Non-empty onWorkspaceChange switches workspace and arms hasHostWorkspace
    workspaceListener(['file:///tmp/host-switched']);
    await flush();
    assert.deepEqual(requestedUris, ['file:///tmp/conv-initial', 'file:///tmp/host-switched']);
    assert.equal(dom.document.getElementById('project-name').textContent, 'host-switched');
    assert.equal(dom.document.getElementById('app-shell').hidden, false);

    // Subsequent empty onWorkspaceChange clears to empty state
    workspaceListener([]);
    await flush();
    assert.equal(dom.document.getElementById('empty-state').hidden, false);
    assert.equal(dom.document.getElementById('app-shell').hidden, true);
  }
});
