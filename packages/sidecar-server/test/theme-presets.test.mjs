import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_THEME_PRESETS, createMockPreloadScript, isTokenValid } from '../src/index.mjs';

const HOST_TOKENS = [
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

describe('DEFAULT_THEME_PRESETS', () => {
  for (const mode of ['light', 'dark']) {
    it(`defines all 20 Antigravity host tokens for ${mode} and omits --destructive`, () => {
      const preset = DEFAULT_THEME_PRESETS[mode];
      assert.equal(typeof preset, 'object');
      assert.ok(preset !== null);

      for (const token of HOST_TOKENS) {
        assert.equal(
          typeof preset[token],
          'string',
          `expected ${mode} preset to define string value for ${token}`,
        );
        assert.ok(
          preset[token].trim().length > 0,
          `expected ${mode} preset value for ${token} to be non-empty`,
        );
      }

      assert.equal('--destructive' in preset, false);
      assert.equal(Object.keys(preset).length, 20);
    });
  }
});

describe('createMockPreloadScript', () => {
  it('embeds token, openExternal, and font host tokens', () => {
    const script = createMockPreloadScript({
      token: 'tok-1',
      includeUi: true,
      includeAuth: true,
    });

    assert.ok(script.includes('tok-1'));
    assert.ok(script.includes('openExternal'));
    assert.ok(script.includes('--font-family'));
    assert.ok(script.includes('--editor-font-family'));
  });
});

describe('isTokenValid', () => {
  it('rejects requests when expected token is empty', () => {
    const req = { headers: {} };
    const url = new URL('http://127.0.0.1:4810/api/state');
    assert.equal(isTokenValid(req, url, ''), false);
  });

  it('accepts matching x-sidecar-token header or ?token= query', () => {
    const headerReq = { headers: { 'x-sidecar-token': 'secret-123' } };
    const plainUrl = new URL('http://127.0.0.1:4810/api/state');
    assert.equal(isTokenValid(headerReq, plainUrl, 'secret-123'), true);

    const noHeaderReq = { headers: {} };
    const queryUrl = new URL('http://127.0.0.1:4810/api/state?token=secret-123');
    assert.equal(isTokenValid(noHeaderReq, queryUrl, 'secret-123'), true);
  });

  it('rejects mismatched or different-length tokens', () => {
    const plainUrl = new URL('http://127.0.0.1:4810/api/state');
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': 'secret-999' } }, plainUrl, 'secret-123'),
      false,
    );
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': 'short' } }, plainUrl, 'secret-123'),
      false,
    );
    assert.equal(isTokenValid({ headers: {} }, plainUrl, 'secret-123'), false);
    assert.equal(
      isTokenValid(
        { headers: {} },
        new URL('http://127.0.0.1:4810/api/state?token=wrong-token-length'),
        'secret-123',
      ),
      false,
    );
  });
});
