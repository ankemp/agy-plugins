import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import * as boardSchema from '../board-schema.mjs';

const panelDir = join(import.meta.dirname, '..');
const publicDir = join(panelDir, 'public');

const loadHelpers = vm.runInThisContext(
  `(function (window, globalThis) {\n${readFileSync(join(publicDir, 'helpers.js'), 'utf8')}\nreturn window.AGYTodoHelpers;\n})`,
  { filename: 'public/helpers.js' },
);
const helpersTarget = { AGYTodoBoardSchema: boardSchema };
const {
  DEFAULT_BOARD_LANES,
  getEffectiveBoard,
  resolveTodoLaneId,
  groupTodosByLane,
  stripMarkdownPreview,
  formatMarkdown,
  scratchpadRenderSignature,
} = loadHelpers(helpersTarget, helpersTarget);

test('DEFAULT_BOARD_LANES is frozen and matches the canonical four lanes', () => {
  assert.equal(Object.isFrozen(DEFAULT_BOARD_LANES), true);
  assert.deepEqual(
    DEFAULT_BOARD_LANES.map((lane) => ({ id: lane.id, title: lane.title, role: lane.role })),
    [
      { id: 'lane_todo', title: 'To Do', role: 'default' },
      { id: 'lane_in_progress', title: 'In Progress', role: 'active' },
      { id: 'lane_review', title: 'Review', role: 'active' },
      { id: 'lane_done', title: 'Done', role: 'done' },
    ],
  );
  for (const lane of DEFAULT_BOARD_LANES) {
    assert.equal(Object.isFrozen(lane), true);
  }
});

test('getEffectiveBoard falls back to list + default lanes without mutating input', () => {
  const untouched = { displayName: 'demo', todos: [] };
  const effectiveDefault = getEffectiveBoard(untouched);
  assert.deepEqual(effectiveDefault, {
    mode: 'list',
    lanes: [
      { id: 'lane_todo', title: 'To Do', role: 'default' },
      { id: 'lane_in_progress', title: 'In Progress', role: 'active' },
      { id: 'lane_review', title: 'Review', role: 'active' },
      { id: 'lane_done', title: 'Done', role: 'done' },
    ],
  });
  assert.equal('board' in untouched, false);

  // Mutating returned lanes must not affect DEFAULT_BOARD_LANES
  effectiveDefault.lanes[0].title = 'Mutated';
  assert.equal(DEFAULT_BOARD_LANES[0].title, 'To Do');

  assert.deepEqual(getEffectiveBoard(null).mode, 'list');
  assert.equal(getEffectiveBoard(undefined).lanes.length, 4);

  const listMode = {
    board: {
      mode: 'list',
      lanes: [
        { id: 'custom_a', title: 'Backlog', role: 'default' },
        { id: 'custom_b', title: 'Shipped', role: 'done' },
      ],
    },
  };
  assert.deepEqual(getEffectiveBoard(listMode), {
    mode: 'list',
    lanes: [
      { id: 'custom_a', title: 'Backlog', role: 'default' },
      { id: 'custom_b', title: 'Shipped', role: 'done' },
    ],
  });

  const kanbanCustom = {
    board: {
      mode: 'kanban',
      lanes: [
        { id: 'l1', title: '  Queued ', role: 'active' },
        { id: 'l2', title: 'Building', role: 'active' },
        { id: 'l3', title: 'Released', role: 'done' },
      ],
    },
  };
  const snapshot = JSON.stringify(kanbanCustom);
  const effectiveCustom = getEffectiveBoard(kanbanCustom);
  assert.equal(JSON.stringify(kanbanCustom), snapshot);
  assert.deepEqual(effectiveCustom, {
    mode: 'kanban',
    lanes: [
      { id: 'l1', title: 'Queued', role: 'default' },
      { id: 'l2', title: 'Building', role: 'active' },
      { id: 'l3', title: 'Released', role: 'done' },
    ],
  });
});

test('getEffectiveBoard sanitizes invalid mode, empty lanes, duplicates, and extra roles', () => {
  const sanitized = getEffectiveBoard({
    board: {
      mode: 'unknown',
      lanes: [
        { id: 'a', title: 'First', role: 'default' },
        { id: 'a', title: 'Duplicate ID', role: 'active' },
        { id: 'b', title: 'Second Default', role: 'default' },
        { id: 'c', title: 'Done 1', role: 'done' },
        { id: 'd', title: 'Done 2', role: 'done' },
        { id: '', title: 'Missing ID', role: 'active' },
        { id: 'e', title: '   ', role: 'active' },
        { id: 'f', title: 'Bad Role', role: 'weird' },
      ],
    },
  });
  assert.deepEqual(sanitized, {
    mode: 'list',
    lanes: [
      { id: 'a', title: 'First', role: 'default' },
      { id: 'b', title: 'Second Default', role: 'active' },
      { id: 'c', title: 'Done 1', role: 'done' },
      { id: 'd', title: 'Done 2', role: 'active' },
      { id: 'f', title: 'Bad Role', role: 'active' },
    ],
  });

  const emptyLanes = getEffectiveBoard({ board: { mode: 'kanban', lanes: [] } });
  assert.equal(emptyLanes.mode, 'kanban');
  assert.equal(emptyLanes.lanes.length, 4);
});

test('getEffectiveBoard drops __proto__, constructor, and prototype lane IDs and falls back when none remain', () => {
  const protoLane = JSON.parse('{"id":"__proto__","title":"Proto","role":"default"}');
  const mixed = getEffectiveBoard({
    board: {
      mode: 'kanban',
      lanes: [
        protoLane,
        { id: 'constructor', title: 'Ctor', role: 'active' },
        { id: 'prototype', title: 'Prototype', role: 'done' },
        { id: 'lane_safe', title: 'Safe', role: 'active' },
      ],
    },
  });
  assert.deepEqual(mixed, {
    mode: 'kanban',
    lanes: [{ id: 'lane_safe', title: 'Safe', role: 'default' }],
  });

  const allForbidden = getEffectiveBoard({
    board: {
      mode: 'kanban',
      lanes: [
        JSON.parse('{"id":"__proto__","title":"Proto","role":"default"}'),
        { id: 'constructor', title: 'Ctor', role: 'active' },
        { id: 'prototype', title: 'Prototype', role: 'done' },
      ],
    },
  });
  assert.deepEqual(allForbidden, {
    mode: 'kanban',
    lanes: [
      { id: 'lane_todo', title: 'To Do', role: 'default' },
      { id: 'lane_in_progress', title: 'In Progress', role: 'active' },
      { id: 'lane_review', title: 'Review', role: 'active' },
      { id: 'lane_done', title: 'Done', role: 'done' },
    ],
  });

  assert.equal(boardSchema.sanitizeBoard(null), null);
  assert.equal(boardSchema.sanitizeBoard(undefined), null);
  assert.equal(boardSchema.sanitizeBoard([]), null);
});

test('resolveTodoLaneId handles exact, legacy, orphaned, and done-lane fallback cases', () => {
  const lanes = [
    { id: 'l_backlog', title: 'Backlog', role: 'active' },
    { id: 'l_default', title: 'Ready', role: 'default' },
    { id: 'l_done', title: 'Done', role: 'done' },
  ];

  // Exact match wins even if done=true
  assert.equal(resolveTodoLaneId({ laneId: 'l_backlog', done: false }, lanes), 'l_backlog');
  assert.equal(resolveTodoLaneId({ laneId: 'l_backlog', done: true }, lanes), 'l_backlog');

  // Legacy missing laneId
  assert.equal(resolveTodoLaneId({ done: false }, lanes), 'l_default');
  assert.equal(resolveTodoLaneId({ done: true }, lanes), 'l_done');

  // Orphaned laneId
  assert.equal(resolveTodoLaneId({ laneId: 'deleted_lane', done: false }, lanes), 'l_default');
  assert.equal(resolveTodoLaneId({ laneId: 'deleted_lane', done: true }, lanes), 'l_done');

  // No done lane present -> falls back to default lane
  const noDoneLanes = [
    { id: 'l_a', title: 'A', role: 'default' },
    { id: 'l_b', title: 'B', role: 'active' },
  ];
  assert.equal(resolveTodoLaneId({ done: true }, noDoneLanes), 'l_a');

  // No default and no done lane -> falls back to first lane
  const allActive = [
    { id: 'l_first', title: 'First', role: 'active' },
    { id: 'l_second', title: 'Second', role: 'active' },
  ];
  assert.equal(resolveTodoLaneId({ done: false }, allActive), 'l_first');
  assert.equal(resolveTodoLaneId({ done: true }, allActive), 'l_first');
});

test('groupTodosByLane groups into plain object sorted by numeric order then original index', () => {
  const lanes = [
    { id: 'todo', title: 'To Do', role: 'default' },
    { id: 'doing', title: 'Doing', role: 'active' },
    { id: 'done', title: 'Done', role: 'done' },
  ];
  const todos = [
    { id: 't1', text: 'Unordered first', done: false },
    { id: 't2', text: 'Ordered 2', done: false, laneId: 'todo', order: 2 },
    { id: 't3', text: 'Ordered 0', done: false, laneId: 'todo', order: 0 },
    { id: 't4', text: 'Orphaned open', done: false, laneId: 'ghost' },
    { id: 't5', text: 'Orphaned done', done: true, laneId: 'ghost' },
    { id: 't6', text: 'Ordered 1 tie A', done: false, laneId: 'todo', order: 1 },
    { id: 't7', text: 'Ordered 1 tie B', done: false, laneId: 'todo', order: 1 },
    { id: 't8', text: 'Doing card', done: false, laneId: 'doing', order: 0 },
  ];

  const grouped = groupTodosByLane(todos, lanes);
  assert.equal(Object.getPrototypeOf(grouped), Object.prototype);
  assert.deepEqual(Object.keys(grouped), ['todo', 'doing', 'done']);
  assert.deepEqual(
    grouped.todo.map((t) => t.id),
    ['t3', 't6', 't7', 't2', 't1', 't4'],
  );
  assert.deepEqual(
    grouped.doing.map((t) => t.id),
    ['t8'],
  );
  assert.deepEqual(
    grouped.done.map((t) => t.id),
    ['t5'],
  );

  // Empty todos still populates every lane key
  assert.deepEqual(groupTodosByLane([], lanes), { todo: [], doing: [], done: [] });
});

test('groupTodosByLane safely handles __proto__ lane ID without mutating prototypes', () => {
  const lanes = [
    { id: '__proto__', title: 'Proto Lane', role: 'default' },
    { id: 'done', title: 'Done', role: 'done' },
  ];
  const todos = [{ id: 'p1', text: 'In proto lane', done: false, laneId: '__proto__', order: 0 }];

  const protoSnapshot = Object.keys(Object.prototype);
  const grouped = groupTodosByLane(todos, lanes);

  assert.equal(Object.getPrototypeOf(grouped), Object.prototype);
  assert.equal(Object.hasOwn(grouped, '__proto__'), true);
  assert.deepEqual(
    grouped['__proto__'].map((t) => t.id),
    ['p1'],
  );
  assert.deepEqual(Object.keys(Object.prototype), protoSnapshot);
});

test('stripMarkdownPreview strips common Markdown syntax into clean single-line text', () => {
  assert.equal(stripMarkdownPreview('# Heading One'), 'Heading One');
  assert.equal(stripMarkdownPreview('### Subheading ###'), 'Subheading');
  assert.equal(
    stripMarkdownPreview('**Bold** and *italic* and _emph_ and ~~strike~~'),
    'Bold and italic and emph and strike',
  );
  assert.equal(
    stripMarkdownPreview('***BoldItalic*** and __UnderBold__'),
    'BoldItalic and UnderBold',
  );
  assert.equal(
    stripMarkdownPreview('Preserves snake_case_ident intact'),
    'Preserves snake_case_ident intact',
  );
  assert.equal(stripMarkdownPreview('Run `pnpm test` now'), 'Run pnpm test now');
  assert.equal(
    stripMarkdownPreview('See [API Docs](https://example.com/api) for details'),
    'See API Docs for details',
  );
  assert.equal(
    stripMarkdownPreview('![Preview](https://example.com/img.png) ready'),
    'Preview ready',
  );
  assert.equal(
    stripMarkdownPreview('- [ ] First task\n- [x] Second task'),
    'First task Second task',
  );
  assert.equal(stripMarkdownPreview('> Quoted\n>> Nested quote'), 'Quoted Nested quote');
  assert.equal(
    stripMarkdownPreview(
      '# Plan\n\n> Check [spec](https://example.com)\n- [ ] Ship `v2`\n\n  Done!  ',
    ),
    'Plan Check spec Ship v2 Done!',
  );
  assert.equal(stripMarkdownPreview(''), '');
  assert.equal(stripMarkdownPreview('   \n\t  '), '');
  assert.equal(stripMarkdownPreview(null), '');
  assert.equal(stripMarkdownPreview(undefined), '');
  assert.equal(stripMarkdownPreview(42), '');
});

test('stripMarkdownPreview preserves trailing # on non-headings and stays linear on adversarial inputs', () => {
  assert.equal(stripMarkdownPreview('C# and F #'), 'C# and F #');
  assert.equal(stripMarkdownPreview('### Subheading ###'), 'Subheading');

  const hashBomb = ' '.repeat(30000) + '#'.repeat(5000) + 'x';
  const t0 = performance.now();
  const hashResult = stripMarkdownPreview(hashBomb);
  const hashMs = performance.now() - t0;
  assert.ok(hashMs < 50, `hashBomb took ${hashMs.toFixed(2)}ms`);
  assert.equal(typeof hashResult, 'string');
  assert.ok(hashResult.length <= 4000);

  const linkBomb = '!['.repeat(15000);
  const t1 = performance.now();
  const linkResult = stripMarkdownPreview(linkBomb);
  const linkMs = performance.now() - t1;
  assert.ok(linkMs < 50, `linkBomb took ${linkMs.toFixed(2)}ms`);
  assert.equal(typeof linkResult, 'string');
  assert.ok(linkResult.length <= 4000);
});

test('formatMarkdown preserves v1 flat output in list mode and indents descriptions', () => {
  const untouchedV1 = {
    displayName: 'v1-proj',
    links: [{ id: 'l1', label: 'Docs', url: 'https://example.com' }],
    todos: [
      { id: 't1', text: 'Open item', done: false },
      { id: 't2', text: 'Done item', done: true },
    ],
    notes: 'Hello',
  };
  assert.equal(
    formatMarkdown(untouchedV1),
    [
      '# v1-proj',
      '',
      '## Links',
      '- [Docs](https://example.com)',
      '',
      '## Todos',
      '- [ ] Open item',
      '- [x] Done item',
      '',
      '## Notes',
      'Hello',
      '',
    ].join('\n'),
  );

  const listWithDescriptions = {
    displayName: 'list-desc',
    board: {
      mode: 'list',
      lanes: [
        { id: 'lane_todo', title: 'To Do', role: 'default' },
        { id: 'lane_done', title: 'Done', role: 'done' },
      ],
    },
    links: [],
    todos: [
      { id: 't1', text: 'First', done: false, description: 'Line one\n\nLine two' },
      { id: 't2', text: 'Second', done: false, description: '   ' },
      { id: 't3', text: 'Third', done: true, description: 'Wrapped up' },
    ],
    notes: '',
  };
  assert.equal(
    formatMarkdown(listWithDescriptions),
    [
      '# list-desc',
      '',
      '## Links',
      '_None_',
      '',
      '## Todos',
      '- [ ] First',
      '  Line one',
      '',
      '  Line two',
      '- [ ] Second',
      '- [x] Third',
      '  Wrapped up',
      '',
      '## Notes',
      '_None_',
      '',
    ].join('\n'),
  );
});

test('formatMarkdown groups todos under lane subheadings in kanban mode with _Empty_ placeholders', () => {
  const kanban = {
    displayName: 'kanban-proj',
    board: {
      mode: 'kanban',
      lanes: [
        { id: 'lane_todo', title: 'To Do', role: 'default' },
        { id: 'lane_doing', title: 'In Progress', role: 'active' },
        { id: 'lane_done', title: 'Done', role: 'done' },
      ],
    },
    links: [],
    todos: [
      { id: 't1', text: 'Second in todo', done: false, laneId: 'lane_todo', order: 1 },
      {
        id: 't2',
        text: 'First in todo',
        done: false,
        laneId: 'lane_todo',
        order: 0,
        description: 'Context line A\nContext line B',
      },
      { id: 't3', text: 'Shipped', done: true, laneId: 'lane_done', order: 0 },
    ],
    notes: 'Board notes',
  };

  assert.equal(
    formatMarkdown(kanban),
    [
      '# kanban-proj',
      '',
      '## Links',
      '_None_',
      '',
      '## Todos',
      '### To Do',
      '- [ ] First in todo',
      '  Context line A',
      '  Context line B',
      '- [ ] Second in todo',
      '',
      '### In Progress',
      '_Empty_',
      '',
      '### Done',
      '- [x] Shipped',
      '',
      '## Notes',
      'Board notes',
      '',
    ].join('\n'),
  );
});

test('scratchpadRenderSignature tracks board and card metadata while ignoring notes and updatedAt', () => {
  const base = {
    displayName: 'agy-todo',
    canonicalPath: '/tmp/agy-todo',
    board: {
      mode: 'kanban',
      lanes: [
        { id: 'lane_todo', title: 'To Do', role: 'default' },
        { id: 'lane_done', title: 'Done', role: 'done' },
      ],
    },
    links: [],
    todos: [
      {
        id: 't1',
        text: 'Card A',
        done: false,
        description: 'Initial desc',
        laneId: 'lane_todo',
        order: 0,
      },
    ],
    notes: 'Draft 1',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const baseSig = scratchpadRenderSignature(base);
  assert.equal(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      notes: 'Draft 2 edited live',
      updatedAt: '2026-01-01T01:00:00.000Z',
    }),
  );

  // Absent board vs materialized list board differs
  const withoutBoard = { ...base };
  delete withoutBoard.board;
  assert.notEqual(
    scratchpadRenderSignature(withoutBoard),
    scratchpadRenderSignature({ ...base, board: { ...base.board, mode: 'list' } }),
  );

  // Board mode change
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({ ...base, board: { ...base.board, mode: 'list' } }),
  );

  // Lane title change
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      board: {
        ...base.board,
        lanes: [
          { id: 'lane_todo', title: 'Backlog', role: 'default' },
          { id: 'lane_done', title: 'Done', role: 'done' },
        ],
      },
    }),
  );

  // Lane order change
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      board: {
        ...base.board,
        lanes: [
          { id: 'lane_done', title: 'Done', role: 'done' },
          { id: 'lane_todo', title: 'To Do', role: 'default' },
        ],
      },
    }),
  );

  // Lane role change
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      board: {
        ...base.board,
        lanes: [
          { id: 'lane_todo', title: 'To Do', role: 'default' },
          { id: 'lane_done', title: 'Done', role: 'active' },
        ],
      },
    }),
  );

  // Todo description change
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      todos: [{ ...base.todos[0], description: 'Updated desc' }],
    }),
  );

  // Todo laneId change
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      todos: [{ ...base.todos[0], laneId: 'lane_done' }],
    }),
  );

  // Todo order change
  assert.notEqual(
    baseSig,
    scratchpadRenderSignature({
      ...base,
      todos: [{ ...base.todos[0], order: 1 }],
    }),
  );
});

test('stripMarkdownPreview memoizes repeated inputs and stays bounded past 1000 unique entries', () => {
  const repeated = '# Title\n\nCheck **bold** and [docs](https://example.com) with `code`';
  const expected = 'Title Check bold and docs with code';
  assert.equal(stripMarkdownPreview(repeated), expected);
  assert.equal(stripMarkdownPreview(repeated), expected);

  // Exceed the 1,000-entry cache limit and verify outputs remain accurate
  for (let i = 0; i < 1200; i += 1) {
    assert.equal(stripMarkdownPreview(`**Item ${i}** \`code_${i}\``), `Item ${i} code_${i}`);
  }
  // Evicted early key still computes accurately when requested again
  assert.equal(stripMarkdownPreview(repeated), expected);
});
