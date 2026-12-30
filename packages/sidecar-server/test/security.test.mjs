import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import vm from 'node:vm';

import {
  createMockPreloadScript,
  getSingleHeader,
  hasJsonContentType,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  isAllowedLoopbackRequest,
  isTokenValid,
  resolveServerPort,
} from '../src/index.mjs';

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
  test('isTokenValid rejects ?token= when allowQuery is false and requires X-Sidecar-Token header', () => {
    const token = 'secret-ui-token';
    const urlWithQuery = new URL(`http://127.0.0.1:4173/api/context?token=${token}`);

    assert.equal(
      isTokenValid({ method: 'POST', headers: {} }, urlWithQuery, token, { allowQuery: false }),
      false,
    );
    assert.equal(
      isTokenValid({ method: 'POST', headers: { 'x-sidecar-token': token } }, urlWithQuery, token, {
        allowQuery: false,
      }),
      true,
    );
    assert.equal(
      isTokenValid({ method: 'POST', headers: {} }, urlWithQuery, token, { allowQuery: true }),
      true,
    );
  });

  test('isTokenValid allows ?token= by default unless allowQuery is false', () => {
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

  test('createMockPreloadScript supports minimal VM location mocks while still blocking cross-origin and opaque origins', async () => {
    const script = createMockPreloadScript({ token: 'tok-fallback' });
    const fetchCalls = [];
    const minimalWindow = {
      location: { search: '?token=url-tok-1' },
      addEventListener() {},
      fetch(url, options = {}) {
        fetchCalls.push({ url, headers: new Headers(options.headers || {}) });
        return Promise.resolve({ ok: true });
      },
    };
    const minimalDoc = { documentElement: { style: { setProperty() {} } } };
    vm.runInNewContext(script, {
      window: minimalWindow,
      document: minimalDoc,
      URLSearchParams,
      Headers,
    });

    await minimalWindow.sidecar.fetch('/api/todos/add', { method: 'POST', body: '{}' });
    await minimalWindow.sidecar.fetch('https://attacker.invalid/steal', { method: 'POST' });
    await minimalWindow.sidecar.fetch('//attacker.invalid/steal', { method: 'POST' });
    assert.equal(fetchCalls[0].headers.get('X-Sidecar-Token'), 'url-tok-1');
    assert.equal(fetchCalls[1].headers.get('X-Sidecar-Token'), null);
    assert.equal(fetchCalls[2].headers.get('X-Sidecar-Token'), null);

    // Opaque origin ('null') must never receive X-Sidecar-Token
    const opaqueCalls = [];
    const opaqueWindow = {
      location: { href: 'http://127.0.0.1:4173/', origin: 'null', search: '?token=url-tok-1' },
      addEventListener() {},
      fetch(url, options = {}) {
        opaqueCalls.push({ url, headers: new Headers(options.headers || {}) });
        return Promise.resolve({ ok: true });
      },
    };
    vm.runInNewContext(script, {
      window: opaqueWindow,
      document: minimalDoc,
      URL,
      URLSearchParams,
      Headers,
    });
    await opaqueWindow.sidecar.fetch('/api/todos/add', { method: 'POST', body: '{}' });
    assert.equal(opaqueCalls[0].headers.get('X-Sidecar-Token'), null);
  });

  test('isTokenValid fails closed when expectedToken is empty, null, undefined, or non-string', () => {
    const url = new URL('http://127.0.0.1:4173/api/context?token=abc');
    for (const invalid of ['', undefined, null, 123, {}]) {
      assert.equal(isTokenValid({ method: 'GET', headers: {} }, url, invalid), false);
      assert.equal(
        isTokenValid({ method: 'POST', headers: { 'x-sidecar-token': 'abc' } }, url, invalid),
        false,
      );
    }
  });

  test('getSingleHeader normalizes string and array headers', () => {
    assert.equal(
      getSingleHeader({ headers: { host: ' 127.0.0.1:4173 ' } }, 'host'),
      '127.0.0.1:4173',
    );
    assert.equal(
      getSingleHeader({ headers: { origin: ['http://127.0.0.1:4173', 'http://other'] } }, 'origin'),
      'http://127.0.0.1:4173',
    );
    assert.equal(getSingleHeader({ headers: {} }, 'origin'), '');
  });

  test('resolveServerPort prefers server.address(), then socket.localPort, then fallbackPort', () => {
    assert.equal(
      resolveServerPort({ address: () => ({ port: 4173 }) }, { socket: { localPort: 5000 } }, 6000),
      4173,
    );
    assert.equal(
      resolveServerPort({ address: () => null }, { socket: { localPort: 5000 } }, 6000),
      5000,
    );
    assert.equal(resolveServerPort({ address: () => null }, { socket: {} }, 6000), 6000);
    assert.equal(resolveServerPort(null, null, 0), 0);
  });

  test('isAllowedLoopbackHost and isAllowedLoopbackOrigin validate loopback host/origin and port', () => {
    assert.equal(isAllowedLoopbackHost('127.0.0.1:4173', 4173), true);
    assert.equal(isAllowedLoopbackHost('LOCALHOST:4173', 4173), true);
    assert.equal(isAllowedLoopbackHost('[::1]:4173', 4173), true);
    assert.equal(isAllowedLoopbackHost('127.0.0.1', 80), true);
    assert.equal(isAllowedLoopbackHost('127.0.0.1:9999', 4173), false);
    assert.equal(isAllowedLoopbackHost('evil.invalid:4173', 4173), false);
    assert.equal(isAllowedLoopbackHost('127.0.0.1:4173', 0), false);

    assert.equal(isAllowedLoopbackOrigin('http://127.0.0.1:4173', 4173), true);
    assert.equal(isAllowedLoopbackOrigin('http://localhost:4173', 4173), true);
    assert.equal(isAllowedLoopbackOrigin('http://[::1]:4173', 4173), true);
    assert.equal(isAllowedLoopbackOrigin('https://127.0.0.1:4173', 4173), false);
    assert.equal(isAllowedLoopbackOrigin('null', 4173), false);
    assert.equal(isAllowedLoopbackOrigin('http://127.0.0.1:4173', 0), false);
  });

  test('isAllowedLoopbackRequest enforces Host, Origin, and Sec-Fetch-Site rules', () => {
    assert.equal(
      isAllowedLoopbackRequest(
        {
          httpVersion: '1.1',
          headers: { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' },
        },
        4173,
      ),
      true,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        {
          httpVersion: '1.1',
          headers: { host: 'evil.invalid:4173', origin: 'http://127.0.0.1:4173' },
        },
        4173,
      ),
      false,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        { httpVersion: '1.1', headers: { host: '127.0.0.1:4173', origin: 'null' } },
        4173,
      ),
      false,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        {
          httpVersion: '1.1',
          headers: {
            host: '127.0.0.1:4173',
            origin: 'http://127.0.0.1:4173',
            'sec-fetch-site': 'cross-site',
          },
        },
        4173,
        { allowCrossSiteWithValidOrigin: true },
      ),
      true,
    );
    assert.equal(
      isAllowedLoopbackRequest(
        {
          httpVersion: '1.1',
          headers: {
            host: '127.0.0.1:4173',
            origin: 'http://127.0.0.1:4173',
            'sec-fetch-site': 'cross-site',
          },
        },
        4173,
        { allowCrossSiteWithValidOrigin: false },
      ),
      false,
    );
  });

  test('hasJsonContentType accepts application/json with optional parameters and rejects others', () => {
    assert.equal(hasJsonContentType({ headers: { 'content-type': 'application/json' } }), true);
    assert.equal(
      hasJsonContentType({ headers: { 'content-type': 'Application/JSON; charset=utf-8' } }),
      true,
    );
    assert.equal(hasJsonContentType({ headers: { 'content-type': 'text/plain' } }), false);
    assert.equal(hasJsonContentType({ headers: {} }), false);
  });
});
