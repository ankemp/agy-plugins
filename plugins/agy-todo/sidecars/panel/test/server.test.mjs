import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { createApiRoutes, startServer } from '../main.mjs';

function makeTempDir(prefix = 'agy-todo-server-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createMockSidecarSdk() {
  class MockResponse {
    constructor(body, { contentType = 'text/plain', status = 200, headers } = {}) {
      this.body = body;
      this.contentType = contentType;
      this.status = status;
      this.headers = headers;
    }
  }

  class MockSidecarApp {
    #server;
    #pages = new Map();
    #apis = new Map();

    page(path, handler) {
      this.#pages.set(path, handler);
    }

    api(path, handler, method = 'POST') {
      if (!this.#apis.has(path)) {
        this.#apis.set(path, new Map());
      }
      this.#apis.get(path).set(method.toUpperCase(), handler);
    }

    run() {
      this.#pages.set(
        '/preload.js',
        () =>
          'window.sidecar = { fetch: window.fetch.bind(window), getWorkspaceUris: async () => [], onWorkspaceChange: () => () => {} };',
      );

      const server = createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');

        if (req.method === 'GET' && this.#pages.has(url.pathname)) {
          const content = await this.#pages.get(url.pathname)();
          if (content instanceof MockResponse) {
            res.writeHead(content.status || 200, {
              'Content-Type': content.contentType,
              ...content.headers,
            });
            res.end(content.body);
            return;
          }
          const isJS = url.pathname.endsWith('.js');
          res.writeHead(200, {
            'Content-Type': isJS ? 'application/javascript' : 'text/html',
          });
          res.end(content);
          return;
        }

        if (this.#apis.has(url.pathname)) {
          const methodMap = this.#apis.get(url.pathname);
          if (!methodMap.has(req.method)) {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Method Not Allowed' }));
            return;
          }
          const handler = methodMap.get(req.method);
          let body = '';
          req.on('data', (chunk) => {
            body += chunk;
          });
          req.on('end', async () => {
            try {
              const data = {};
              if (req.method === 'GET' || url.searchParams.size > 0) {
                for (const [key, value] of url.searchParams.entries()) {
                  if (key.toLowerCase() !== 'token') {
                    data[key] = value;
                  }
                }
              }
              if (body) {
                Object.assign(data, JSON.parse(body));
              }
              const result = await handler(data);
              if (
                result instanceof MockResponse ||
                (result &&
                  typeof result === 'object' &&
                  result.contentType &&
                  result.body !== undefined)
              ) {
                const status = result.status || 200;
                const respBody =
                  typeof result.body === 'string' ? result.body : Buffer.from(result.body);
                res.writeHead(status, {
                  'Content-Type': result.contentType,
                  ...result.headers,
                });
                res.end(respBody);
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(result));
            } catch (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        res.writeHead(404);
        res.end('Not found');
      });

      return new Promise((resolve) => {
        this.#server = server.listen(0, '127.0.0.1', () => {
          resolve(server);
        });
      });
    }

    close() {
      return new Promise((resolve) =>
        this.#server ? this.#server.close(() => resolve()) : resolve(),
      );
    }
  }

  return { SidecarApp: MockSidecarApp, Response: MockResponse };
}

async function fetchJson(baseUrl, path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, options);
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { status: res.status, headers: res.headers, data };
}

function postJson(baseUrl, path, payload, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers['X-Sidecar-Token'] = token;
  }
  return fetchJson(baseUrl, path, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
}

function getJson(baseUrl, path, token) {
  const headers = token ? { 'X-Sidecar-Token': token } : undefined;
  return fetchJson(baseUrl, path, headers ? { headers } : {});
}

function rawHttpRequest({ port, method, path, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = text;
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, data, text });
        });
      },
    );
    req.on('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

test('standalone mode serves static assets and /preload.js with accurate MIME types', async (t) => {
  const root = makeTempDir('agy-todo-static-');
  const dataDir = join(root, 'data');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const handle = await startServer({ port: 0, dataDir });
  t.after(() => handle.close());

  assert.equal(handle.mode, 'standalone');
  assert.ok(handle.port > 0);
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  const cases = [
    { path: '/', contentType: 'text/html', snippet: '<title>AGY Todo</title>' },
    { path: '/styles.css', contentType: 'text/css', snippet: '.app-shell' },
    { path: '/app.js', contentType: 'application/javascript', snippet: '/api/scratchpad' },
    { path: '/helpers.js', contentType: 'application/javascript', snippet: 'createNotesAutosaver' },
    {
      path: '/vendor/cm6-bundle.js',
      contentType: 'application/javascript; charset=utf-8',
      snippet: 'AGYCodeMirror',
    },
    {
      path: '/vendor/board-schema.js',
      contentType: 'application/javascript; charset=utf-8',
      snippet: 'AGYTodoBoardSchema',
    },
    {
      path: '/notes-editor.js',
      contentType: 'application/javascript; charset=utf-8',
      snippet: 'AGYNotesEditor',
    },
    {
      path: '/board.js',
      contentType: 'application/javascript; charset=utf-8',
      snippet: 'AGYTodoBoard',
    },
    { path: '/preload.js', contentType: 'application/javascript', snippet: 'window.sidecar' },
  ];

  for (const c of cases) {
    const res = await fetch(`${baseUrl}${c.path}`);
    assert.equal(res.status, 200, `Expected 200 for ${c.path}`);
    const ct = res.headers.get('content-type') || '';
    assert.ok(ct.includes(c.contentType), `Expected ${c.contentType} for ${c.path}, got ${ct}`);
    const body = await res.text();
    assert.ok(body.includes(c.snippet), `Expected ${c.path} body to include ${c.snippet}`);
  }
});

test('standalone /preload.js supports conversationId, ?theme= presets, theme-change postMessage, window.sidecar.ui.openExternal, and X-Sidecar-Token', async (t) => {
  const root = makeTempDir('agy-todo-preload-');
  const dataDir = join(root, 'data');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const handle = await startServer({ port: 0, dataDir });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  const res = await fetch(`${baseUrl}/preload.js`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  const preloadCode = await res.text();

  assert.ok(
    handle.uiToken && /^[0-9a-f]{32}$/.test(handle.uiToken),
    'Expected 16-byte hex uiToken',
  );
  assert.ok(preloadCode.includes('theme-change'), 'Expected theme-change listener in /preload.js');
  assert.ok(
    preloadCode.includes('conversationId'),
    'Expected conversationId support in /preload.js',
  );

  function runPreload(search) {
    const cssProps = new Map();
    const eventHandlers = new Map();
    const mockWindow = {
      location: { search },
      addEventListener(type, fn) {
        if (!eventHandlers.has(type)) eventHandlers.set(type, []);
        eventHandlers.get(type).push(fn);
      },
      fetch: async (url, opts) => ({ url, opts }),
    };
    const mockDocument = {
      documentElement: {
        style: {
          setProperty(name, value) {
            cssProps.set(name, value);
          },
        },
      },
    };
    const context = {
      window: mockWindow,
      document: mockDocument,
      URLSearchParams,
      Headers,
      console,
    };
    vm.runInNewContext(preloadCode, context);
    return { sidecar: mockWindow.sidecar, cssProps, eventHandlers };
  }

  // Dark preset + conversationId + workspace + ui.openExternal + ?token= header forwarding
  const darkRun = runPreload(
    '?theme=dark&conversationId=conv-123&workspace=file:///tmp/proj&token=url-tok-1',
  );
  assert.equal(darkRun.sidecar.conversationId, 'conv-123');
  assert.equal(typeof darkRun.sidecar.ui?.openExternal, 'function');
  const forwarded = await darkRun.sidecar.fetch('/api/todos/add', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(forwarded.opts.headers.get('X-Sidecar-Token'), 'url-tok-1');
  assert.equal(forwarded.opts.headers.get('Content-Type'), 'application/json');
  assert.deepEqual(Array.from(await darkRun.sidecar.getWorkspaceUris()), ['file:///tmp/proj']);

  // Without ?token= in URL, sidecar.fetch automatically attaches the baked session uiToken
  const defaultTokenRun = runPreload('?theme=dark');
  const fetchCall = await defaultTokenRun.sidecar.fetch('/api/scratchpad');
  assert.equal(fetchCall.opts.headers.get('X-Sidecar-Token'), handle.uiToken);
  for (const token of [
    '--background',
    '--foreground',
    '--card',
    '--card-border',
    '--border',
    '--primary',
    '--primary-foreground',
    '--secondary',
    '--secondary-foreground',
    '--muted',
    '--muted-foreground',
    '--placeholder',
    '--error',
    '--ring',
    '--font-family',
    '--editor-font-family',
  ]) {
    assert.ok(darkRun.cssProps.get(token), `Expected ${token} to be set for ?theme=dark`);
  }

  // Light preset applies distinct light background/foreground
  const lightRun = runPreload('?theme=light');
  assert.equal(lightRun.sidecar.conversationId, '');
  assert.equal(typeof lightRun.sidecar.ui?.openExternal, 'function');
  for (const token of [
    '--background',
    '--foreground',
    '--card',
    '--card-border',
    '--border',
    '--primary',
    '--primary-foreground',
    '--secondary',
    '--secondary-foreground',
    '--muted',
    '--muted-foreground',
    '--placeholder',
    '--error',
    '--ring',
    '--font-family',
    '--editor-font-family',
  ]) {
    assert.ok(lightRun.cssProps.get(token), `Expected ${token} to be set for ?theme=light`);
  }
  assert.notEqual(
    darkRun.cssProps.get('--background'),
    lightRun.cssProps.get('--background'),
    'Dark and light presets should set distinct --background colors',
  );

  // Live theme-change postMessage updates :root CSS variables
  const msgRun = runPreload('');
  assert.equal(msgRun.cssProps.has('--background'), false);
  const messageHandlers = msgRun.eventHandlers.get('message') || [];
  assert.ok(messageHandlers.length > 0, 'Expected message event listener on window');
  for (const fn of messageHandlers) {
    fn({
      data: {
        type: 'theme-change',
        payload: {
          cssVariables: {
            '--background': '#111318',
            '--foreground': '#e5e7eb',
          },
        },
      },
    });
  }
  assert.equal(msgRun.cssProps.get('--background'), '#111318');
  assert.equal(msgRun.cssProps.get('--foreground'), '#e5e7eb');
});

test('standalone mode supports full scratchpad CRUD lifecycle and error status mapping', async (t) => {
  const root = makeTempDir('agy-todo-api-');
  const workspaceDir = join(root, 'my-project');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceUri = pathToFileURL(workspaceDir).href;
  const handle = await startServer({ port: 0, dataDir });
  t.after(() => handle.close());
  assert.equal(typeof handle.uiToken, 'string');
  assert.ok(handle.uiToken.length > 0);
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const token = handle.uiToken;

  // Initial GET
  const initial = await getJson(
    baseUrl,
    `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
    token,
  );
  assert.equal(initial.status, 200);
  assert.equal(initial.data.displayName, 'my-project');
  assert.deepEqual(initial.data.links, []);
  assert.deepEqual(initial.data.todos, []);
  assert.equal(initial.data.notes, '');

  // Add link (auto-prefix http:// for localhost)
  const linkRes = await postJson(
    baseUrl,
    '/api/links/add',
    {
      workspaceUri,
      label: 'Local API',
      url: 'localhost:4800/health',
    },
    token,
  );
  assert.equal(linkRes.status, 200);
  assert.equal(linkRes.data.links.length, 1);
  assert.equal(linkRes.data.links[0].url, 'http://localhost:4800/health');
  const linkId = linkRes.data.links[0].id;

  // Add two todos
  const t1 = await postJson(baseUrl, '/api/todos/add', { workspaceUri, text: 'First task' }, token);
  assert.equal(t1.status, 200);
  const t2 = await postJson(
    baseUrl,
    '/api/todos/add',
    { workspaceUri, text: 'Second task' },
    token,
  );
  assert.equal(t2.status, 200);
  assert.equal(t2.data.todos.length, 2);
  const id1 = t2.data.todos[0].id;
  const id2 = t2.data.todos[1].id;

  // Toggle first todo
  const toggled = await postJson(
    baseUrl,
    '/api/todos/toggle',
    {
      workspaceUri,
      id: id1,
      done: true,
    },
    token,
  );
  assert.equal(toggled.status, 200);
  assert.equal(toggled.data.todos[0].done, true);

  // Update second todo
  const updated = await postJson(
    baseUrl,
    '/api/todos/update',
    {
      workspaceUri,
      id: id2,
      text: 'Second task edited',
    },
    token,
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.data.todos[1].text, 'Second task edited');

  // Clear done
  const cleared = await postJson(baseUrl, '/api/todos/clear-done', { workspaceUri }, token);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.todos.length, 1);
  assert.equal(cleared.data.todos[0].id, id2);

  // Delete remaining todo
  const deletedTodo = await postJson(
    baseUrl,
    '/api/todos/delete',
    {
      workspaceUri,
      id: id2,
    },
    token,
  );
  assert.equal(deletedTodo.status, 200);
  assert.equal(deletedTodo.data.todos.length, 0);

  // Delete link
  const deletedLink = await postJson(
    baseUrl,
    '/api/links/delete',
    {
      workspaceUri,
      id: linkId,
    },
    token,
  );
  assert.equal(deletedLink.status, 200);
  assert.equal(deletedLink.data.links.length, 0);

  // Save notes & re-read
  const savedNotes = await postJson(
    baseUrl,
    '/api/notes',
    {
      workspaceUri,
      notes: 'Check Redis TLS before deploy',
    },
    token,
  );
  assert.equal(savedNotes.status, 200);
  assert.equal(savedNotes.data.notes, 'Check Redis TLS before deploy');

  const reloaded = await getJson(
    baseUrl,
    `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
    token,
  );
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.data.notes, 'Check Redis TLS before deploy');

  // Error mappings: 400 and 404
  const badUrl = await postJson(
    baseUrl,
    '/api/links/add',
    {
      workspaceUri,
      label: 'XSS',
      url: 'javascript:alert(1)',
    },
    token,
  );
  assert.equal(badUrl.status, 400);
  assert.ok(badUrl.data?.error);

  const missingWorkspace = await getJson(baseUrl, '/api/scratchpad', token);
  assert.equal(missingWorkspace.status, 400);
  assert.ok(missingWorkspace.data?.error);

  const missingTodo = await postJson(
    baseUrl,
    '/api/todos/toggle',
    {
      workspaceUri,
      id: 'tod_does_not_exist',
    },
    token,
  );
  assert.equal(missingTodo.status, 404);
  assert.ok(missingTodo.data?.error);
});

test('SidecarApp mode serves MIME types, persists scratchpad, and maps 400/404 errors', async (t) => {
  const root = makeTempDir('agy-todo-sdk-');
  const workspaceDir = join(root, 'sdk-project');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceUri = pathToFileURL(workspaceDir).href;
  const mockSdk = createMockSidecarSdk();
  const handle = await startServer({
    dataDir,
    sidecarSdk: mockSdk,
    forceSidecarSdk: true,
  });
  t.after(() => handle.close());

  assert.equal(handle.mode, 'sidecar_sdk');
  assert.ok(handle.port > 0);
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  // Static MIME types including styles.css via Response
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  assert.ok((htmlRes.headers.get('content-type') || '').includes('text/html'));

  const cssRes = await fetch(`${baseUrl}/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.ok((cssRes.headers.get('content-type') || '').includes('text/css'));

  const jsRes = await fetch(`${baseUrl}/app.js`);
  assert.equal(jsRes.status, 200);
  assert.ok((jsRes.headers.get('content-type') || '').includes('application/javascript'));

  const helpersRes = await fetch(`${baseUrl}/helpers.js`);
  assert.equal(helpersRes.status, 200);
  assert.ok((helpersRes.headers.get('content-type') || '').includes('application/javascript'));

  const vendorRes = await fetch(`${baseUrl}/vendor/cm6-bundle.js`);
  assert.equal(vendorRes.status, 200);
  assert.equal(vendorRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.ok((await vendorRes.text()).includes('AGYCodeMirror'));

  const notesEditorRes = await fetch(`${baseUrl}/notes-editor.js`);
  assert.equal(notesEditorRes.status, 200);
  assert.equal(notesEditorRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.ok((await notesEditorRes.text()).includes('AGYNotesEditor'));

  // CRUD smoke test in SidecarApp mode
  const addRes = await postJson(baseUrl, '/api/todos/add', {
    workspaceUri,
    text: 'Via SidecarApp',
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.data.todos[0].text, 'Via SidecarApp');

  const getRes = await fetchJson(
    baseUrl,
    `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.todos.length, 1);

  // Error mappings in SidecarApp mode
  const badUrl = await postJson(baseUrl, '/api/links/add', {
    workspaceUri,
    label: 'Bad',
    url: 'javascript:alert(1)',
  });
  assert.equal(badUrl.status, 400);
  assert.ok(badUrl.data?.error);

  const missingWorkspace = await fetchJson(baseUrl, '/api/scratchpad');
  assert.equal(missingWorkspace.status, 400);
  assert.ok(missingWorkspace.data?.error);

  const missingTodo = await postJson(baseUrl, '/api/todos/toggle', {
    workspaceUri,
    id: 'tod_missing',
  });
  assert.equal(missingTodo.status, 404);
  assert.ok(missingTodo.data?.error);
});

test('standalone files API routes handle save, list, import, rename, open, delete, settings, and errors', async (t) => {
  const root = makeTempDir('agy-todo-files-api-');
  const workspaceDir = join(root, 'proj');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const externalFile = join(root, 'external.md');
  writeFileSync(externalFile, '# External\n', 'utf8');

  const outsideSecret = join(root, 'outside-secret.txt');
  writeFileSync(outsideSecret, 'top-secret', 'utf8');

  const openedCalls = [];
  const handle = await startServer({
    port: 0,
    dataDir,
    editorRunner: async (filePath, opts) => {
      openedCalls.push({ filePath, opts });
      return { ok: true, editor: opts.editor, command: 'mock', args: [filePath] };
    },
  });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const token = handle.uiToken;
  const workspaceUri = pathToFileURL(workspaceDir).href;

  // Initial GET /api/files for global scope
  const initialGlobal = await getJson(baseUrl, '/api/files?scope=global', token);
  assert.equal(initialGlobal.status, 200);
  assert.equal(initialGlobal.data.scope, 'global');
  assert.deepEqual(initialGlobal.data.files, []);
  assert.equal(initialGlobal.data.settings.defaultEditor, 'system');

  // Save inline UTF-8 + duplicate auto-rename in project scope
  const s1 = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'project',
      workspaceUri,
      filename: 'spec.md',
      content: '# Spec 1',
    },
    token,
  );
  assert.equal(s1.status, 200);
  assert.equal(s1.data.savedFile.name, 'spec.md');

  const s2 = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'project',
      workspaceUri,
      filename: 'spec.md',
      content: '# Spec 2',
    },
    token,
  );
  assert.equal(s2.status, 200);
  assert.equal(s2.data.savedFile.name, 'spec-2.md');

  // Save base64 binary in project scope
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sBin = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'project',
      workspaceUri,
      filename: 'logo.png',
      content: pngHeader.toString('base64'),
      encoding: 'base64',
    },
    token,
  );
  assert.equal(sBin.status, 200);
  assert.deepEqual(readFileSync(sBin.data.savedFile.path), pngHeader);

  // List project files
  const projList = await getJson(
    baseUrl,
    `/api/files?scope=project&workspaceUri=${encodeURIComponent(workspaceUri)}`,
    token,
  );
  assert.equal(projList.status, 200);
  assert.equal(projList.data.scope, 'project');
  assert.equal(projList.data.files.length, 3);
  assert.equal(projList.data.settings.defaultEditor, 'system');

  // Import by path into global
  const imp = await postJson(
    baseUrl,
    '/api/files/import',
    {
      scope: 'global',
      sourcePath: externalFile,
    },
    token,
  );
  assert.equal(imp.status, 200);
  assert.equal(imp.data.savedFile.name, 'external.md');

  // Settings + Open (default, preset override, ad-hoc customCommand rejected, saved customCommand allowed)
  const setRes = await postJson(baseUrl, '/api/settings', { defaultEditor: 'subl' }, token);
  assert.equal(setRes.status, 200);
  assert.equal(setRes.data.settings.defaultEditor, 'subl');

  const openDefault = await postJson(
    baseUrl,
    '/api/files/open',
    {
      scope: 'global',
      filename: 'external.md',
    },
    token,
  );
  assert.equal(openDefault.status, 200);
  assert.equal(openedCalls.length, 1);
  assert.equal(openedCalls[0].opts.editor, 'subl');

  const openOverride = await postJson(
    baseUrl,
    '/api/files/open',
    {
      scope: 'global',
      filename: 'external.md',
      editor: 'code',
    },
    token,
  );
  assert.equal(openOverride.status, 200);
  assert.equal(openedCalls.length, 2);
  assert.equal(openedCalls[1].opts.editor, 'code');

  const openAdHocCustom = await postJson(
    baseUrl,
    '/api/files/open',
    {
      scope: 'global',
      filename: 'external.md',
      editor: 'custom',
      customCommand: '/usr/bin/touch /tmp/should-not-run',
    },
    token,
  );
  assert.equal(openAdHocCustom.status, 400);
  assert.equal(openedCalls.length, 2);

  const setCustom = await postJson(
    baseUrl,
    '/api/settings',
    { defaultEditor: 'custom', customEditorCommand: 'nvim -R' },
    token,
  );
  assert.equal(setCustom.status, 200);

  const openCustom = await postJson(
    baseUrl,
    '/api/files/open',
    {
      scope: 'global',
      filename: 'external.md',
      editor: 'custom',
    },
    token,
  );
  assert.equal(openCustom.status, 200);
  assert.equal(openedCalls.length, 3);
  assert.equal(openedCalls[2].opts.editor, 'custom');
  assert.equal(openedCalls[2].opts.customCommand, 'nvim -R');

  // Rename + Delete
  const ren = await postJson(
    baseUrl,
    '/api/files/rename',
    {
      scope: 'global',
      filename: 'external.md',
      newFilename: 'renamed.md',
    },
    token,
  );
  assert.equal(ren.status, 200);
  assert.equal(ren.data.renamedFile.name, 'renamed.md');

  const del = await postJson(
    baseUrl,
    '/api/files/delete',
    {
      scope: 'global',
      filename: 'renamed.md',
    },
    token,
  );
  assert.equal(del.status, 200);
  assert.equal(del.data.files.length, 0);

  // Symlink escape inside managed directory is rejected with 400 and never invokes editorRunner
  symlinkSync(outsideSecret, join(dataDir, 'files', 'global', 'escape.txt'));
  const openEscape = await postJson(
    baseUrl,
    '/api/files/open',
    {
      scope: 'global',
      filename: 'escape.txt',
    },
    token,
  );
  assert.equal(openEscape.status, 400);
  assert.equal(openedCalls.length, 3);

  // Error mappings: 400 traversal, 400 >10 MB decoded payload, 404 missing file/import, 413 >16 MB body
  const bad = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'global',
      filename: '../evil.md',
      content: 'x',
    },
    token,
  );
  assert.equal(bad.status, 400);

  const tooBigDecoded = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'global',
      filename: 'huge.txt',
      content: 'a'.repeat(10 * 1024 * 1024 + 1),
      encoding: 'utf8',
    },
    token,
  );
  assert.equal(tooBigDecoded.status, 400);

  const missingDelete = await postJson(
    baseUrl,
    '/api/files/delete',
    {
      scope: 'global',
      filename: 'nope.md',
    },
    token,
  );
  assert.equal(missingDelete.status, 404);

  const missingImport = await postJson(
    baseUrl,
    '/api/files/import',
    {
      scope: 'global',
      sourcePath: join(root, 'does-not-exist.md'),
    },
    token,
  );
  assert.equal(missingImport.status, 404);

  const oversizedBody = JSON.stringify({
    scope: 'global',
    filename: 'over16mb.txt',
    content: 'x'.repeat(16 * 1024 * 1024 + 1024),
  });
  const overLimitRes = await fetchJson(baseUrl, '/api/files/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': token,
    },
    body: oversizedBody,
  });
  assert.equal(overLimitRes.status, 413);
  assert.ok(overLimitRes.data?.error);
});

test('SidecarApp mode supports file storage, editor open, settings routes, and error mapping', async (t) => {
  const root = makeTempDir('agy-todo-files-sdk-');
  const workspaceDir = join(root, 'sdk-files-proj');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const externalFile = join(root, 'imported.md');
  writeFileSync(externalFile, '# Imported via SDK\n', 'utf8');

  const openedCalls = [];
  const mockSdk = createMockSidecarSdk();
  const handle = await startServer({
    dataDir,
    sidecarSdk: mockSdk,
    forceSidecarSdk: true,
    editorRunner: async (filePath, opts) => {
      openedCalls.push({ filePath, opts });
      return { ok: true, editor: opts.editor, command: 'mock', args: [filePath] };
    },
  });
  t.after(() => handle.close());

  assert.equal(handle.mode, 'sidecar_sdk');
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const workspaceUri = pathToFileURL(workspaceDir).href;

  // Save in project scope
  const saved = await postJson(baseUrl, '/api/files/save', {
    scope: 'project',
    workspaceUri,
    filename: 'notes.md',
    content: '# SDK Notes\n',
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.savedFile.name, 'notes.md');

  // Import into global scope
  const imp = await postJson(baseUrl, '/api/files/import', {
    scope: 'global',
    sourcePath: externalFile,
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.data.savedFile.name, 'imported.md');

  // Update settings & list files
  const setRes = await postJson(baseUrl, '/api/settings', {
    defaultEditor: 'custom',
    customEditorCommand: 'zed --wait',
  });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.data.settings.defaultEditor, 'custom');
  assert.equal(setRes.data.settings.customEditorCommand, 'zed --wait');

  const listRes = await fetchJson(
    baseUrl,
    `/api/files?scope=project&workspaceUri=${encodeURIComponent(workspaceUri)}`,
  );
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.files.length, 1);
  assert.equal(listRes.data.settings.defaultEditor, 'custom');
  assert.equal(listRes.data.settings.customEditorCommand, 'zed --wait');

  // Open using saved default custom editor
  const openDefault = await postJson(baseUrl, '/api/files/open', {
    scope: 'project',
    workspaceUri,
    filename: 'notes.md',
  });
  assert.equal(openDefault.status, 200);
  assert.equal(openedCalls.length, 1);
  assert.equal(openedCalls[0].opts.editor, 'custom');
  assert.equal(openedCalls[0].opts.customCommand, 'zed --wait');

  // Open with override editor
  const openOverride = await postJson(baseUrl, '/api/files/open', {
    scope: 'project',
    workspaceUri,
    filename: 'notes.md',
    editor: 'agy',
  });
  assert.equal(openOverride.status, 200);
  assert.equal(openedCalls.length, 2);
  assert.equal(openedCalls[1].opts.editor, 'agy');

  // Rename & delete
  const ren = await postJson(baseUrl, '/api/files/rename', {
    scope: 'project',
    workspaceUri,
    filename: 'notes.md',
    newFilename: 'renamed-notes.md',
  });
  assert.equal(ren.status, 200);
  assert.equal(ren.data.renamedFile.name, 'renamed-notes.md');

  const del = await postJson(baseUrl, '/api/files/delete', {
    scope: 'project',
    workspaceUri,
    filename: 'renamed-notes.md',
  });
  assert.equal(del.status, 200);
  assert.equal(del.data.files.length, 0);

  // Error mappings in SidecarApp mode
  const bad = await postJson(baseUrl, '/api/files/save', {
    scope: 'global',
    filename: '../bad.md',
    content: 'x',
  });
  assert.equal(bad.status, 400);

  const missing = await postJson(baseUrl, '/api/files/open', {
    scope: 'global',
    filename: 'missing.md',
  });
  assert.equal(missing.status, 404);
});

test('standalone server enforces token auth (401), Host/Origin checks (403), and JSON Content-Type (415)', async (t) => {
  const root = makeTempDir('agy-todo-sec-');
  const dataDir = join(root, 'data');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const openedCalls = [];
  const handle = await startServer({
    port: 0,
    dataDir,
    uiToken: 'test-session-token-1234',
    editorRunner: async (filePath, opts) => {
      openedCalls.push({ filePath, opts });
      return { ok: true, editor: opts.editor, command: 'mock', args: [filePath] };
    },
  });
  t.after(() => handle.close());

  assert.equal(handle.uiToken, 'test-session-token-1234');
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const token = handle.uiToken;

  // 1. Missing or wrong token on GET and POST -> 401 without leaking session token
  const noTokenGet = await fetchJson(baseUrl, '/api/files?scope=global');
  assert.equal(noTokenGet.status, 401);
  assert.ok(!JSON.stringify(noTokenGet.data).includes(token));

  const wrongTokenGet = await fetchJson(baseUrl, '/api/files?scope=global', {
    headers: { 'X-Sidecar-Token': 'wrong-token' },
  });
  assert.equal(wrongTokenGet.status, 401);
  assert.ok(!JSON.stringify(wrongTokenGet.data).includes(token));

  const noTokenPost = await fetchJson(baseUrl, '/api/files/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', filename: 'unauth.txt', content: 'nope' }),
  });
  assert.equal(noTokenPost.status, 401);

  const wrongTokenPost = await fetchJson(baseUrl, '/api/files/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': 'wrong-token',
    },
    body: JSON.stringify({ scope: 'global', filename: 'unauth.txt', content: 'nope' }),
  });
  assert.equal(wrongTokenPost.status, 401);

  // 2. Cross-origin Origin header -> 403 (even with valid token)
  const crossOriginSave = await fetchJson(baseUrl, '/api/files/save', {
    method: 'POST',
    headers: {
      Origin: 'https://example.invalid',
      'Content-Type': 'application/json',
      'X-Sidecar-Token': token,
    },
    body: JSON.stringify({ scope: 'global', filename: 'csrf.txt', content: 'bad' }),
  });
  assert.equal(crossOriginSave.status, 403);

  const nullOriginGet = await fetchJson(baseUrl, '/api/files?scope=global', {
    headers: {
      Origin: 'null',
      'X-Sidecar-Token': token,
    },
  });
  assert.equal(nullOriginGet.status, 403);

  const wrongSchemeOrigin = await fetchJson(baseUrl, '/api/files?scope=global', {
    headers: {
      Origin: `https://127.0.0.1:${handle.port}`,
      'X-Sidecar-Token': token,
    },
  });
  assert.equal(wrongSchemeOrigin.status, 403);

  // 3. Mismatched Host header (DNS rebinding) -> 403 (even with valid token)
  const badHost = await rawHttpRequest({
    port: handle.port,
    method: 'GET',
    path: '/api/files?scope=global',
    headers: {
      Host: `evil.example:${handle.port}`,
      'X-Sidecar-Token': token,
    },
  });
  assert.equal(badHost.status, 403);

  const wrongPortHost = await rawHttpRequest({
    port: handle.port,
    method: 'GET',
    path: '/api/files?scope=global',
    headers: {
      Host: '127.0.0.1:9999',
      'X-Sidecar-Token': token,
    },
  });
  assert.equal(wrongPortHost.status, 403);

  // 4. Non-JSON Content-Type on POST with non-empty body -> 415
  const textPlainPost = await fetchJson(baseUrl, '/api/files/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      'X-Sidecar-Token': token,
    },
    body: JSON.stringify({ scope: 'global', filename: 'canary.txt', content: 'ok' }),
  });
  assert.equal(textPlainPost.status, 415);

  const missingContentTypePost = await rawHttpRequest({
    port: handle.port,
    method: 'POST',
    path: '/api/files/save',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      'X-Sidecar-Token': token,
      'Content-Length': Buffer.byteLength(
        JSON.stringify({ scope: 'global', filename: 'canary.txt', content: 'ok' }),
      ),
    },
    body: JSON.stringify({ scope: 'global', filename: 'canary.txt', content: 'ok' }),
  });
  assert.equal(missingContentTypePost.status, 415);

  // Empty chunked POST without Content-Type does not return 415 (reaches route validation -> 400)
  const emptyChunkedPost = await rawHttpRequest({
    port: handle.port,
    method: 'POST',
    path: '/api/todos/clear-done',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      'X-Sidecar-Token': token,
      'Transfer-Encoding': 'chunked',
    },
    body: '',
  });
  assert.equal(emptyChunkedPost.status, 400);

  // Non-empty chunked POST without Content-Type: application/json still returns 415
  const nonEmptyChunkedPost = await rawHttpRequest({
    port: handle.port,
    method: 'POST',
    path: '/api/files/save',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      'X-Sidecar-Token': token,
      'Transfer-Encoding': 'chunked',
      'Content-Type': 'text/plain',
    },
    body: JSON.stringify({ scope: 'global', filename: 'chunked.txt', content: 'nope' }),
  });
  assert.equal(nonEmptyChunkedPost.status, 415);

  // 5. Cross-origin text/plain POST to /api/files/open -> rejected before handler
  const crossOriginOpen = await fetchJson(baseUrl, '/api/files/open', {
    method: 'POST',
    headers: {
      Origin: 'https://example.invalid',
      'Content-Type': 'text/plain',
    },
    body: JSON.stringify({
      scope: 'global',
      filename: 'canary.txt',
      editor: 'custom',
      customCommand: '/usr/bin/touch /tmp/marker',
    }),
  });
  assert.ok([401, 403, 415].includes(crossOriginOpen.status));
  assert.equal(openedCalls.length, 0);

  // 6. Valid X-Sidecar-Token, matching Origin, valid Host, and application/json -> 200
  const validSave = await fetchJson(baseUrl, '/api/files/save', {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'Content-Type': 'application/json; charset=utf-8',
      'X-Sidecar-Token': token,
    },
    body: JSON.stringify({ scope: 'global', filename: 'allowed.txt', content: 'ok' }),
  });
  assert.equal(validSave.status, 200);
  assert.equal(validSave.data.savedFile.name, 'allowed.txt');

  // Valid localhost Host + Origin also succeeds
  const localhostGet = await rawHttpRequest({
    port: handle.port,
    method: 'GET',
    path: '/api/files?scope=global',
    headers: {
      Host: `localhost:${handle.port}`,
      Origin: `http://localhost:${handle.port}`,
      'X-Sidecar-Token': token,
    },
  });
  assert.equal(localhostGet.status, 200);
  assert.equal(localhostGet.data.files.length, 1);
});

test('standalone mode enforces uiToken on non-GET routes and bakes token into /preload.js', async (t) => {
  const root = makeTempDir('agy-todo-token-');
  const workspaceDir = join(root, 'token-proj');
  const dataDir = join(root, 'data');
  mkdirSync(workspaceDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceUri = pathToFileURL(workspaceDir).href;
  const handle = await startServer({ port: 0, dataDir, uiToken: 'secret-tok' });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  // Static GET routes remain accessible without token
  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);

  const preloadRes = await fetch(`${baseUrl}/preload.js`);
  assert.equal(preloadRes.status, 200);
  assert.equal(preloadRes.headers.get('cache-control'), 'no-store');
  assert.equal(preloadRes.headers.get('cross-origin-resource-policy'), 'same-origin');
  const preloadCode = await preloadRes.text();

  // Verify baked uiToken is attached by sidecar.fetch even when ?token= is absent
  const mockWindow = {
    location: { search: '' },
    addEventListener() {},
    fetch: async (url, opts) => ({ url, opts }),
  };
  vm.runInNewContext(preloadCode, {
    window: mockWindow,
    document: { documentElement: { style: { setProperty() {} } } },
    URLSearchParams,
    Headers,
    console,
  });
  const bakedCall = await mockWindow.sidecar.fetch('/api/todos/add', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(bakedCall.opts.headers.get('X-Sidecar-Token'), 'secret-tok');

  // Missing token -> 401
  const noTok = await postJson(baseUrl, '/api/todos/add', { workspaceUri, text: 'Blocked' });
  assert.equal(noTok.status, 401);
  assert.deepEqual(noTok.data, { error: 'Unauthorized' });

  // Wrong token -> 401
  const badTok = await fetchJson(baseUrl, '/api/todos/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'wrong-tok' },
    body: JSON.stringify({ workspaceUri, text: 'Blocked' }),
  });
  assert.equal(badTok.status, 401);
  assert.deepEqual(badTok.data, { error: 'Unauthorized' });

  // Valid header token -> 200
  const okHeader = await fetchJson(baseUrl, '/api/todos/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'secret-tok' },
    body: JSON.stringify({ workspaceUri, text: 'Allowed header' }),
  });
  assert.equal(okHeader.status, 200);
  assert.equal(okHeader.data.todos.length, 1);

  // Valid ?token= query param -> 200
  const okQuery = await postJson(baseUrl, '/api/todos/add?token=secret-tok', {
    workspaceUri,
    text: 'Allowed query',
  });
  assert.equal(okQuery.status, 200);
  assert.equal(okQuery.data.todos.length, 2);

  // Non-GET on static route returns 401 without token and 405 with valid token
  const staticUnauth = await fetch(`${baseUrl}/styles.css`, { method: 'POST' });
  assert.equal(staticUnauth.status, 401);
  const staticMethod = await fetch(`${baseUrl}/styles.css`, {
    method: 'POST',
    headers: { 'X-Sidecar-Token': 'secret-tok' },
  });
  assert.equal(staticMethod.status, 405);

  // Omitted or empty uiToken in standalone mode auto-generates a non-empty token and fails closed on unauthenticated POSTs
  const autoHandle = await startServer({ port: 0, dataDir, uiToken: '' });
  t.after(() => autoHandle.close());
  assert.equal(typeof autoHandle.uiToken, 'string');
  assert.ok(autoHandle.uiToken.length > 0);
  const autoBaseUrl = `http://127.0.0.1:${autoHandle.port}`;
  const autoUnauth = await postJson(autoBaseUrl, '/api/todos/add', {
    workspaceUri,
    text: 'Blocked without generated token',
  });
  assert.equal(autoUnauth.status, 401);
  const autoAuthed = await postJson(
    autoBaseUrl,
    '/api/todos/add',
    { workspaceUri, text: 'Allowed with generated token' },
    autoHandle.uiToken,
  );
  assert.equal(autoAuthed.status, 200);
});

test('standalone mode compresses large responses with gzip and sets Vary: Accept-Encoding', async (t) => {
  const root = makeTempDir('agy-todo-gzip-');
  const dataDir = join(root, 'data');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const handle = await startServer({ port: 0, dataDir });
  t.after(() => handle.close());

  const { statusCode, headers, rawBody } = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: handle.port,
        path: '/app.js',
        method: 'GET',
        headers: { 'Accept-Encoding': 'gzip' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });

  assert.equal(statusCode, 200);
  assert.equal(headers['content-encoding'], 'gzip');
  assert.match(String(headers.vary || ''), /accept-encoding/i);
  const decompressed = gunzipSync(rawBody).toString('utf8');
  assert.ok(decompressed.includes('/api/scratchpad'));

  // Verify every static route returns gzip + Vary: Accept-Encoding and identical uncompressed bytes
  const staticPaths = [
    '/',
    '/styles.css',
    '/app.js',
    '/helpers.js',
    '/notes-editor.js',
    '/board.js',
    '/vendor/sidecar-ui.js',
    '/vendor/cm6-bundle.js',
  ];
  const rawGet = (path, reqHeaders = {}) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: handle.port, path, method: 'GET', headers: reqHeaders },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              statusCode: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });

  for (const staticPath of staticPaths) {
    const [plain, compressed] = await Promise.all([
      rawGet(staticPath, { 'Accept-Encoding': 'identity' }),
      rawGet(staticPath, { 'Accept-Encoding': 'gzip' }),
    ]);
    assert.equal(plain.statusCode, 200, `Expected 200 for plain ${staticPath}`);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(compressed.statusCode, 200, `Expected 200 for gzip ${staticPath}`);
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.match(String(compressed.headers.vary || ''), /accept-encoding/i);
    assert.deepEqual(
      gunzipSync(compressed.body),
      plain.body,
      `Expected gzipped body to match plain bytes for ${staticPath}`,
    );
  }
});

for (const mode of ['standalone', 'sidecar_sdk']) {
  test(`${mode} mode supports board/card HTTP routes, partial patches, move indexing, and error mapping`, async (t) => {
    const root = makeTempDir(`agy-todo-board-${mode}-`);
    const workspaceDir = join(root, 'board-proj');
    const dataDir = join(root, 'data');
    mkdirSync(workspaceDir, { recursive: true });
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const workspaceUri = pathToFileURL(workspaceDir).href;
    const handle =
      mode === 'sidecar_sdk'
        ? await startServer({
            dataDir,
            sidecarSdk: createMockSidecarSdk(),
            forceSidecarSdk: true,
          })
        : await startServer({ port: 0, dataDir });
    t.after(() => handle.close());
    assert.equal(handle.mode, mode);
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const token = mode === 'standalone' ? handle.uiToken : undefined;

    // Add card with description and laneId (keeps mode: 'list' until explicitly switched)
    const addA = await postJson(
      baseUrl,
      '/api/todos/add',
      {
        workspaceUri,
        text: 'Card A',
        description: 'First details',
        laneId: 'lane_review',
      },
      token,
    );
    assert.equal(addA.status, 200);
    assert.equal(addA.data.board.mode, 'list');
    assert.equal(addA.data.todos[0].description, 'First details');
    assert.equal(addA.data.todos[0].laneId, 'lane_review');
    const idA = addA.data.todos[0].id;

    // Add card via lane title alias
    const addB = await postJson(
      baseUrl,
      '/api/todos/add',
      {
        workspaceUri,
        text: 'Card B',
        lane: 'In Progress',
      },
      token,
    );
    assert.equal(addB.status, 200);
    const cardB = addB.data.todos.find((item) => item.text === 'Card B');
    assert.equal(cardB.laneId, 'lane_in_progress');
    const idB = cardB.id;

    // Partial update: updating text omits undefined description/laneId without wiping them
    const patchText = await postJson(
      baseUrl,
      '/api/todos/update',
      {
        workspaceUri,
        id: idA,
        text: 'Card A renamed',
      },
      token,
    );
    assert.equal(patchText.status, 200);
    const cardAAfterText = patchText.data.todos.find((item) => item.id === idA);
    assert.equal(cardAAfterText.text, 'Card A renamed');
    assert.equal(cardAAfterText.description, 'First details');
    assert.equal(cardAAfterText.laneId, 'lane_review');

    // Partial update: updating description & laneId preserves text
    const patchDescLane = await postJson(
      baseUrl,
      '/api/todos/update',
      {
        workspaceUri,
        id: idA,
        description: 'Updated **Markdown**',
        laneId: 'lane_in_progress',
      },
      token,
    );
    assert.equal(patchDescLane.status, 200);
    const cardAAfterPatch = patchDescLane.data.todos.find((item) => item.id === idA);
    assert.equal(cardAAfterPatch.text, 'Card A renamed');
    assert.equal(cardAAfterPatch.description, 'Updated **Markdown**');
    assert.equal(cardAAfterPatch.laneId, 'lane_in_progress');

    // Move card intra-lane to index 0 (Card B before Card A)
    const movedIntra = await postJson(
      baseUrl,
      '/api/todos/move',
      {
        workspaceUri,
        id: idA,
        laneId: 'lane_in_progress',
        index: 0,
      },
      token,
    );
    assert.equal(movedIntra.status, 200);
    const mA = movedIntra.data.todos.find((item) => item.id === idA);
    const mB = movedIntra.data.todos.find((item) => item.id === idB);
    assert.equal(mA.order, 0);
    assert.equal(mB.order, 1);

    // Move card to Done lane syncs done: true
    const movedDone = await postJson(
      baseUrl,
      '/api/todos/move',
      {
        workspaceUri,
        id: idB,
        laneId: 'lane_done',
      },
      token,
    );
    assert.equal(movedDone.status, 200);
    const dB = movedDone.data.todos.find((item) => item.id === idB);
    assert.equal(dB.laneId, 'lane_done');
    assert.equal(dB.done, true);
    assert.ok(dB.doneAt);

    // Move card with invalid non-integer index -> 400
    const badIndex = await postJson(
      baseUrl,
      '/api/todos/move',
      {
        workspaceUri,
        id: idA,
        laneId: 'lane_todo',
        index: 1.5,
      },
      token,
    );
    assert.equal(badIndex.status, 400);
    assert.ok(badIndex.data?.error);

    // Explicit null laneId (with or without lane fallback) -> 400 on add, update, move
    for (const [route, body] of [
      ['/api/todos/add', { workspaceUri, text: 'Null Lane', laneId: null }],
      ['/api/todos/add', { workspaceUri, text: 'Null Lane', laneId: null, lane: 'To Do' }],
      ['/api/todos/update', { workspaceUri, id: idA, text: 'B', laneId: null }],
      ['/api/todos/update', { workspaceUri, id: idA, laneId: null, lane: 'To Do' }],
      ['/api/todos/move', { workspaceUri, id: idA, laneId: null }],
      ['/api/todos/move', { workspaceUri, id: idA, laneId: null, lane: 'To Do' }],
    ]) {
      const badNull = await postJson(baseUrl, route, body, token);
      assert.equal(badNull.status, 400, `Expected 400 for ${route} ${JSON.stringify(body)}`);
      assert.ok(badNull.data?.error);
    }

    // Forbidden lane id '__proto__' -> 400 on board configure
    const badProto = await postJson(
      baseUrl,
      '/api/board/configure',
      {
        workspaceUri,
        lanes: JSON.parse('[{"id":"__proto__","title":"Proto","role":"default"}]'),
      },
      token,
    );
    assert.equal(badProto.status, 400);
    assert.ok(badProto.data?.error);

    // Configure board: switch to kanban, add, rename, reorder, delete non-empty lane (migratedCount)
    const cfgKanban = await postJson(
      baseUrl,
      '/api/board/configure',
      {
        workspaceUri,
        mode: 'kanban',
        addLane: 'QA',
      },
      token,
    );
    assert.equal(cfgKanban.status, 200);
    assert.equal(cfgKanban.data.board.mode, 'kanban');
    assert.equal(cfgKanban.data.migratedCount, undefined);
    assert.ok(cfgKanban.data.board.lanes.some((lane) => lane.title === 'QA'));

    const delNonEmpty = await postJson(
      baseUrl,
      '/api/board/configure',
      {
        workspaceUri,
        deleteLane: 'lane_in_progress',
      },
      token,
    );
    assert.equal(delNonEmpty.status, 200);
    assert.equal(delNonEmpty.data.migratedCount, 1);
    assert.equal(
      delNonEmpty.data.todos.find((item) => item.id === idA).laneId,
      delNonEmpty.data.board.lanes[0].id,
    );

    // Deleting down to the final remaining lane -> 400
    for (const lane of delNonEmpty.data.board.lanes.slice(0, -1)) {
      const delRes = await postJson(
        baseUrl,
        '/api/board/configure',
        {
          workspaceUri,
          deleteLane: lane.id,
        },
        token,
      );
      assert.equal(delRes.status, 200);
    }
    const afterLast = await getJson(
      baseUrl,
      `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
      token,
    );
    assert.equal(afterLast.data.board.lanes.length, 1);
    const failLast = await postJson(
      baseUrl,
      '/api/board/configure',
      {
        workspaceUri,
        deleteLane: afterLast.data.board.lanes[0].id,
      },
      token,
    );
    assert.equal(failLast.status, 400);
    assert.ok(failLast.data?.error);

    // 1-lane board setDoneLane -> 400
    const failSoloDone = await postJson(
      baseUrl,
      '/api/board/configure',
      {
        workspaceUri,
        setDoneLane: afterLast.data.board.lanes[0].id,
      },
      token,
    );
    assert.equal(failSoloDone.status, 400);
    assert.ok(failSoloDone.data?.error);

    // Method mismatch (405), malformed JSON (400), non-object JSON (400) in standalone mode
    if (mode === 'standalone') {
      const methodMismatch = await fetchJson(baseUrl, '/api/todos/move', {
        method: 'GET',
        headers: { 'X-Sidecar-Token': token },
      });
      assert.equal(methodMismatch.status, 405);

      const badJson = await fetchJson(baseUrl, '/api/board/configure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
        body: '{not-json',
      });
      assert.equal(badJson.status, 400);

      const arrayJson = await fetchJson(baseUrl, '/api/board/configure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
        body: '[]',
      });
      assert.equal(arrayJson.status, 400);
    }
  });
}

test('GET /api/files runs listFiles() and getSettings() concurrently and returns the same JSON shape', async () => {
  let listStarted = false;
  let settingsStarted = false;
  let releaseBoth;
  const bothStarted = new Promise((resolve) => {
    releaseBoth = resolve;
  });
  const checkBarrier = () => {
    if (listStarted && settingsStarted) {
      releaseBoth();
    }
  };

  const mockFileStore = {
    async listFiles(scope, _workspaceUri) {
      listStarted = true;
      checkBarrier();
      await Promise.race([
        bothStarted,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('GET /api/files waited for listFiles before getSettings')),
            500,
          ),
        ),
      ]);
      return {
        scope,
        projectKey: 'abc123',
        directory: '/tmp/files',
        files: [
          {
            name: 'a.md',
            size: 1,
            updatedAt: '2026-01-01T00:00:00.000Z',
            path: '/tmp/a.md',
            scope,
          },
        ],
      };
    },
    async getSettings() {
      settingsStarted = true;
      checkBarrier();
      await Promise.race([
        bothStarted,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('GET /api/files did not start getSettings concurrently')),
            500,
          ),
        ),
      ]);
      return { defaultEditor: 'code', customEditorCommand: '' };
    },
  };

  const routes = createApiRoutes({}, null, mockFileStore);
  const getFilesRoute = routes.find((r) => r.method === 'GET' && r.path === '/api/files');
  assert.ok(getFilesRoute);

  const response = await getFilesRoute.handler({
    scope: 'project',
    workspaceUri: 'file:///repo',
  });
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.body);
  assert.deepEqual(payload, {
    scope: 'project',
    projectKey: 'abc123',
    directory: '/tmp/files',
    files: [
      {
        name: 'a.md',
        size: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
        path: '/tmp/a.md',
        scope: 'project',
      },
    ],
    settings: { defaultEditor: 'code', customEditorCommand: '' },
  });
});

test('POST /api/files/save forwards includeListing and preserves default files array when omitted', async (t) => {
  const root = makeTempDir('agy-todo-save-include-');
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'repo');
  mkdirSync(wsDir, { recursive: true });
  const workspaceUri = pathToFileURL(wsDir).href;
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const handle = await startServer({ port: 0, dataDir });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  // Omitted includeListing defaults to true -> returns full files array
  const resDefault = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'project',
      workspaceUri,
      filename: 'first.txt',
      content: 'hello',
      encoding: 'utf8',
    },
    handle.uiToken,
  );
  assert.equal(resDefault.status, 200);
  assert.equal(Array.isArray(resDefault.data.files), true);
  assert.equal(resDefault.data.files.length, 1);

  // includeListing: false omits files from response
  const resSkipped = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'project',
      workspaceUri,
      filename: 'second.txt',
      content: 'world',
      encoding: 'utf8',
      includeListing: false,
    },
    handle.uiToken,
  );
  assert.equal(resSkipped.status, 200);
  assert.equal(Object.hasOwn(resSkipped.data, 'files'), false);
  assert.equal(resSkipped.data.savedFile.name, 'second.txt');

  // Non-boolean includeListing returns 400
  const resInvalid = await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'project',
      workspaceUri,
      filename: 'third.txt',
      content: 'bad',
      encoding: 'utf8',
      includeListing: 'no',
    },
    handle.uiToken,
  );
  assert.equal(resInvalid.status, 400);
});

test('GET /api/scratchpad and GET /api/files support standalone ETag/304, SidecarApp ?version= unchanged, and includeSettings gating', async (t) => {
  const root = makeTempDir('agy-todo-cond-http-');
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'ws');
  mkdirSync(wsDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workspaceUri = pathToFileURL(wsDir).href;

  // 1. Standalone mode: ETag + If-None-Match -> 304 Not Modified with empty body
  const standalone = await startServer({ port: 0, dataDir });
  t.after(() => standalone.close());
  const baseUrl = `http://127.0.0.1:${standalone.port}`;
  const authHeaders = { 'X-Sidecar-Token': standalone.uiToken };

  await postJson(
    baseUrl,
    '/api/notes',
    { workspaceUri, notes: 'Initial note' },
    standalone.uiToken,
  );
  await postJson(
    baseUrl,
    '/api/files/save',
    {
      scope: 'project',
      workspaceUri,
      filename: 'a.md',
      content: '# A',
      includeListing: false,
    },
    standalone.uiToken,
  );

  const s1 = await fetchJson(
    baseUrl,
    `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
    { headers: authHeaders },
  );
  assert.equal(s1.status, 200);
  const sEtag = s1.headers.get('etag');
  assert.ok(sEtag, 'Expected ETag header on /api/scratchpad');
  assert.ok(s1.data.version, 'Expected version token on /api/scratchpad');

  const s304 = await fetch(
    `${baseUrl}/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
    { headers: { ...authHeaders, 'If-None-Match': sEtag } },
  );
  assert.equal(s304.status, 304);
  assert.equal(await s304.text(), '');

  // Modifying scratchpad invalidates ETag -> returns 200 with updated notes
  await postJson(
    baseUrl,
    '/api/notes',
    { workspaceUri, notes: 'Modified note' },
    standalone.uiToken,
  );
  const s2 = await fetchJson(
    baseUrl,
    `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
    { headers: { ...authHeaders, 'If-None-Match': sEtag } },
  );
  assert.equal(s2.status, 200);
  assert.equal(s2.data.notes, 'Modified note');
  assert.notEqual(s2.headers.get('etag'), sEtag);

  // /api/files with includeSettings=1 includes settings; includeSettings=0 omits settings
  const fWithSettings = await fetchJson(
    baseUrl,
    `/api/files?scope=project&workspaceUri=${encodeURIComponent(workspaceUri)}&includeSettings=1`,
    { headers: authHeaders },
  );
  assert.equal(fWithSettings.status, 200);
  assert.ok(fWithSettings.data.settings);
  const fEtag = fWithSettings.headers.get('etag');
  assert.ok(fEtag);

  const fWithoutSettings = await fetchJson(
    baseUrl,
    `/api/files?scope=project&workspaceUri=${encodeURIComponent(workspaceUri)}&includeSettings=0`,
    { headers: authHeaders },
  );
  assert.equal(fWithoutSettings.status, 200);
  assert.equal(Object.hasOwn(fWithoutSettings.data, 'settings'), false);

  // Conditional /api/files with matching If-None-Match -> 304 with empty body
  const f304 = await fetch(
    `${baseUrl}/api/files?scope=project&workspaceUri=${encodeURIComponent(workspaceUri)}&includeSettings=0`,
    { headers: { ...authHeaders, 'If-None-Match': fEtag } },
  );
  assert.equal(f304.status, 304);
  assert.equal(await f304.text(), '');

  // 2. SidecarApp mode: query-parameter ?version= returns compact { unchanged: true, version }
  const mockSdk = createMockSidecarSdk();
  const sdkServer = await startServer({
    dataDir,
    sidecarSdk: mockSdk,
    forceSidecarSdk: true,
  });
  t.after(() => sdkServer.close());
  const sdkUrl = `http://127.0.0.1:${sdkServer.port}`;

  const sdkScratch1 = await fetchJson(
    sdkUrl,
    `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}`,
  );
  assert.equal(sdkScratch1.status, 200);
  assert.ok(sdkScratch1.data.version);

  const sdkScratchUnchanged = await fetchJson(
    sdkUrl,
    `/api/scratchpad?workspaceUri=${encodeURIComponent(workspaceUri)}&version=${encodeURIComponent(sdkScratch1.data.version)}`,
  );
  assert.equal(sdkScratchUnchanged.status, 200);
  assert.deepEqual(sdkScratchUnchanged.data, {
    unchanged: true,
    version: sdkScratch1.data.version,
  });

  const sdkFiles1 = await fetchJson(
    sdkUrl,
    `/api/files?scope=project&workspaceUri=${encodeURIComponent(workspaceUri)}&includeSettings=1`,
  );
  assert.equal(sdkFiles1.status, 200);
  assert.ok(sdkFiles1.data.version);

  const sdkFilesUnchanged = await fetchJson(
    sdkUrl,
    `/api/files?scope=project&workspaceUri=${encodeURIComponent(workspaceUri)}&includeSettings=0&version=${encodeURIComponent(sdkFiles1.data.version)}`,
  );
  assert.equal(sdkFilesUnchanged.status, 200);
  assert.deepEqual(sdkFilesUnchanged.data, {
    unchanged: true,
    version: sdkFiles1.data.version,
  });
});

test('GET /api/files skips fileStore.getSettings() on conditional requests and includeSettings=0', async () => {
  let settingsCalls = 0;
  let listCalls = 0;
  const mockFileStore = {
    async listFilesConditional(scope, _workspaceUri, knownVersion) {
      const currentVersion = 'f:project:abc:v1';
      const matched =
        typeof knownVersion === 'function'
          ? knownVersion(currentVersion)
          : knownVersion === currentVersion;
      if (matched) {
        return { unchanged: true, version: currentVersion };
      }
      listCalls += 1;
      return {
        unchanged: false,
        version: currentVersion,
        data: { scope, projectKey: 'abc', directory: '/tmp', files: [] },
      };
    },
    async getSettings() {
      settingsCalls += 1;
      return { defaultEditor: 'system', customEditorCommand: '' };
    },
  };

  const routes = createApiRoutes({}, null, mockFileStore);
  const getFiles = routes.find((r) => r.method === 'GET' && r.path === '/api/files');

  // Unchanged conditional call skips both listFiles and getSettings
  const unchangedRes = await getFiles.handler({
    scope: 'project',
    workspaceUri: 'file:///repo',
    version: 'f:project:abc:v1',
  });
  assert.equal(unchangedRes.status, 200);
  assert.deepEqual(JSON.parse(unchangedRes.body), { unchanged: true, version: 'f:project:abc:v1' });
  assert.equal(listCalls, 0);
  assert.equal(settingsCalls, 0);

  // Changed conditional call (without includeSettings=1) skips getSettings
  const changedRes = await getFiles.handler({
    scope: 'project',
    workspaceUri: 'file:///repo',
    version: 'f:project:abc:stale',
  });
  assert.equal(changedRes.status, 200);
  assert.equal(listCalls, 1);
  assert.equal(settingsCalls, 0);
  assert.equal(Object.hasOwn(JSON.parse(changedRes.body), 'settings'), false);

  // Explicit includeSettings=1 fetches settings
  const optInRes = await getFiles.handler({
    scope: 'project',
    workspaceUri: 'file:///repo',
    includeSettings: '1',
  });
  assert.equal(optInRes.status, 200);
  assert.equal(settingsCalls, 1);
  assert.equal(JSON.parse(optInRes.body).settings.defaultEditor, 'system');
});
