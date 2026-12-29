import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isTokenValid } from '../src/index.mjs';

describe('isTokenValid', () => {
  const baseUrl = new URL('http://127.0.0.1/api/context');

  it('fails closed when expectedToken is empty, undefined, null, or non-string', () => {
    const reqWithoutToken = { headers: {} };
    const reqWithToken = { headers: { 'x-sidecar-token': 'some-token' } };
    const urlWithToken = new URL('http://127.0.0.1/api/context?token=some-token');

    for (const invalidExpected of ['', undefined, null, 123, {}, []]) {
      assert.equal(isTokenValid(reqWithoutToken, baseUrl, invalidExpected), false);
      assert.equal(isTokenValid(reqWithToken, urlWithToken, invalidExpected), false);
    }
  });

  it('returns false when candidate token is missing or has mismatched length', () => {
    const expected = 'secret-token-123';
    assert.equal(isTokenValid({ headers: {} }, baseUrl, expected), false);
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': 'short' } }, baseUrl, expected),
      false,
    );
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': `${expected}-extra` } }, baseUrl, expected),
      false,
    );
    assert.equal(
      isTokenValid({ headers: {} }, new URL('http://127.0.0.1/api/context?token=short'), expected),
      false,
    );
  });

  it('returns false when candidate token has matching length but wrong value', () => {
    const expected = 'secret-token-123';
    const wrongSameLen = 'secret-token-124';
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': wrongSameLen } }, baseUrl, expected),
      false,
    );
    assert.equal(
      isTokenValid(
        { headers: {} },
        new URL(`http://127.0.0.1/api/context?token=${wrongSameLen}`),
        expected,
      ),
      false,
    );
  });

  it('returns true when X-Sidecar-Token header matches expectedToken', () => {
    const expected = 'secret-token-123';
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': expected } }, baseUrl, expected),
      true,
    );
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': [expected, 'ignored'] } }, baseUrl, expected),
      true,
    );
  });

  it('returns true when ?token= query param matches expectedToken', () => {
    const expected = 'secret-token-123';
    const url = new URL(`http://127.0.0.1/api/context?token=${expected}`);
    assert.equal(isTokenValid({ headers: {} }, url, expected), true);
  });

  it('prefers X-Sidecar-Token header over ?token= when header is present', () => {
    const expected = 'secret-token-123';
    const url = new URL(`http://127.0.0.1/api/context?token=${expected}`);
    assert.equal(
      isTokenValid({ headers: { 'x-sidecar-token': 'wrong-token-0000' } }, url, expected),
      false,
    );
  });
});
