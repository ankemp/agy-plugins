import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiPost,
  fetchFileDiff,
  fetchFileDiffs,
  fetchSnapshot,
  initAuthFromUrl,
  openReviewStream,
  resetAuthTokenForTests,
} from './client';
import type { ReviewSnapshotDataResponse } from './types';

const TOKEN_STORAGE_KEY = 'agy_review_token';

describe('api client auth & transport', () => {
  beforeEach(() => {
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/review/');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('extracts token, conversationId, and repo from URL, stores token, and strips only token', async () => {
    window.history.replaceState(
      {},
      '',
      '/review/?token=secret&conversationId=abc&repo=%2Ftmp%2Frepo',
    );
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const result = initAuthFromUrl();

    expect(result).toEqual({
      conversationId: 'abc',
      repoRoot: '/tmp/repo',
      hasToken: true,
    });
    expect(window.sessionStorage.getItem(TOKEN_STORAGE_KEY)).toBe('secret');
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    const remainingParams = new URLSearchParams(window.location.search);
    expect(remainingParams.has('token')).toBe(false);
    expect(remainingParams.get('conversationId')).toBe('abc');
    expect(remainingParams.get('repo')).toBe('/tmp/repo');

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ unchanged: true, etag: 'e1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const snap = await fetchSnapshot({ conversationId: 'abc', etag: 'e1' });
    expect(snap).toEqual({ unchanged: true, etag: 'e1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/snapshot');
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('X-Sidecar-Token')).toBe('secret');
  });

  it('falls back to sessionStorage when reloading without ?token= in URL', async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'persisted-tok');
    window.history.replaceState({}, '', '/review/?conversationId=conv-1&repo=%2Frepo');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const result = initAuthFromUrl();

    expect(result).toEqual({
      conversationId: 'conv-1',
      repoRoot: '/repo',
      hasToken: true,
    });
    expect(replaceSpy).not.toHaveBeenCalled();

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await apiPost('/api/test', { hello: 'world' });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('persisted-tok');
  });

  it('always uses POST and throws typed ApiError on 401, 403, and 500', async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'tok');
    initAuthFromUrl();

    for (const status of [401, 403, 500]) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: `boom-${status}` }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);

      let caught: unknown;
      try {
        await apiPost('/api/review/snapshot', { etag: 'x' });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).status).toBe(status);
      expect((caught as ApiError).message).toBe(`boom-${status}`);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(init.method).toBe('POST');
    }
  });

  it('preserves memoryToken across StrictMode double-invocation when sessionStorage throws', async () => {
    window.history.replaceState(
      {},
      '',
      '/review/?token=strict-secret&conversationId=conv-s',
    );
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('AccessDenied', 'SecurityError');
    });

    const first = initAuthFromUrl();
    expect(first).toEqual({
      conversationId: 'conv-s',
      repoRoot: null,
      hasToken: true,
    });

    // Second invocation simulates React <StrictMode> running initializer again
    // after history.replaceState already stripped ?token= from the URL.
    const second = initAuthFromUrl();
    expect(second).toEqual({
      conversationId: 'conv-s',
      repoRoot: null,
      hasToken: true,
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await apiPost('/api/test', { ping: true });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('strict-secret');
  });

  it('forwards AbortSignal in fetchSnapshot/fetchFileDiff and serializes optional status in fetchFileDiff', async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'tok');
    initAuthFromUrl();

    const controller = new AbortController();
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchSnapshot(
      { conversationId: 'conv-1', etag: 'e1' },
      { signal: controller.signal },
    );
    await fetchFileDiff(
      {
        conversationId: 'conv-1',
        repoRoot: '/repo',
        filePath: 'src/new.ts',
        status: 'U',
      },
      { signal: controller.signal },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [snapUrl, snapInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(snapUrl).toBe('/api/review/snapshot');
    expect(snapInit.signal).toBe(controller.signal);

    const [diffUrl, diffInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(diffUrl).toBe('/api/review/file-diff');
    expect(diffInit.signal).toBe(controller.signal);
    expect(JSON.parse(String(diffInit.body))).toEqual({
      conversationId: 'conv-1',
      repoRoot: '/repo',
      filePath: 'src/new.ts',
      status: 'U',
    });
  });

  it('fetchFileDiffs sends batched POST /api/review/file-diffs with X-Sidecar-Token and AbortSignal', async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'batch-tok');
    initAuthFromUrl();

    const controller = new AbortController();
    const expected = {
      diffs: {
        'k-1': {
          path: 'src/a.ts',
          worktreePath: null,
          patch: 'diff --git a/src/a.ts b/src/a.ts',
          isBinary: false,
          truncated: false,
        },
      },
    };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(expected), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchFileDiffs(
      {
        conversationId: 'conv-1',
        repoRoot: '/repo',
        baseSha: 'base123',
        headRef: 'HEAD',
        includeUncommitted: true,
        files: [
          {
            key: 'k-1',
            filePath: 'src/a.ts',
            status: 'M',
            worktreePath: null,
            cacheKey: 'ck-1',
          },
        ],
      },
      { signal: controller.signal },
    );

    expect(res).toEqual(expected);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/file-diffs');
    expect(init.method).toBe('POST');
    expect(init.signal).toBe(controller.signal);
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('batch-tok');
    expect(JSON.parse(String(init.body))).toEqual({
      conversationId: 'conv-1',
      repoRoot: '/repo',
      baseSha: 'base123',
      headRef: 'HEAD',
      includeUncommitted: true,
      files: [
        {
          key: 'k-1',
          filePath: 'src/a.ts',
          status: 'M',
          worktreePath: null,
          cacheKey: 'ck-1',
        },
      ],
    });
  });

  it('openReviewStream sends X-Sidecar-Token header, skips keepalives, parses snapshot and unchanged events', async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'sse-tok');
    initAuthFromUrl();

    const encoder = new TextEncoder();
    const snapPayload = { unchanged: false, etag: 'e-1', latestSeq: 2 };
    const chunks = [
      ': keepalive\n\n',
      'event: snapshot\r\n',
      `data: ${JSON.stringify(snapPayload)}\r\n\r\n`,
      'event: unchanged\n',
      'data: {"etag":"e-1","rev":2}\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const onOpen = vi.fn();
    const onSnapshot = vi.fn();
    const onUnchanged = vi.fn();
    const ac = new AbortController();

    await openReviewStream(
      {
        conversationId: 'conv-1',
        repoRoot: '/repo',
        compareRoundPoint: 'pre',
        lastEtag: 'e-0',
      },
      { onOpen, onSnapshot, onUnchanged },
      { signal: ac.signal },
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/stream');
    expect(url).not.toContain('token=');
    expect(init.method).toBe('POST');
    expect(init.signal).toBe(ac.signal);
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('sse-tok');
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledWith(snapPayload as unknown as ReviewSnapshotDataResponse);
    expect(onUnchanged).toHaveBeenCalledWith('e-1');
  });

  it('openReviewStream throws on event: error and ApiError(401) on unauthorized response', async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'sse-tok');
    initAuthFromUrl();

    const encoder = new TextEncoder();
    const errorStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('event: error\ndata: {"error":"stream exploded"}\n\n'),
        );
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(errorStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );

    await expect(
      openReviewStream({}, { onSnapshot: vi.fn() }),
    ).rejects.toThrow('stream exploded');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    let caught: unknown;
    try {
      await openReviewStream({}, { onSnapshot: vi.fn() });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(401);
  });

  it('openReviewStream normalizes split CRLF chunks, fires onKeepalive, and cancels reader on handler throw', async () => {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'sse-tok');
    initAuthFromUrl();

    const encoder = new TextEncoder();
    const snapPayload = { unchanged: false, etag: 'e-split', latestSeq: 5 };
    const chunks = [
      ': keepalive\r',
      '\n\r\n',
      'event: snapshot\r',
      `\ndata: ${JSON.stringify(snapPayload)}\r`,
      '\n\r\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );

    const onKeepalive = vi.fn();
    const onSnapshot = vi.fn();
    await openReviewStream(
      {},
      { onKeepalive, onSnapshot },
    );

    expect(onKeepalive).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledWith(
      snapPayload as unknown as ReviewSnapshotDataResponse,
    );

    // Reader cancel on handler throw
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const releaseLockSpy = vi.fn();
    let readCount = 0;
    const mockReader = {
      read: vi.fn(async () => {
        if (readCount === 0) {
          readCount += 1;
          return {
            done: false,
            value: encoder.encode(
              `event: snapshot\ndata: ${JSON.stringify(snapPayload)}\n\n`,
            ),
          };
        }
        return { done: true, value: undefined };
      }),
      cancel: cancelSpy,
      releaseLock: releaseLockSpy,
    };
    const fakeResponse = {
      ok: true,
      body: { getReader: () => mockReader },
    } as unknown as Response;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(fakeResponse));

    await expect(
      openReviewStream(
        {},
        {
          onSnapshot: () => {
            throw new Error('handler boom');
          },
        },
      ),
    ).rejects.toThrow('handler boom');

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(releaseLockSpy).toHaveBeenCalledTimes(1);
  });
});
