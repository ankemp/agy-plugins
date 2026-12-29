import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import os from 'node:os';
import path from 'node:path';

import { startPreview, assertBuiltBundle } from '../../../scripts/preview.mjs';

test('startPreview seeds sample data, serves built assets, and cleans up temp dir on close', async () => {
  const preview = await startPreview({ port: 0 });
  try {
    assert.ok(preview.port > 0, 'expected ephemeral port > 0');
    assert.equal(typeof preview.uiToken, 'string', 'expected preview.uiToken string');
    assert.ok(preview.uiToken.length >= 16, 'expected non-empty preview.uiToken');
    assert.ok(preview.lightUrl.includes('theme=light'), 'lightUrl should include theme=light');
    assert.ok(preview.darkUrl.includes('theme=dark'), 'darkUrl should include theme=dark');

    const encodedWorkspace = encodeURIComponent(preview.workspaceDir);
    const encodedToken = encodeURIComponent(preview.uiToken);
    assert.ok(
      preview.lightUrl.includes(`workspace=${encodedWorkspace}`),
      'lightUrl should include encoded workspace=',
    );
    assert.ok(
      preview.darkUrl.includes(`workspace=${encodedWorkspace}`),
      'darkUrl should include encoded workspace=',
    );
    assert.ok(
      preview.lightUrl.includes(`token=${encodedToken}`),
      'lightUrl should include encoded token=',
    );
    assert.ok(
      preview.darkUrl.includes(`token=${encodedToken}`),
      'darkUrl should include encoded token=',
    );

    const indexRes = await fetch(`${preview.url}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') || '', /text\/html/i);
    const indexHtml = await indexRes.text();
    assert.ok(
      indexHtml.includes('<script src="/preload.js">'),
      'index.html should load /preload.js',
    );

    const preloadRes = await fetch(`${preview.url}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.equal(preloadRes.headers.get('cache-control'), 'no-store');
    assert.equal(preloadRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    const preloadJs = await preloadRes.text();
    assert.ok(preloadJs.includes('window.sidecar'), 'preload.js should expose window.sidecar');

    const cm6Res = await fetch(`${preview.url}/vendor/cm6-bundle.js`);
    assert.equal(cm6Res.status, 200);
    const cm6Js = await cm6Res.text();
    assert.ok(cm6Js.trim().length > 0, 'cm6-bundle.js should be non-empty');

    const sidecarUiRes = await fetch(`${preview.url}/vendor/sidecar-ui.js`);
    assert.equal(sidecarUiRes.status, 200);
    assert.match(sidecarUiRes.headers.get('content-type') || '', /javascript/i);
    assert.ok((await sidecarUiRes.text()).trim().length > 0, 'sidecar-ui.js should be non-empty');

    const boardSchemaRes = await fetch(`${preview.url}/vendor/board-schema.js`);
    assert.equal(boardSchemaRes.status, 200);
    assert.match(boardSchemaRes.headers.get('content-type') || '', /javascript/i);
    const boardSchemaJs = await boardSchemaRes.text();
    assert.ok(
      boardSchemaJs.includes('AGYTodoBoardSchema'),
      'board-schema.js should expose AGYTodoBoardSchema',
    );

    const boardRes = await fetch(`${preview.url}/board.js`);
    assert.equal(boardRes.status, 200);
    assert.match(boardRes.headers.get('content-type') || '', /javascript/i);
    assert.ok((await boardRes.text()).trim().length > 0, 'board.js should be non-empty');

    const unauthRes = await fetch(`${preview.url}/api/scratchpad?workspaceUri=${encodedWorkspace}`);
    assert.equal(unauthRes.status, 401);

    const authHeaders = { 'X-Sidecar-Token': preview.uiToken };

    const scratchpadRes = await fetch(
      `${preview.url}/api/scratchpad?workspaceUri=${encodedWorkspace}`,
      { headers: authHeaders },
    );
    assert.equal(scratchpadRes.status, 200);
    const scratchpad = await scratchpadRes.json();
    assert.ok(Array.isArray(scratchpad.links) && scratchpad.links.length >= 2);
    assert.ok(Array.isArray(scratchpad.todos) && scratchpad.todos.length >= 4);
    assert.ok(scratchpad.todos.some((todo) => todo.done === true));
    assert.ok(scratchpad.todos.some((todo) => todo.done === false));
    assert.ok(
      scratchpad.todos.filter((todo) => typeof todo.description === 'string' && todo.description)
        .length >= 2,
      'expected at least 2 seeded todos with Markdown descriptions',
    );
    assert.equal(scratchpad.board, undefined, 'preview should start without board (List mode)');
    assert.equal(typeof scratchpad.notes, 'string');
    assert.ok(scratchpad.notes.includes('# '), 'notes should contain a Markdown heading');

    // Non-GET API routes require preview.uiToken
    const unauthPost = await fetch(`${preview.url}/api/todos/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceUri: preview.workspaceDir, text: 'Unauthorized item' }),
    });
    assert.equal(unauthPost.status, 401);

    const authPost = await fetch(`${preview.url}/api/todos/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': preview.uiToken,
      },
      body: JSON.stringify({ workspaceUri: preview.workspaceDir, text: 'Authorized item' }),
    });
    assert.equal(authPost.status, 200);

    const projectFilesRes = await fetch(
      `${preview.url}/api/files?scope=project&workspaceUri=${encodedWorkspace}`,
      { headers: authHeaders },
    );
    assert.equal(projectFilesRes.status, 200);
    const projectFiles = await projectFilesRes.json();
    assert.ok(Array.isArray(projectFiles.files) && projectFiles.files.length >= 1);

    const globalFilesRes = await fetch(`${preview.url}/api/files?scope=global`, {
      headers: authHeaders,
    });
    assert.equal(globalFilesRes.status, 200);
    const globalFiles = await globalFilesRes.json();
    assert.ok(Array.isArray(globalFiles.files) && globalFiles.files.length >= 1);
  } finally {
    await preview.close();
  }

  assert.equal(fs.existsSync(preview.dataDir), false, 'temp dataDir should be removed on close');
});

test('assertBuiltBundle requires cm6-bundle.js, sidecar-ui.js, board-schema.js, and board.js', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-todo-bundle-check-'));
  try {
    const vendorDir = path.join(tmpDir, 'vendor');
    fs.mkdirSync(vendorDir, { recursive: true });
    fs.writeFileSync(path.join(vendorDir, 'cm6-bundle.js'), '// cm6');

    assert.throws(() => assertBuiltBundle(tmpDir), /pnpm --filter agy-todo build/i);

    fs.writeFileSync(path.join(vendorDir, 'sidecar-ui.js'), '// sidecar-ui');
    assert.throws(() => assertBuiltBundle(tmpDir), /pnpm --filter agy-todo build/i);

    fs.writeFileSync(path.join(vendorDir, 'board-schema.js'), '// board-schema');
    assert.throws(() => assertBuiltBundle(tmpDir), /pnpm --filter agy-todo build/i);

    fs.writeFileSync(path.join(tmpDir, 'board.js'), '// board');
    assert.doesNotThrow(() => assertBuiltBundle(tmpDir));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
