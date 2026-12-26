import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { startPreview } from '../../../scripts/preview.mjs';

test('startPreview seeds sample data, serves built assets, and cleans up temp dir on close', async () => {
  const preview = await startPreview({ port: 0 });
  try {
    assert.ok(preview.port > 0, 'expected ephemeral port > 0');
    assert.ok(preview.uiToken && preview.uiToken.length >= 16, 'expected non-empty uiToken');
    assert.ok(preview.lightUrl.includes('theme=light'), 'lightUrl should include theme=light');
    assert.ok(preview.darkUrl.includes('theme=dark'), 'darkUrl should include theme=dark');
    assert.ok(
      preview.lightUrl.includes(`token=${encodeURIComponent(preview.uiToken)}`),
      'lightUrl should include token=',
    );
    assert.ok(
      preview.darkUrl.includes(`token=${encodeURIComponent(preview.uiToken)}`),
      'darkUrl should include token=',
    );

    const encodedWorkspace = encodeURIComponent(preview.workspaceDir);
    assert.ok(
      preview.lightUrl.includes(`workspace=${encodedWorkspace}`),
      'lightUrl should include encoded workspace=',
    );
    assert.ok(
      preview.darkUrl.includes(`workspace=${encodedWorkspace}`),
      'darkUrl should include encoded workspace=',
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
    assert.equal(typeof scratchpad.notes, 'string');
    assert.ok(scratchpad.notes.includes('# '), 'notes should contain a Markdown heading');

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
