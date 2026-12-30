import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsp,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clearGitRepoRootCache } from '@agy/plugin-utils';

import { createFileStore } from '../files-store.mjs';
import {
  DEFAULT_BOARD_LANES,
  NotFoundError,
  ValidationError,
  createStore,
  normalizeLinkUrl,
  resolveProjectAsync,
} from '../store.mjs';

function makeTempDir(prefix = 'agy-todo-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

test('1. Git worktree canonicalization maps main repo, worktree root, and nested subdir to same projectKey', async (t) => {
  const root = makeTempDir('agy-todo-wt-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const mainRepo = join(root, 'main-repo');
  const wtDir = join(root, 'feat-wt');
  mkdirSync(mainRepo, { recursive: true });

  git(mainRepo, ['init']);
  writeFileSync(join(mainRepo, 'README.md'), '# hello\n', 'utf8');
  git(mainRepo, ['add', 'README.md']);
  git(mainRepo, ['commit', '-m', 'init']);
  git(mainRepo, ['worktree', 'add', wtDir, '-b', 'feat-wt']);

  const nestedDir = join(wtDir, 'src', 'nested');
  mkdirSync(nestedDir, { recursive: true });

  const realMain = realpathSync(mainRepo);
  const fromMain = await resolveProjectAsync(pathToFileURL(mainRepo).href);
  const fromWt = await resolveProjectAsync(pathToFileURL(wtDir).href);
  const fromNested = await resolveProjectAsync(pathToFileURL(nestedDir).href);

  assert.equal(fromMain.canonicalPath, realMain);
  assert.equal(fromWt.canonicalPath, realMain);
  assert.equal(fromNested.canonicalPath, realMain);
  assert.equal(fromWt.projectKey, fromMain.projectKey);
  assert.equal(fromNested.projectKey, fromMain.projectKey);
  assert.equal(fromMain.displayName, 'main-repo');
  assert.match(fromMain.projectKey, /^[0-9a-f]{16}$/);
});

test('2. Encoded file:// URIs decode spaces/UTF-8 and empty workspaceInput throws ValidationError', async (t) => {
  const root = makeTempDir('agy-todo-uri-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const unicodeDir = join(root, 'My Proj café');
  mkdirSync(unicodeDir, { recursive: true });

  const resolved = await resolveProjectAsync(pathToFileURL(unicodeDir).href);
  assert.equal(resolved.canonicalPath, realpathSync(unicodeDir));
  assert.equal(resolved.displayName, 'My Proj café');

  for (const invalid of ['', '   ', null, undefined]) {
    await assert.rejects(
      () => resolveProjectAsync(invalid),
      (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
    );
  }
});

test('3. Link URL normalization auto-prefixes schemes and rejects dangerous/invalid URLs', () => {
  assert.equal(normalizeLinkUrl('staging.example.com/app'), 'https://staging.example.com/app');
  assert.equal(normalizeLinkUrl('localhost:4800/graphql'), 'http://localhost:4800/graphql');
  assert.equal(normalizeLinkUrl('127.0.0.1:9229'), 'http://127.0.0.1:9229/');
  assert.equal(
    normalizeLinkUrl('https://docs.example.com/path?x=1#top'),
    'https://docs.example.com/path?x=1#top',
  );

  for (const bad of [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'http://',
    'https://',
    '',
    '   ',
  ]) {
    assert.throws(
      () => normalizeLinkUrl(bad),
      (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
      `Expected ValidationError for: ${String(bad)}`,
    );
  }
});

test('4. Read-before-write returns empty scratchpad without touching disk, and CRUD lifecycle updates disk + index.json', async (t) => {
  const root = makeTempDir('agy-todo-crud-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const workspaceUri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  assert.equal(store.dataDir, dataDir);

  const info = await store.resolveProjectAsync(workspaceUri);
  const projectFile = join(dataDir, 'projects', `${info.projectKey}.json`);
  const indexFile = join(dataDir, 'index.json');

  // Read before write: empty structure, no file created
  const initial = await store.getScratchpad(workspaceUri);
  assert.deepEqual(initial, {
    version: 1,
    projectKey: info.projectKey,
    canonicalPath: info.canonicalPath,
    displayName: info.displayName,
    updatedAt: null,
    links: [],
    todos: [],
    notes: '',
  });
  assert.equal(existsSync(projectFile), false);
  assert.equal(existsSync(indexFile), false);

  // Add link with blank label -> defaults to hostname
  const afterLink = await store.addLink(workspaceUri, '   ', 'docs.example.com/guide');
  assert.equal(afterLink.links.length, 1);
  assert.equal(afterLink.links[0].label, 'docs.example.com');
  assert.equal(afterLink.links[0].url, 'https://docs.example.com/guide');
  assert.ok(afterLink.updatedAt);
  assert.equal(existsSync(projectFile), true);
  assert.equal(existsSync(indexFile), true);

  // Add todos, toggle, update, clearDone, delete
  const afterTodo1 = await store.addTodo(workspaceUri, 'First task');
  const afterTodo2 = await store.addTodo(workspaceUri, 'Second task');
  assert.equal(afterTodo2.todos.length, 2);
  const id1 = afterTodo1.todos[0].id;
  const id2 = afterTodo2.todos[1].id;

  const afterToggle = await store.toggleTodo(workspaceUri, id1);
  assert.equal(afterToggle.todos[0].done, true);
  assert.ok(afterToggle.todos[0].doneAt);

  const afterUpdate = await store.updateTodo(workspaceUri, id2, 'Updated second');
  assert.equal(afterUpdate.todos[1].text, 'Updated second');

  const afterClear = await store.clearDoneTodos(workspaceUri);
  assert.equal(afterClear.todos.length, 1);
  assert.equal(afterClear.todos[0].id, id2);

  const afterDeleteTodo = await store.deleteTodo(workspaceUri, id2);
  assert.equal(afterDeleteTodo.todos.length, 0);

  const afterDeleteLink = await store.deleteLink(workspaceUri, afterLink.links[0].id);
  assert.equal(afterDeleteLink.links.length, 0);

  const afterNotes = await store.saveNotes(workspaceUri, 'Remember Redis TLS');
  assert.equal(afterNotes.notes, 'Remember Redis TLS');

  // Verify persisted project JSON & index.json
  const persisted = JSON.parse(readFileSync(projectFile, 'utf8'));
  assert.equal(persisted.notes, 'Remember Redis TLS');
  const index = JSON.parse(readFileSync(indexFile, 'utf8'));
  assert.equal(index[info.projectKey].canonicalPath, info.canonicalPath);
  assert.equal(index[info.projectKey].displayName, info.displayName);
  assert.equal(index[info.projectKey].updatedAt, afterLink.updatedAt);

  // Unknown todo/link IDs throw NotFoundError
  await assert.rejects(
    () => store.toggleTodo(workspaceUri, 'missing-id'),
    (err) => err instanceof NotFoundError && err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => store.updateTodo(workspaceUri, 'missing-id', 'text'),
    (err) => err instanceof NotFoundError && err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => store.deleteTodo(workspaceUri, 'missing-id'),
    (err) => err instanceof NotFoundError && err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => store.deleteLink(workspaceUri, 'missing-id'),
    (err) => err instanceof NotFoundError && err.code === 'NOT_FOUND',
  );
});

test('5. Concurrency serialization preserves all updates across Promise.all mutations', async (t) => {
  const root = makeTempDir('agy-todo-conc-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  await Promise.all([
    store.saveNotes(uri, 'note body'),
    store.addTodo(uri, 't1'),
    store.addTodo(uri, 't2'),
    store.addLink(uri, 'Docs', 'docs.example.com'),
  ]);

  const final = await store.getScratchpad(uri);
  assert.equal(final.notes, 'note body');
  assert.deepEqual(
    final.todos.map((todo) => todo.text),
    ['t1', 't2'],
  );
  assert.equal(final.links.length, 1);
  assert.equal(final.links[0].label, 'Docs');
  assert.equal(final.links[0].url, 'https://docs.example.com/');
});

test('6. Corrupt JSON file is quarantined and getScratchpad returns a fresh empty scratchpad', async (t) => {
  const root = makeTempDir('agy-todo-corrupt-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const projectsDir = join(dataDir, 'projects');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(projectsDir, { recursive: true });

  const uri = pathToFileURL(workspaceDir).href;
  const info = await resolveProjectAsync(uri);
  const corruptTarget = join(projectsDir, `${info.projectKey}.json`);
  writeFileSync(corruptTarget, '{truncated', 'utf8');

  const store = createStore({ dataDir });
  const pad = await store.getScratchpad(uri);

  assert.deepEqual(pad, {
    version: 1,
    projectKey: info.projectKey,
    canonicalPath: info.canonicalPath,
    displayName: info.displayName,
    updatedAt: null,
    links: [],
    todos: [],
    notes: '',
  });
  assert.equal(existsSync(corruptTarget), false);

  const files = readdirSync(projectsDir);
  const quarantined = files.filter((f) => f.startsWith(`${info.projectKey}.corrupt.`));
  assert.equal(quarantined.length, 1);
  assert.equal(readFileSync(join(projectsDir, quarantined[0]), 'utf8'), '{truncated');
});

test('7. Two independent createStore instances serialize writes via file lock without losing todos', async (t) => {
  const root = makeTempDir('agy-todo-multistore-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'repo');
  mkdirSync(projectDir, { recursive: true });

  const storeA = createStore({ dataDir });
  const storeB = createStore({ dataDir });

  await Promise.all([
    storeA.addTodo(projectDir, 'From A1'),
    storeB.addTodo(projectDir, 'From B1'),
    storeA.addTodo(projectDir, 'From A2'),
    storeB.addTodo(projectDir, 'From B2'),
  ]);

  const pad = await storeA.getScratchpad(projectDir);
  const texts = pad.todos.map((item) => item.text).sort();
  assert.deepEqual(texts, ['From A1', 'From A2', 'From B1', 'From B2']);

  const info = await resolveProjectAsync(projectDir);
  assert.equal(existsSync(join(dataDir, 'projects', `${info.projectKey}.json.lock`)), false);
  assert.equal(existsSync(join(dataDir, 'index.json.lock')), false);
});

test('8. Stale lockfiles are evicted and cleaned up during mutations', async (t) => {
  const root = makeTempDir('agy-todo-stale-lock-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'repo');
  const projectsDir = join(dataDir, 'projects');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(projectsDir, { recursive: true });

  const info = await resolveProjectAsync(projectDir);
  const staleLock = join(projectsDir, `${info.projectKey}.json.lock`);
  writeFileSync(staleLock, 'stale', 'utf8');
  const oldDate = new Date(Date.now() - 60_000);
  utimesSync(staleLock, oldDate, oldDate);

  const store = createStore({ dataDir });
  const pad = await store.addTodo(projectDir, 'Recovered after stale lock');
  assert.equal(pad.todos.length, 1);
  assert.equal(pad.todos[0].text, 'Recovered after stale lock');
  assert.equal(existsSync(staleLock), false);
});

test('9. resolveProjectAsync resolves linked worktrees, nested subdirs, files, and ValidationError cases', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('agy-todo-async-wt-');
  t.after(() => {
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const mainRepo = join(root, 'main-repo');
  const wtDir = join(root, 'feat-wt');
  mkdirSync(mainRepo, { recursive: true });

  git(mainRepo, ['init']);
  const readmePath = join(mainRepo, 'README.md');
  writeFileSync(readmePath, '# hello\n', 'utf8');
  git(mainRepo, ['add', 'README.md']);
  git(mainRepo, ['commit', '-m', 'init']);
  git(mainRepo, ['worktree', 'add', wtDir, '-b', 'feat-wt']);

  const nestedDir = join(wtDir, 'src', 'nested');
  mkdirSync(nestedDir, { recursive: true });

  const realMain = realpathSync(mainRepo);
  const expected = await resolveProjectAsync(pathToFileURL(mainRepo).href);
  assert.equal(expected.canonicalPath, realMain);
  assert.equal(expected.displayName, 'main-repo');
  assert.match(expected.projectKey, /^[0-9a-f]{16}$/);

  for (const input of [
    pathToFileURL(wtDir).href,
    pathToFileURL(nestedDir).href,
    pathToFileURL(readmePath).href,
  ]) {
    assert.deepEqual(await resolveProjectAsync(input), expected);
  }

  for (const invalid of ['', '   ', null, undefined, 'http://example.com/repo']) {
    await assert.rejects(
      () => resolveProjectAsync(invalid),
      (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
    );
  }
});

test('10. Repeated getScratchpad and listFiles calls spawn at most 1 git process within cache TTL', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('agy-todo-git-count-');
  const originalPath = process.env.PATH ?? '';
  t.after(() => {
    process.env.PATH = originalPath;
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const repoDir = join(root, 'repo');
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  const logFile = join(root, 'git-spawns.log');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  git(repoDir, ['init']);

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapperPath = join(binDir, 'git');
  writeFileSync(wrapperPath, `#!/bin/sh\necho 1 >> "${logFile}"\nexec "${realGit}" "$@"\n`, 'utf8');
  chmodSync(wrapperPath, 0o755);

  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  clearGitRepoRootCache();

  const workspaceUri = pathToFileURL(repoDir).href;
  const store = createStore({ dataDir });
  const fileStore = createFileStore({ dataDir });

  // Concurrent initial poll pair (coalesced into a single git spawn)
  await Promise.all([
    store.getScratchpad(workspaceUri),
    fileStore.listFiles('project', workspaceUri),
  ]);

  // Repeated steady-state polling and mutations within TTL
  for (let i = 0; i < 10; i += 1) {
    await Promise.all([
      store.getScratchpad(workspaceUri),
      fileStore.listFiles('project', workspaceUri),
    ]);
  }
  await store.saveNotes(workspaceUri, 'cached notes');

  const lines = existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    : [];
  assert.equal(lines.length, 1, `Expected at most 1 git spawn within TTL, saw ${lines.length}`);
});

test('11. Untouched v1 isolation: getScratchpad, addTodo, and toggleTodo omit board and additive todo keys', async (t) => {
  const root = makeTempDir('agy-todo-v1-iso-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  const info = await store.resolveProjectAsync(uri);
  const projectFile = join(dataDir, 'projects', `${info.projectKey}.json`);

  const empty = await store.getScratchpad(uri);
  assert.equal('board' in empty, false);
  assert.equal(existsSync(projectFile), false);

  const afterAdd = await store.addTodo(uri, 'Plain task');
  assert.equal('board' in afterAdd, false);
  const added = afterAdd.todos[0];
  for (const key of ['laneId', 'order', 'previousLaneId', 'description']) {
    assert.equal(key in added, false, `Unexpected key "${key}" on untouched todo`);
  }

  const afterToggle = await store.toggleTodo(uri, added.id);
  assert.equal('board' in afterToggle, false);
  assert.equal(afterToggle.todos[0].done, true);
  assert.ok(afterToggle.todos[0].doneAt);
  for (const key of ['laneId', 'order', 'previousLaneId', 'description']) {
    assert.equal(key in afterToggle.todos[0], false, `Unexpected key "${key}" after toggle`);
  }

  const persisted = JSON.parse(readFileSync(projectFile, 'utf8'));
  assert.equal('board' in persisted, false);
});

test('12. Lazy materialization seeds DEFAULT_BOARD_LANES and round-trips additive fields through fresh store', async (t) => {
  const root = makeTempDir('agy-todo-board-seed-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store1 = createStore({ dataDir });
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

  const s1 = await store1.addTodo(uri, 'Open 1');
  const s2 = await store1.addTodo(uri, 'Done 1');
  const s3 = await store1.addTodo(uri, 'Open 2');
  await store1.toggleTodo(uri, s2.todos[1].id, true);

  const { scratchpad, migratedCount } = await store1.configureBoard(uri, { mode: 'kanban' });
  assert.equal(migratedCount, 0);
  assert.equal(scratchpad.board.mode, 'kanban');
  assert.deepEqual(scratchpad.board.lanes, DEFAULT_BOARD_LANES);

  const byId = new Map(scratchpad.todos.map((item) => [item.id, item]));
  assert.equal(byId.get(s1.todos[0].id).laneId, 'lane_todo');
  assert.equal(byId.get(s1.todos[0].id).order, 0);
  assert.equal(byId.get(s3.todos[2].id).laneId, 'lane_todo');
  assert.equal(byId.get(s3.todos[2].id).order, 1);
  assert.equal(byId.get(s2.todos[1].id).laneId, 'lane_done');
  assert.equal(byId.get(s2.todos[1].id).order, 0);

  // Add description and previousLaneId via toggle/update, then reload via fresh createStore
  const idOpen1 = s1.todos[0].id;
  await store1.updateTodo(uri, idOpen1, { description: '  Markdown details  ' });
  await store1.toggleTodo(uri, idOpen1, true);

  const info = await store1.resolveProjectAsync(uri);
  const persisted = JSON.parse(
    readFileSync(join(dataDir, 'projects', `${info.projectKey}.json`), 'utf8'),
  );
  assert.equal('migratedCount' in persisted, false);

  const store2 = createStore({ dataDir });
  const reloaded = await store2.getScratchpad(uri);
  assert.deepEqual(reloaded.board, scratchpad.board);
  const reloadedOpen1 = reloaded.todos.find((item) => item.id === idOpen1);
  assert.equal(reloadedOpen1.description, 'Markdown details');
  assert.equal(reloadedOpen1.laneId, 'lane_done');
  assert.equal(reloadedOpen1.previousLaneId, 'lane_todo');
  assert.equal(reloadedOpen1.order, 1);
});

test('13. Lane-targeted mutations materialize mode: list, enforce partial-patch updateTodo, and normalize description', async (t) => {
  const root = makeTempDir('agy-todo-lane-mut-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });

  // Unknown lane throws ValidationError without creating file
  await assert.rejects(
    () => store.addTodo(uri, 'Bad lane', { lane: 'Nope' }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  const info = await store.resolveProjectAsync(uri);
  assert.equal(existsSync(join(dataDir, 'projects', `${info.projectKey}.json`)), false);

  // addTodo with lane keeps board.mode === 'list', resolves laneId over lane
  const afterAdd = await store.addTodo(uri, 'Card A', {
    description: '  Details A  ',
    lane: 'Review',
  });
  assert.equal(afterAdd.board.mode, 'list');
  const cardA = afterAdd.todos[0];
  assert.equal(cardA.description, 'Details A');
  assert.equal(cardA.laneId, 'lane_review');
  assert.equal(cardA.order, 0);

  // laneId takes precedence over lane
  const afterPrecedence = await store.addTodo(uri, 'Card B', {
    laneId: 'lane_in_progress',
    lane: 'Review',
    description: '   ',
  });
  const cardB = afterPrecedence.todos.find((item) => item.text === 'Card B');
  assert.equal(cardB.laneId, 'lane_in_progress');
  assert.equal('description' in cardB, false);

  // Adding directly into lane_done marks done: true + doneAt
  const afterDoneAdd = await store.addTodo(uri, 'Card Done', { lane: 'Done' });
  const cardDone = afterDoneAdd.todos.find((item) => item.text === 'Card Done');
  assert.equal(cardDone.laneId, 'lane_done');
  assert.equal(cardDone.done, true);
  assert.ok(cardDone.doneAt);

  // Non-string description rejected on addTodo
  await assert.rejects(
    () => store.addTodo(uri, 'Bad desc', { description: 123 }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );

  // Partial-patch updateTodo preserves omitted/undefined fields
  const afterRenameOnly = await store.updateTodo(uri, cardA.id, {
    text: 'Card A Renamed',
    description: undefined,
  });
  const updatedA1 = afterRenameOnly.todos.find((item) => item.id === cardA.id);
  assert.equal(updatedA1.text, 'Card A Renamed');
  assert.equal(updatedA1.description, 'Details A');
  assert.equal(updatedA1.laneId, 'lane_review');

  const afterDescOnly = await store.updateTodo(uri, cardA.id, { description: 'Updated desc' });
  const updatedA2 = afterDescOnly.todos.find((item) => item.id === cardA.id);
  assert.equal(updatedA2.text, 'Card A Renamed');
  assert.equal(updatedA2.description, 'Updated desc');
  assert.equal(updatedA2.laneId, 'lane_review');

  // updateTodo moving into/out of lane_done syncs done/doneAt/previousLaneId + dense ordering
  const afterToDone = await store.updateTodo(uri, cardA.id, { lane: 'Done' });
  const updatedA3 = afterToDone.todos.find((item) => item.id === cardA.id);
  assert.equal(updatedA3.laneId, 'lane_done');
  assert.equal(updatedA3.done, true);
  assert.ok(updatedA3.doneAt);
  assert.equal(updatedA3.previousLaneId, 'lane_review');
  assert.equal(updatedA3.order, 1);

  const afterOutDone = await store.updateTodo(uri, cardA.id, { lane: 'In Progress' });
  const updatedA4 = afterOutDone.todos.find((item) => item.id === cardA.id);
  assert.equal(updatedA4.laneId, 'lane_in_progress');
  assert.equal(updatedA4.done, false);
  assert.equal(updatedA4.doneAt, null);
  const doneOrders = afterOutDone.todos
    .filter((item) => item.laneId === 'lane_done')
    .map((item) => item.order);
  assert.deepEqual(doneOrders, [0]);

  // Explicit empty/whitespace description deletes description key
  const afterClearDesc = await store.updateTodo(uri, cardA.id, { description: '   ' });
  const updatedA5 = afterClearDesc.todos.find((item) => item.id === cardA.id);
  assert.equal('description' in updatedA5, false);

  // Validation rejections on updateTodo
  for (const badPatch of [
    {},
    { text: '   ' },
    { text: 42 },
    { description: null },
    { description: {} },
  ]) {
    await assert.rejects(
      () => store.updateTodo(uri, cardA.id, badPatch),
      (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
      `Expected ValidationError for patch ${JSON.stringify(badPatch)}`,
    );
  }
});

test('14. Bidirectional done <-> Done-lane sync handles toggle, restore fallback, and moveTodo', async (t) => {
  const root = makeTempDir('agy-todo-sync-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  const s1 = await store.addTodo(uri, 'Review task', { lane: 'Review' });
  const id = s1.todos[0].id;

  // toggleTodo(true) saves previousLaneId and moves to lane_done
  const afterDone = await store.toggleTodo(uri, id, true);
  assert.equal(afterDone.todos[0].laneId, 'lane_done');
  assert.equal(afterDone.todos[0].previousLaneId, 'lane_review');
  assert.equal(afterDone.todos[0].done, true);
  assert.ok(afterDone.todos[0].doneAt);

  // toggleTodo(false) restores previousLaneId
  const afterUndone = await store.toggleTodo(uri, id, false);
  assert.equal(afterUndone.todos[0].laneId, 'lane_review');
  assert.equal(afterUndone.todos[0].done, false);
  assert.equal(afterUndone.todos[0].doneAt, null);

  // If previous lane is deleted while card is done, unchecking falls back to default lane
  await store.toggleTodo(uri, id, true);
  await store.configureBoard(uri, { deleteLane: 'lane_review' });
  const afterFallback = await store.toggleTodo(uri, id, false);
  assert.equal(afterFallback.todos[0].laneId, 'lane_todo');
  assert.equal(afterFallback.todos[0].done, false);

  // moveTodo into lane_done sets done: true + doneAt; out clears done + doneAt
  const afterMoveDone = await store.moveTodo(uri, id, 'lane_done');
  assert.equal(afterMoveDone.todos[0].done, true);
  assert.ok(afterMoveDone.todos[0].doneAt);
  assert.equal(afterMoveDone.todos[0].previousLaneId, 'lane_todo');

  const afterMoveOut = await store.moveTodo(uri, id, 'lane_in_progress');
  assert.equal(afterMoveOut.todos[0].done, false);
  assert.equal(afterMoveOut.todos[0].doneAt, null);
});

test('15. moveTodo post-removal indexing, clamping, non-integer validation, and dense re-indexing', async (t) => {
  const root = makeTempDir('agy-todo-move-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  // Materialize on untouched project via moveTodo keeps mode === 'list'
  await store.addTodo(uri, 'A');
  await store.addTodo(uri, 'B');
  const seeded = await store.addTodo(uri, 'C');
  const [idA, idB, idC] = seeded.todos.map((item) => item.id);

  // Move A to Review (materializes list mode)
  const m1 = await store.moveTodo(uri, idA, 'Review');
  assert.equal(m1.board.mode, 'list');
  assert.deepEqual(
    m1.todos
      .filter((item) => item.laneId === 'lane_todo')
      .sort((a, b) => a.order - b.order)
      .map((item) => [item.id, item.order]),
    [
      [idB, 0],
      [idC, 1],
    ],
  );

  // Move A back to To Do at index 1 (between B and C)
  const m2 = await store.moveTodo(uri, idA, 'lane_todo', 1);
  assert.deepEqual(
    m2.todos
      .filter((item) => item.laneId === 'lane_todo')
      .sort((a, b) => a.order - b.order)
      .map((item) => [item.id, item.order]),
    [
      [idB, 0],
      [idA, 1],
      [idC, 2],
    ],
  );

  // Intra-lane reorder: move B to post-removal index 2 -> [A, C, B]
  const m3 = await store.moveTodo(uri, idB, 'lane_todo', 2);
  assert.deepEqual(
    m3.todos
      .filter((item) => item.laneId === 'lane_todo')
      .sort((a, b) => a.order - b.order)
      .map((item) => [item.id, item.order]),
    [
      [idA, 0],
      [idC, 1],
      [idB, 2],
    ],
  );

  // Clamp negative and > length indices
  const mNeg = await store.moveTodo(uri, idB, 'lane_todo', -5);
  assert.deepEqual(
    mNeg.todos
      .filter((item) => item.laneId === 'lane_todo')
      .sort((a, b) => a.order - b.order)
      .map((item) => item.id),
    [idB, idA, idC],
  );
  const mHigh = await store.moveTodo(uri, idB, 'lane_todo', 99);
  assert.deepEqual(
    mHigh.todos
      .filter((item) => item.laneId === 'lane_todo')
      .sort((a, b) => a.order - b.order)
      .map((item) => item.id),
    [idA, idC, idB],
  );

  // Non-integer index throws ValidationError
  for (const badIndex of [1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
    await assert.rejects(
      () => store.moveTodo(uri, idA, 'lane_todo', badIndex),
      (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
    );
  }
});

test('16. configureBoard incremental ops, execution order, setDoneLane(null), deleteLane migration, and atomicity', async (t) => {
  const root = makeTempDir('agy-todo-cfg-inc-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  await store.configureBoard(uri, { mode: 'kanban' });

  // lanes combined with incremental op rejected
  await assert.rejects(
    () => store.configureBoard(uri, { lanes: [{ title: 'Only' }], addLane: 'Extra' }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );

  // addLane inserts before done lane
  const added = await store.configureBoard(uri, { addLane: 'QA' });
  assert.deepEqual(
    added.scratchpad.board.lanes.map((l) => l.title),
    ['To Do', 'In Progress', 'Review', 'QA', 'Done'],
  );

  // Ambiguous title rejected; exact id takes precedence over title
  await store.configureBoard(uri, { addLane: 'qa' });
  await assert.rejects(
    () => store.configureBoard(uri, { renameLane: { lane: 'QA', title: 'Quality' } }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  const qaLane = (await store.getScratchpad(uri)).board.lanes.find((l) => l.title === 'qa');
  await store.configureBoard(uri, { renameLane: { lane: qaLane.id, title: 'lane_todo' } });
  const renamedExact = await store.configureBoard(uri, {
    renameLane: { lane: 'lane_todo', title: 'Backlog' },
  });
  assert.equal(
    renamedExact.scratchpad.board.lanes.find((l) => l.id === 'lane_todo').title,
    'Backlog',
  );
  assert.equal(
    renamedExact.scratchpad.board.lanes.find((l) => l.id === qaLane.id).title,
    'lane_todo',
  );
  await store.configureBoard(uri, { renameLane: { lane: 'lane_todo', title: 'To Do' } });
  await store.configureBoard(uri, { deleteLane: qaLane.id });

  // Atomic rollback: valid addLane followed by invalid deleteLane does not persist
  await assert.rejects(
    () => store.configureBoard(uri, { addLane: 'Temp', deleteLane: 'Missing Lane' }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  assert.equal(
    (await store.getScratchpad(uri)).board.lanes.some((l) => l.title === 'Temp'),
    false,
  );

  // Full multi-op execution order: addLane -> renameLane -> setDoneLane -> reorderLanes -> deleteLane
  const multi = await store.configureBoard(uri, {
    addLane: 'Ship',
    renameLane: { lane: 'Ship', title: 'Released' },
    setDoneLane: 'Released',
    reorderLanes: ['Released', 'To Do', 'In Progress', 'Review', 'QA', 'Done'],
    deleteLane: 'Done',
  });
  assert.deepEqual(
    multi.scratchpad.board.lanes.map((l) => ({ title: l.title, role: l.role })),
    [
      { title: 'Released', role: 'done' },
      { title: 'To Do', role: 'default' },
      { title: 'In Progress', role: 'active' },
      { title: 'Review', role: 'active' },
      { title: 'QA', role: 'active' },
    ],
  );
  await store.configureBoard(uri, {
    addLane: 'Done',
    setDoneLane: 'Done',
    reorderLanes: ['To Do', 'In Progress', 'Review', 'QA', 'Done', 'Released'],
    deleteLane: 'Released',
  });

  // Seed todos in QA and Done to verify setDoneLane sync and execution order
  const tQa = (await store.addTodo(uri, 'QA Card', { lane: 'QA' })).todos[0];
  const tDone = (await store.addTodo(uri, 'Done Card', { lane: 'Done' })).todos.find(
    (i) => i.text === 'Done Card',
  );
  assert.equal(tDone.done, true);

  // setDoneLane('QA') flips roles and syncs done/doneAt on old and new done lanes
  const movedDone = await store.configureBoard(uri, { setDoneLane: 'QA' });
  const syncedQa = movedDone.scratchpad.todos.find((i) => i.id === tQa.id);
  const syncedOldDone = movedDone.scratchpad.todos.find((i) => i.id === tDone.id);
  assert.equal(syncedQa.done, true);
  assert.ok(syncedQa.doneAt);
  assert.equal(syncedOldDone.done, false);
  assert.equal(syncedOldDone.doneAt, null);

  // Mark QA card's lane as done via setDoneLane(null) -> preserves done/doneAt with 0 done lanes
  const clearedDone = await store.configureBoard(uri, { setDoneLane: null });
  assert.equal(
    clearedDone.scratchpad.board.lanes.some((l) => l.role === 'done'),
    false,
  );
  assert.equal(clearedDone.scratchpad.todos.find((i) => i.id === tQa.id).done, true);
  assert.ok(clearedDone.scratchpad.todos.find((i) => i.id === tQa.id).doneAt);

  // Delete non-empty lane migrates cards to first surviving lane and returns migratedCount
  const delRes = await store.configureBoard(uri, { deleteLane: 'QA' });
  assert.equal(delRes.migratedCount, 1);
  assert.equal(delRes.scratchpad.todos.find((i) => i.id === tQa.id).laneId, 'lane_todo');
  assert.equal(delRes.scratchpad.todos.find((i) => i.id === tQa.id).done, true);

  // Deleting default lane promotes first surviving non-done lane; deleting done lane preserves done flags
  const afterSetDone = await store.configureBoard(uri, { setDoneLane: 'Done' });
  const syncedQaAfterDone = afterSetDone.scratchpad.todos.find((i) => i.id === tQa.id);
  const syncedDoneAfterDone = afterSetDone.scratchpad.todos.find((i) => i.id === tDone.id);
  assert.equal(syncedQaAfterDone.done, false);
  assert.equal(syncedQaAfterDone.doneAt, null);
  assert.equal(syncedDoneAfterDone.done, true);
  assert.ok(syncedDoneAfterDone.doneAt);

  await store.configureBoard(uri, { deleteLane: 'lane_todo' });
  const afterDelDefault = await store.getScratchpad(uri);
  assert.equal(afterDelDefault.board.lanes[0].role, 'default');

  await store.configureBoard(uri, { deleteLane: 'Done' });
  const afterDelDone = await store.getScratchpad(uri);
  assert.equal(
    afterDelDone.board.lanes.some((l) => l.role === 'done'),
    false,
  );
  const tDoneAfterDel = afterDelDone.todos.find((i) => i.id === tDone.id);
  assert.equal(tDoneAfterDel.done, true);
  assert.ok(tDoneAfterDel.doneAt);

  // Single remaining lane cannot be deleted
  const ids = afterDelDone.board.lanes.map((l) => l.id);
  for (let i = 0; i < ids.length - 1; i += 1) {
    await store.configureBoard(uri, { deleteLane: ids[i] });
  }
  const lastId = (await store.getScratchpad(uri)).board.lanes[0].id;
  await assert.rejects(
    () => store.configureBoard(uri, { deleteLane: lastId }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
});

test('17. configureBoard({ lanes }) full replacement validates invariants, generates IDs, promotes default, and migrates orphans', async (t) => {
  const root = makeTempDir('agy-todo-cfg-full-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  const a = (await store.addTodo(uri, 'Orphan Card', { lane: 'Review' })).todos[0];
  await store.toggleTodo(uri, a.id, true); // previousLaneId = 'lane_review'
  const b = (await store.addTodo(uri, 'Keep Card', { lane: 'In Progress' })).todos.find(
    (i) => i.text === 'Keep Card',
  );

  // Validation rejections
  for (const badLanes of [
    [],
    [{ title: '   ' }],
    [
      { id: 'dup', title: 'A' },
      { id: 'dup', title: 'B' },
    ],
    [{ title: 'A', role: 'invalid' }],
    [
      { title: 'A', role: 'done' },
      { title: 'B', role: 'done' },
    ],
    [
      { title: 'A', role: 'default' },
      { title: 'B', role: 'default' },
    ],
  ]) {
    await assert.rejects(
      () => store.configureBoard(uri, { lanes: badLanes }),
      (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
      `Expected ValidationError for lanes ${JSON.stringify(badLanes)}`,
    );
  }

  // Valid replacement: generates IDs, auto-promotes default, migrates orphan, clears orphan previousLaneId, syncs done
  const replaced = await store.configureBoard(uri, {
    lanes: [
      { id: 'lane_in_progress', title: 'Doing', role: 'active' },
      { title: 'Shipped', role: 'done' },
    ],
  });
  assert.equal(replaced.migratedCount, 1);
  assert.equal(replaced.scratchpad.board.lanes.length, 2);
  assert.equal(replaced.scratchpad.board.lanes[0].id, 'lane_in_progress');
  assert.equal(replaced.scratchpad.board.lanes[0].role, 'default');
  assert.match(replaced.scratchpad.board.lanes[1].id, /^lane_[0-9a-f]{8}$/);
  assert.equal(replaced.scratchpad.board.lanes[1].role, 'done');

  const cardA = replaced.scratchpad.todos.find((i) => i.id === a.id);
  const cardB = replaced.scratchpad.todos.find((i) => i.id === b.id);
  assert.equal(cardA.laneId, 'lane_in_progress');
  assert.equal(cardA.previousLaneId, null);
  assert.equal(cardA.done, false);
  assert.equal(cardA.doneAt, null);
  assert.equal(cardB.laneId, 'lane_in_progress');
  assert.equal(cardB.done, false);

  const orders = replaced.scratchpad.todos.map((i) => i.order).sort((x, y) => x - y);
  assert.deepEqual(orders, [0, 1]);

  // Replacement with 0 done lanes preserves existing done/doneAt flags
  const shippedId = replaced.scratchpad.board.lanes[1].id;
  await store.moveTodo(uri, cardA.id, shippedId);
  const noDoneRes = await store.configureBoard(uri, {
    lanes: [{ id: shippedId, title: 'Archive', role: 'default' }],
  });
  assert.equal(noDoneRes.migratedCount, 1);
  assert.equal(
    noDoneRes.scratchpad.board.lanes.some((l) => l.role === 'done'),
    false,
  );
  const archivedA = noDoneRes.scratchpad.todos.find((i) => i.id === a.id);
  assert.equal(archivedA.done, true);
  assert.ok(archivedA.doneAt);
});

test('18. hardened board invariants: 1-lane setDoneLane, 2-lane deleteLane promotion, dangling toggleTodo, null laneId, forbidden lane IDs', async (t) => {
  const root = makeTempDir('agy-todo-invariants-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  const uri = pathToFileURL(workspaceDir).href;

  const store = createStore({ dataDir });
  const { projectKey } = await store.resolveProjectAsync(uri);
  const projectFile = join(dataDir, 'projects', `${projectKey}.json`);

  // (1) 1-lane board setDoneLane rejects with ValidationError leaving open todo done === false & lane role === 'default'
  const added1 = await store.addTodo(uri, 'Solo Open');
  const soloId = added1.todos[0].id;
  await store.configureBoard(uri, {
    lanes: [{ id: 'solo', title: 'Solo', role: 'default' }],
  });
  await assert.rejects(
    () => store.configureBoard(uri, { setDoneLane: 'solo' }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  const after1 = await store.getScratchpad(uri);
  assert.equal(after1.board.lanes[0].role, 'default');
  assert.equal(after1.todos.find((i) => i.id === soloId).done, false);

  // (2) 2-lane [default, done] board deleteLane: 'todo' migrates open todos into surviving lane promoted to role: 'default' with done === false & doneAt === null
  await store.configureBoard(uri, {
    lanes: [
      { id: 'todo', title: 'To Do', role: 'default' },
      { id: 'done', title: 'Done', role: 'done' },
    ],
  });
  const del2 = await store.configureBoard(uri, { deleteLane: 'todo' });
  assert.equal(del2.scratchpad.board.lanes.length, 1);
  assert.equal(del2.scratchpad.board.lanes[0].id, 'done');
  assert.equal(del2.scratchpad.board.lanes[0].role, 'default');
  const migratedSolo = del2.scratchpad.todos.find((i) => i.id === soloId);
  assert.equal(migratedSolo.laneId, 'done');
  assert.equal(migratedSolo.done, false);
  assert.equal(migratedSolo.doneAt, null);

  // (3) toggleTodo on externally edited JSON with board present and dangling laneId: 'missing_lane'
  await store.configureBoard(uri, {
    lanes: [
      { id: 'lane_todo', title: 'To Do', role: 'default' },
      { id: 'lane_progress', title: 'In Progress', role: 'active' },
      { id: 'lane_done', title: 'Done', role: 'done' },
    ],
  });
  const danglingPad = JSON.parse(readFileSync(projectFile, 'utf8'));
  const danglingTodo = {
    id: 'tod_dangling',
    text: 'Dangling Open',
    done: false,
    createdAt: new Date().toISOString(),
    doneAt: null,
    laneId: 'missing_lane',
  };
  const danglingDoneTodo = {
    id: 'tod_dangling_done',
    text: 'Dangling Done',
    done: true,
    createdAt: new Date().toISOString(),
    doneAt: new Date().toISOString(),
    laneId: 'missing_lane',
    previousLaneId: 'lane_progress',
  };
  danglingPad.todos.push(danglingTodo, danglingDoneTodo);
  writeFileSync(projectFile, JSON.stringify(danglingPad, null, 2), 'utf8');

  const toggledOn = await store.toggleTodo(uri, 'tod_dangling', true);
  const tOn = toggledOn.todos.find((i) => i.id === 'tod_dangling');
  assert.equal(tOn.done, true);
  assert.equal(tOn.laneId, 'lane_done');
  assert.equal(tOn.previousLaneId, 'lane_todo');

  const toggledOff = await store.toggleTodo(uri, 'tod_dangling_done', false);
  const tOff = toggledOff.todos.find((i) => i.id === 'tod_dangling_done');
  assert.equal(tOff.done, false);
  assert.equal(tOff.laneId, 'lane_progress');
  assert.equal(tOff.previousLaneId, null);

  // (4) addTodo & updateTodo reject laneId: null (even when lane is also provided)
  await assert.rejects(
    () => store.addTodo(uri, 'A', { laneId: null }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => store.addTodo(uri, 'A', { laneId: null, lane: 'To Do' }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => store.updateTodo(uri, soloId, { text: 'B', laneId: null }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => store.updateTodo(uri, soloId, { laneId: null, lane: 'To Do' }),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );

  // (5) forbidden lane IDs rejected in configureBoard and dropped by sanitizeBoard on disk load
  for (const forbiddenId of ['__proto__', 'constructor', 'prototype']) {
    await assert.rejects(
      () =>
        store.configureBoard(uri, { lanes: [{ id: forbiddenId, title: 'Bad', role: 'default' }] }),
      (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
      `Expected ValidationError for forbidden lane id ${forbiddenId}`,
    );
  }
  const diskPad = JSON.parse(readFileSync(projectFile, 'utf8'));
  const protoLane = JSON.parse('{"id":"__proto__","title":"Proto","role":"active"}');
  diskPad.board.lanes.push(protoLane);
  writeFileSync(projectFile, JSON.stringify(diskPad, null, 2), 'utf8');
  const loaded = await store.getScratchpad(uri);
  assert.equal(
    loaded.board.lanes.some((l) => l.id === '__proto__'),
    false,
  );
  assert.equal(loaded.board.lanes.length, 3);
});

test('14. Repeat writes skip index.json rewrites and mutateProject releases project lock before index registration', async (t) => {
  const root = makeTempDir('agy-todo-index-reg-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ws1 = join(root, 'ws-one');
  const ws2 = join(root, 'ws-two');
  const dataDir = join(root, 'data');
  mkdirSync(ws1, { recursive: true });
  mkdirSync(ws2, { recursive: true });
  const uri1 = pathToFileURL(ws1).href;
  const uri2 = pathToFileURL(ws2).href;

  const store = createStore({ dataDir });
  const info1 = await store.resolveProjectAsync(uri1);
  const info2 = await store.resolveProjectAsync(uri2);
  const indexFile = join(dataDir, 'index.json');
  const indexLock = `${indexFile}.lock`;
  const proj2File = join(dataDir, 'projects', `${info2.projectKey}.json`);
  const proj2Lock = `${proj2File}.lock`;

  // Seed corrupt index.json to verify quarantine still runs on first project registration
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(indexFile, '{not valid json', 'utf8');

  const first = await store.saveNotes(uri1, 'first write');
  assert.equal(existsSync(indexFile), true);
  const quarantined = readdirSync(dataDir).filter((name) => name.startsWith('index.corrupt.'));
  assert.equal(quarantined.length, 1);

  const indexBefore = readFileSync(indexFile, 'utf8');
  const parsedBefore = JSON.parse(indexBefore);
  assert.equal(parsedBefore[info1.projectKey].canonicalPath, info1.canonicalPath);
  assert.equal(parsedBefore[info1.projectKey].displayName, info1.displayName);
  assert.equal(parsedBefore[info1.projectKey].updatedAt, first.updatedAt);

  // Hold index.json.lock externally: repeat saveNotes on registered ws1 must succeed
  // immediately without touching index.json.lock or rewriting index.json.
  writeFileSync(indexLock, String(process.pid), { flag: 'wx' });
  try {
    const second = await store.saveNotes(uri1, 'second write');
    assert.equal(second.notes, 'second write');
    const third = await store.saveNotes(uri1, 'third write');
    assert.equal(third.notes, 'third write');
    assert.equal(readFileSync(indexFile, 'utf8'), indexBefore);

    // For an unregistered workspace (ws2), mutateProject writes <projectKey>.json and
    // releases <projectKey>.json.lock BEFORE waiting on index.json.lock.
    const ws2Promise = store.saveNotes(uri2, 'ws2 initial');
    const deadline = Date.now() + 2000;
    while ((!existsSync(proj2File) || existsSync(proj2Lock)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(
      existsSync(proj2File),
      true,
      'Expected ws2 project file written while index lock held',
    );
    assert.equal(
      existsSync(proj2Lock),
      false,
      'Expected ws2 project lock released before index lock',
    );

    // Release index.json.lock so ws2 registration completes cleanly
    rmSync(indexLock, { force: true });
    await ws2Promise;
  } finally {
    rmSync(indexLock, { force: true });
  }

  const indexAfter = JSON.parse(readFileSync(indexFile, 'utf8'));
  assert.equal(indexAfter[info2.projectKey].canonicalPath, info2.canonicalPath);
  assert.equal(indexAfter[info2.projectKey].displayName, info2.displayName);
  assert.equal(existsSync(indexLock), false);
});

test('appendNotes preserves separator semantics, validates input, and serializes concurrent appends without lost updates', async (t) => {
  const root = makeTempDir('agy-todo-append-notes-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'repo');
  mkdirSync(wsDir, { recursive: true });
  const uri = pathToFileURL(wsDir).href;

  const store = createStore({ dataDir });

  // Non-string text rejected
  await assert.rejects(
    () => store.appendNotes(uri, 123),
    (err) => err instanceof ValidationError && err.code === 'VALIDATION_ERROR',
  );

  // Empty initial + empty text stays empty
  const emptyPad = await store.appendNotes(uri, '');
  assert.equal(emptyPad.notes, '');

  // Empty initial + non-empty sets notes without leading separator
  const firstPad = await store.appendNotes(uri, 'First line');
  assert.equal(firstPad.notes, 'First line');

  // Existing + empty text preserves existing without trailing separator
  const unchangedPad = await store.appendNotes(uri, '');
  assert.equal(unchangedPad.notes, 'First line');

  // Existing + non-empty joins with \n\n
  const secondPad = await store.appendNotes(uri, 'Second line');
  assert.equal(secondPad.notes, 'First line\n\nSecond line');

  // Concurrent appends across two store instances preserve both strings
  const storeA = createStore({ dataDir });
  const storeB = createStore({ dataDir });
  await Promise.all([
    storeA.appendNotes(uri, 'Concurrent A'),
    storeB.appendNotes(uri, 'Concurrent B'),
  ]);

  const finalPad = await store.getScratchpad(uri);
  const parts = finalPad.notes.split('\n\n');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'First line');
  assert.equal(parts[1], 'Second line');
  assert.equal(parts.includes('Concurrent A'), true);
  assert.equal(parts.includes('Concurrent B'), true);
});

test('getScratchpadConditional uses stat-based version tokens and skips fsp.readFile and JSON.parse when unchanged', async (t) => {
  const root = makeTempDir('agy-todo-cond-store-');
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'ws');
  mkdirSync(wsDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = createStore({ dataDir });
  const uri = pathToFileURL(wsDir).href;

  // Missing project file returns absent marker and empty scratchpad
  const first = await store.getScratchpadConditional(uri);
  assert.equal(first.unchanged, false);
  assert.match(first.version, /:absent$/);
  assert.equal(first.data.notes, '');

  // Matching absent marker returns unchanged without reading disk
  const origReadFile = fsp.readFile;
  const origJsonParse = JSON.parse;
  let readCalls = 0;
  let parseCalls = 0;
  fsp.readFile = async (...args) => {
    readCalls += 1;
    return origReadFile.apply(fsp, args);
  };
  JSON.parse = (...args) => {
    parseCalls += 1;
    return origJsonParse.apply(JSON, args);
  };
  t.after(() => {
    fsp.readFile = origReadFile;
    JSON.parse = origJsonParse;
  });

  const absentUnchanged = await store.getScratchpadConditional(uri, first.version);
  assert.equal(absentUnchanged.unchanged, true);
  assert.equal(absentUnchanged.version, first.version);
  assert.equal(readCalls, 0);
  assert.equal(parseCalls, 0);

  // External write changes stat token -> returns full updated scratchpad
  fsp.readFile = origReadFile;
  JSON.parse = origJsonParse;
  await store.saveNotes(uri, 'Updated by MCP');
  await store.addTodo(uri, 'Check conditional polling');

  const updated = await store.getScratchpadConditional(uri, first.version);
  assert.equal(updated.unchanged, false);
  assert.notEqual(updated.version, first.version);
  assert.equal(updated.data.notes, 'Updated by MCP');
  assert.equal(updated.data.todos.length, 1);

  // Subsequent conditional call with latest version skips fsp.readFile and JSON.parse
  readCalls = 0;
  parseCalls = 0;
  fsp.readFile = async (...args) => {
    readCalls += 1;
    return origReadFile.apply(fsp, args);
  };
  JSON.parse = (...args) => {
    parseCalls += 1;
    return origJsonParse.apply(JSON, args);
  };

  const hit = await store.getScratchpadConditional(uri, updated.version);
  assert.equal(hit.unchanged, true);
  assert.equal(hit.version, updated.version);
  assert.equal(readCalls, 0);
  assert.equal(parseCalls, 0);
});
