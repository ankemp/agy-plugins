import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import vm from 'node:vm';

import { createMockPreloadScript, isTokenValid } from '../src/index.mjs';

function evalPreloadInMockWindow(script, { href = 'http://127.0.0.1:4173/', search = '' } = {}) {
  const parsed = new URL(href);
  const fetchCalls = [];
  const windowObj = {
    location: {
      href: parsed.href,
      origin: parsed.origin,
      search: search || parsed.search,
    },
    addEventListener() {},
    fetch(url, options = {}) {
      fetchCalls.push({ url, options, headers: new Headers(options.headers || {}) });
      return Promise.resolve({ ok: true });
    },
    open() {},
  };
  const documentObj = {
    documentElement: {
      style: {
        setProperty() {},
      },
    },
  };
  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    Headers,
    URL,
    URLSearchParams,
    Request,
  });
  vm.runInContext(script, context);
  return { windowObj, fetchCalls };
}

describe('sidecar-server security helpers', () => {
  test('isTokenValid rejects ?token= on POST by default and requires X-Sidecar-Token header', () => {
    const token = 'secret-ui-token';
    const urlWithQuery = new URL(`http://127.0.0.1:4173/api/context?token=${token}`);

    assert.equal(isTokenValid({ method: 'POST', headers: {} }, urlWithQuery, token), false);
    assert.equal(
      isTokenValid({ method: 'POST', headers: { 'x-sidecar-token': token } }, urlWithQuery, token),
      true,
    );
    assert.equal(
      isTokenValid({ method: 'POST', headers: {} }, urlWithQuery, token, { allowQuery: true }),
      true,
    );
  });

  test('isTokenValid allows ?token= on GET by default unless allowQuery is false', () => {
    const token = 'secret-ui-token';
    const urlWithQuery = new URL(`http://127.0.0.1:4173/api/events?token=${token}`);

    assert.equal(isTokenValid({ method: 'GET', headers: {} }, urlWithQuery, token), true);
    assert.equal(
      isTokenValid({ method: 'GET', headers: {} }, urlWithQuery, token, { allowQuery: false }),
      false,
    );
  });

  test('createMockPreloadScript attaches X-Sidecar-Token only for same-origin URLs', async () => {
    const token = 'preload-secret-token';
    const script = createMockPreloadScript({ token, includeUi: true, includeAuth: true });
    const { windowObj, fetchCalls } = evalPreloadInMockWindow(script, {
      href: 'http://127.0.0.1:4173/review/',
    });

    await windowObj.sidecar.fetch('/api/context', { method: 'POST', body: '{}' });
    await windowObj.sidecar.fetch('http://127.0.0.1:4173/api/context', {
      method: 'POST',
      body: '{}',
    });
    await windowObj.sidecar.fetch(new URL('http://127.0.0.1:4173/api/other'), { method: 'POST' });
    await windowObj.sidecar.fetch('https://attacker.invalid/steal', { method: 'POST', body: '{}' });
    await windowObj.sidecar.fetch('http://127.0.0.1:9999/other-port', {
      method: 'POST',
      body: '{}',
    });
    await windowObj.sidecar.fetch(new Request('https://attacker.invalid/req'), { method: 'POST' });

    assert.equal(fetchCalls[0].headers.get('X-Sidecar-Token'), token);
    assert.equal(fetchCalls[1].headers.get('X-Sidecar-Token'), token);
    assert.equal(fetchCalls[2].headers.get('X-Sidecar-Token'), token);
    assert.equal(fetchCalls[3].headers.get('X-Sidecar-Token'), null);
    assert.equal(fetchCalls[4].headers.get('X-Sidecar-Token'), null);
    assert.equal(fetchCalls[5].headers.get('X-Sidecar-Token'), null);
  });
});
