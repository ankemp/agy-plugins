import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiPost,
  bulkTriageComments,
  fetchContextFile,
  fetchFileBlob,
  fetchFileDiffs,
  fetchFileImageDiff,
  fetchModels,
  fetchPreferences,
  fetchSnapshot,
  fetchTurnFiles,
  initAuthFromUrl,
  openReviewStream,
  resetAuthTokenForTests,
  revokeImageDiffUrls,
  sendReviewRound,
  triageComment,
  updatePreferences,
} from './client';
import { EMPTY_TREE_SHA, type DiffFileSummary, type ReviewSnapshotDataResponse } from './types';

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
    window.history.replaceState({}, '', '/review/?token=strict-secret&conversationId=conv-s');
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

  it('forwards AbortSignal in fetchSnapshot', async () => {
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

    await fetchSnapshot({ conversationId: 'conv-1', etag: 'e1' }, { signal: controller.signal });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [snapUrl, snapInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(snapUrl).toBe('/api/review/snapshot');
    expect(snapInit.signal).toBe(controller.signal);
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
    const snapPayload = { unchanged: false, etag: 'e-1' };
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
        controller.enqueue(encoder.encode('event: error\ndata: {"error":"stream exploded"}\n\n'));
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

    await expect(openReviewStream({}, { onSnapshot: vi.fn() })).rejects.toThrow('stream exploded');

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
    const snapPayload = { unchanged: false, etag: 'e-split' };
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
    await openReviewStream({}, { onKeepalive, onSnapshot });

    expect(onKeepalive).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledWith(snapPayload as unknown as ReviewSnapshotDataResponse);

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
            value: encoder.encode(`event: snapshot\ndata: ${JSON.stringify(snapPayload)}\n\n`),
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

describe('file blob & image diff client', () => {
  const makeImgFile = (overrides: Partial<DiffFileSummary> = {}): DiffFileSummary => ({
    path: 'assets/logo.png',
    status: 'M',
    additions: 0,
    deletions: 0,
    isBinary: true,
    contentHash: 'h1',
    hasUncommitted: false,
    ...overrides,
  });

  beforeEach(() => {
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'blob-tok');
    initAuthFromUrl();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetchFileBlob sends POST with X-Sidecar-Token (no ?token=) and returns FileBlobResult', async () => {
    const payload = new Uint8Array([137, 80, 78, 71]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(payload, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'X-Blob-Byte-Length': '4',
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchFileBlob({
      repoRoot: '/repo',
      baseSha: 'abc123',
      filePath: 'assets/logo.png',
      status: 'M',
      side: 'new',
    });

    expect(result.mimeType).toBe('image/png');
    expect(result.byteLength).toBe(4);
    expect(result.blob.size).toBe(4);
    expect(result.blob.type).toBe('image/png');
    expect(result.blob.constructor?.name).toBe('Blob');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/file-blob');
    expect(url).not.toContain('token=');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('blob-tok');
  });

  it('fetchFileBlob parses structured error code and details into ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'Image exceeds maximum size',
            code: 'BLOB_TOO_LARGE',
            byteLength: 12000000,
            maxBytes: 10485760,
          }),
          {
            status: 413,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      ),
    );

    let caught: unknown;
    try {
      await fetchFileBlob({
        repoRoot: '/repo',
        baseSha: 'abc123',
        filePath: 'assets/huge.png',
        side: 'new',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ApiError);
    const apiErr = caught as ApiError;
    expect(apiErr.status).toBe(413);
    expect(apiErr.code).toBe('BLOB_TOO_LARGE');
    expect(apiErr.details).toMatchObject({
      byteLength: 12000000,
      maxBytes: 10485760,
    });
  });

  it('fetchFileImageDiff only fetches new for A/U, only old for D, and both in parallel for M/R/C with oldPath and worktreePath', async () => {
    let urlCounter = 0;
    const createObjectURL = vi.fn(() => `blob:test-${++urlCounter}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const makeOkResponse = () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '3' },
      });

    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(makeOkResponse()));
    vi.stubGlobal('fetch', fetchMock);

    // Status A -> only new
    const added = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({ status: 'A' }),
    });
    expect(added.old).toEqual({ status: 'missing' });
    expect(added.new.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)).side,
    ).toBe('new');
    revokeImageDiffUrls(added);

    // Status U -> only new
    fetchMock.mockClear();
    const untracked = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({ status: 'U' }),
    });
    expect(untracked.old).toEqual({ status: 'missing' });
    expect(untracked.new.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)).side,
    ).toBe('new');
    revokeImageDiffUrls(untracked);

    // Status D -> only old
    fetchMock.mockClear();
    const deleted = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({ status: 'D' }),
    });
    expect(deleted.old.status).toBe('ok');
    expect(deleted.new).toEqual({ status: 'missing' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)).side,
    ).toBe('old');
    revokeImageDiffUrls(deleted);

    // Status R with oldPath and worktreePath -> both sides
    fetchMock.mockClear();
    const renamed = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({
        status: 'R',
        path: 'assets/new.png',
        oldPath: 'assets/old.png',
        worktreePath: '/wt/worker-1',
      }),
    });
    expect(renamed.old.status).toBe('ok');
    expect(renamed.new.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map((c) =>
      JSON.parse(String((c as [string, RequestInit])[1].body)),
    );
    expect(bodies.map((b) => b.side).sort()).toEqual(['new', 'old']);
    for (const body of bodies) {
      expect(body.oldPath).toBe('assets/old.png');
      expect(body.worktreePath).toBe('/wt/worker-1');
    }
    revokeImageDiffUrls(renamed);

    // Status C -> both sides with oldPath
    fetchMock.mockClear();
    const copied = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({
        status: 'C',
        path: 'assets/copy.png',
        oldPath: 'assets/orig.png',
      }),
    });
    expect(copied.old.status).toBe('ok');
    expect(copied.new.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const copyBodies = fetchMock.mock.calls.map((c) =>
      JSON.parse(String((c as [string, RequestInit])[1].body)),
    );
    for (const body of copyBodies) {
      expect(body.oldPath).toBe('assets/orig.png');
    }
    revokeImageDiffUrls(copied);
    expect(revokeObjectURL).toHaveBeenCalledTimes(7);
  });

  it('fetchFileImageDiff skips old when baseSha is null or EMPTY_TREE_SHA', async () => {
    const createObjectURL = vi.fn(() => 'blob:only-new');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '2' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    for (const baseSha of [null, EMPTY_TREE_SHA]) {
      fetchMock.mockClear();
      const diff = await fetchFileImageDiff({
        repoRoot: '/repo',
        baseSha,
        file: makeImgFile({ status: 'M' }),
      });
      expect(diff.old).toEqual({ status: 'missing' });
      expect(diff.new.status).toBe('ok');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)).side,
      ).toBe('new');
      revokeImageDiffUrls(diff);
    }
  });

  it('fetchFileImageDiff maps structured error responses cleanly into ImageSideState', async () => {
    const fetchMock = vi
      .fn()
      // plain 404 (vanished worktree)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Worktree not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      // BLOB_MISSING 404
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Missing blob', code: 'BLOB_MISSING' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      // BLOB_TOO_LARGE 413
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'Too big',
            code: 'BLOB_TOO_LARGE',
            byteLength: 5000000,
            maxBytes: 1000000,
          }),
          { status: 413, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      // LFS_POINTER 415
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Git LFS pointer', code: 'LFS_POINTER' }), {
          status: 415,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      // UNSUPPORTED_IMAGE 415
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unsupported format', code: 'UNSUPPORTED_IMAGE' }), {
          status: 415,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      // 500 generic error
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Server failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const first = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({ status: 'M' }),
    });
    expect(first).toEqual({
      old: { status: 'missing' },
      new: { status: 'missing' },
    });

    const second = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({ status: 'M' }),
    });
    expect(second).toEqual({
      old: { status: 'too_large', byteLength: 5000000, maxBytes: 1000000, message: 'Too big' },
      new: { status: 'lfs_pointer', message: 'Git LFS pointer' },
    });

    const third = await fetchFileImageDiff({
      repoRoot: '/repo',
      baseSha: 'base1',
      file: makeImgFile({ status: 'M' }),
    });
    expect(third).toEqual({
      old: { status: 'unsupported', message: 'Unsupported format' },
      new: { status: 'error', message: 'Server failed' },
    });
  });

  it('fetchFileBlob falls back to blob.size when X-Blob-Byte-Length is empty or whitespace', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3, 4, 5]), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '  ' },
        }),
      ),
    );
    const result = await fetchFileBlob({
      repoRoot: '/repo',
      baseSha: 'base1',
      filePath: 'assets/logo.png',
      status: 'A',
      side: 'new',
    });
    expect(result.byteLength).toBe(5);
  });

  it('fetchFileImageDiff defers createObjectURL until both sides settle, rethrows 401/AbortError with zero leaks, and rolls back on createObjectURL throw', async () => {
    const createObjectURL = vi.fn(() => 'blob:temp-1');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));

    // 401 rethrow does not allocate any object URLs
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2]), {
            status: 200,
            headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '2' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
    );
    await expect(
      fetchFileImageDiff({
        repoRoot: '/repo',
        baseSha: 'base1',
        file: makeImgFile({ status: 'M' }),
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(createObjectURL).toHaveBeenCalledTimes(0);
    expect(revokeObjectURL).toHaveBeenCalledTimes(0);

    // Mid-flight abort does not allocate any object URLs and throws AbortError
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        controller.abort();
        return new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '2' },
        });
      }),
    );
    await expect(
      fetchFileImageDiff(
        {
          repoRoot: '/repo',
          baseSha: 'base1',
          file: makeImgFile({ status: 'A' }),
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(createObjectURL).toHaveBeenCalledTimes(0);
    expect(revokeObjectURL).toHaveBeenCalledTimes(0);

    // Asymmetric Promise.all: old rejects 401 immediately while new resolves later -> zero object URLs
    let resolveNew!: (res: Response) => void;
    const newPromise = new Promise<Response>((res) => {
      resolveNew = res;
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockReturnValueOnce(newPromise),
    );
    await expect(
      fetchFileImageDiff({
        repoRoot: '/repo',
        baseSha: 'base1',
        file: makeImgFile({ status: 'M' }),
      }),
    ).rejects.toMatchObject({ status: 401 });
    resolveNew(
      new Response(new Uint8Array([3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '2' },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(createObjectURL).toHaveBeenCalledTimes(0);

    // Asymmetric Promise.all: old rejects AbortError immediately while new resolves later -> zero object URLs
    let resolveNewAbort!: (res: Response) => void;
    const newAbortPromise = new Promise<Response>((res) => {
      resolveNewAbort = res;
    });
    const abortErr = new DOMException('Aborted', 'AbortError');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValueOnce(abortErr).mockReturnValueOnce(newAbortPromise),
    );
    await expect(
      fetchFileImageDiff({
        repoRoot: '/repo',
        baseSha: 'base1',
        file: makeImgFile({ status: 'M' }),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    resolveNewAbort(
      new Response(new Uint8Array([5, 6]), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '2' },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(createObjectURL).toHaveBeenCalledTimes(0);

    // Rollback: if the second URL.createObjectURL throws, the first URL is revoked
    const boom = new Error('ObjectURL quota exceeded');
    createObjectURL
      .mockImplementationOnce(() => 'blob:first-ok')
      .mockImplementationOnce(() => {
        throw boom;
      });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2]), {
            status: 200,
            headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '2' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([3, 4]), {
            status: 200,
            headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '2' },
          }),
        ),
    );
    await expect(
      fetchFileImageDiff({
        repoRoot: '/repo',
        baseSha: 'base1',
        file: makeImgFile({ status: 'M' }),
      }),
    ).rejects.toBe(boom);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:first-ok');
  });

  it('fetchTurnFiles sends POST /api/review/turn-files with auth token and AbortSignal', async () => {
    const controller = new AbortController();
    const expected = {
      turnId: 'turn-2',
      mode: 'since' as const,
      files: [makeImgFile({ path: 'assets/boss-emblem.png', status: 'M' })],
      totalAdditions: 0,
      totalDeletions: 0,
      isLiveRightSide: true,
      expiredHead: false,
    };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(expected), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchTurnFiles(
      {
        conversationId: 'conv-1',
        repoRoot: '/repo',
        branch: 'feat/turns',
        turnId: 'turn-2',
        mode: 'since',
      },
      { signal: controller.signal },
    );

    expect(res).toEqual(expected);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/turn-files');
    expect(init.method).toBe('POST');
    expect(init.signal).toBe(controller.signal);
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('blob-tok');
    expect(JSON.parse(String(init.body))).toEqual({
      conversationId: 'conv-1',
      repoRoot: '/repo',
      branch: 'feat/turns',
      turnId: 'turn-2',
      mode: 'since',
    });
  });

  it('fetchFileDiffs forwards branch, turnId, and turnMode', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ diffs: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchFileDiffs({
      conversationId: 'conv-1',
      repoRoot: '/repo',
      branch: 'feat/turns',
      baseSha: null,
      turnId: 'turn-3',
      turnMode: 'turn',
      files: [{ key: 'k-1', filePath: 'src/a.ts', status: 'M' }],
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/file-diffs');
    expect(JSON.parse(String(init.body))).toMatchObject({
      repoRoot: '/repo',
      branch: 'feat/turns',
      baseSha: null,
      turnId: 'turn-3',
      turnMode: 'turn',
    });
  });

  it('fetchFileImageDiff forwards branch/turnId/turnMode and fetches old side for turn-scoped M even when baseSha is null or EMPTY_TREE_SHA, skipping old for A', async () => {
    let urlCounter = 0;
    const createObjectURL = vi.fn(() => `blob:turn-img-${++urlCounter}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '3' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    for (const baseSha of [null, EMPTY_TREE_SHA]) {
      fetchMock.mockClear();
      const diff = await fetchFileImageDiff({
        repoRoot: '/repo',
        branch: 'feat/turns',
        baseSha,
        turnId: 'turn-2',
        turnMode: 'turn',
        file: makeImgFile({ status: 'M' }),
      });

      expect(diff.old.status).toBe('ok');
      expect(diff.new.status).toBe('ok');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const bodies = fetchMock.mock.calls.map((c) =>
        JSON.parse(String((c as [string, RequestInit])[1].body)),
      );
      expect(bodies.map((b) => b.side).sort()).toEqual(['new', 'old']);
      for (const body of bodies) {
        expect(body.branch).toBe('feat/turns');
        expect(body.turnId).toBe('turn-2');
        expect(body.turnMode).toBe('turn');
      }
      revokeImageDiffUrls(diff);
    }

    // Status A in turn scope still skips old
    fetchMock.mockClear();
    const added = await fetchFileImageDiff({
      repoRoot: '/repo',
      branch: 'feat/turns',
      baseSha: null,
      turnId: 'turn-1',
      turnMode: 'since',
      file: makeImgFile({ status: 'A' }),
    });
    expect(added.old).toEqual({ status: 'missing' });
    expect(added.new.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const addBody = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(addBody.side).toBe('new');
    expect(addBody.turnId).toBe('turn-1');
    expect(addBody.turnMode).toBe('since');
    expect(addBody.branch).toBe('feat/turns');
    revokeImageDiffUrls(added);
  });

  it('fetchFileImageDiff maps HTTP 410 BLOB_EXPIRED on either side to expired status', async () => {
    const createObjectURL = vi.fn(() => 'blob:expired-side-ok');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'Image snapshot blob has expired', code: 'BLOB_EXPIRED' }),
          { status: 410, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '3' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const diffOldExpired = await fetchFileImageDiff({
      repoRoot: '/repo',
      branch: 'feat/turns',
      baseSha: 'base1',
      turnId: 'turn-1',
      turnMode: 'turn',
      file: makeImgFile({ status: 'M' }),
    });
    expect(diffOldExpired.old).toEqual({
      status: 'expired',
      message: 'Image snapshot blob has expired',
    });
    expect(diffOldExpired.new.status).toBe('ok');
    revokeImageDiffUrls(diffOldExpired);

    fetchMock
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'X-Blob-Byte-Length': '3' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'Image snapshot blob has expired', code: 'BLOB_EXPIRED' }),
          { status: 410, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const diffNewExpired = await fetchFileImageDiff({
      repoRoot: '/repo',
      branch: 'feat/turns',
      baseSha: 'base1',
      turnId: 'turn-1',
      turnMode: 'since',
      file: makeImgFile({ status: 'M' }),
    });
    expect(diffNewExpired.old.status).toBe('ok');
    expect(diffNewExpired.new).toEqual({
      status: 'expired',
      message: 'Image snapshot blob has expired',
    });
    revokeImageDiffUrls(diffNewExpired);
  });
});

describe('triage and context-file client helpers', () => {
  beforeEach(() => {
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, 'triage-tok');
    initAuthFromUrl();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('triageComment posts to /api/review/comments/triage with X-Sidecar-Token and propagates ApiError', async () => {
    const comment = {
      id: 'c-1',
      filePath: 'src/a.ts',
      side: 'additions' as const,
      lineNumber: 4,
      quote: 'const x = 1;',
      anchor: { before: [], after: [] },
      body: 'Edited finding',
      createdAt: '2026-12-30T12:00:00Z',
      resolved: false,
      roundId: null,
      author: 'agent' as const,
      triageStatus: 'approved' as const,
      source: 'blast-radius',
      severity: 'critical' as const,
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ comment }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await triageComment({
      repoRoot: '/repo',
      branch: 'main',
      id: 'c-1',
      action: 'approve',
      body: 'Edited finding',
    });

    expect(res).toEqual({ comment });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/comments/triage');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('triage-tok');
    expect(JSON.parse(String(init.body))).toEqual({
      repoRoot: '/repo',
      branch: 'main',
      id: 'c-1',
      action: 'approve',
      body: 'Edited finding',
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: 'Invalid triage action', code: 'INVALID_TRIAGE_ACTION' }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );
    await expect(
      triageComment({
        repoRoot: '/repo',
        branch: 'main',
        id: 'c-1',
        action: 'dismiss',
      }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      code: 'INVALID_TRIAGE_ACTION',
      message: 'Invalid triage action',
    });
  });

  it('bulkTriageComments posts source and severity filters to /api/review/comments/triage-bulk', async () => {
    const payload = { updatedCount: 2, comments: [] };
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await bulkTriageComments({
      repoRoot: '/repo',
      branch: 'feat/triage',
      action: 'dismiss',
      source: 'code-review',
      severity: 'suggestion',
    });

    expect(res).toEqual(payload);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/comments/triage-bulk');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('triage-tok');
    expect(JSON.parse(String(init.body))).toEqual({
      repoRoot: '/repo',
      branch: 'feat/triage',
      action: 'dismiss',
      source: 'code-review',
      severity: 'suggestion',
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(
      bulkTriageComments({
        repoRoot: '/repo',
        branch: 'feat/triage',
        action: 'approve',
      }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it('fetchContextFile posts to /api/review/context-file with X-Sidecar-Token, AbortSignal, and ApiError handling', async () => {
    const controller = new AbortController();
    const expected = {
      path: 'src/billing-worker.ts',
      contents: 'export const run = () => {};\n',
      sizeBytes: 29,
      isBinary: false,
      truncated: false,
      missing: false,
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(expected), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchContextFile(
      {
        repoRoot: '/repo',
        branch: 'main',
        filePath: 'src/billing-worker.ts',
      },
      { signal: controller.signal },
    );

    expect(res).toEqual(expected);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/review/context-file');
    expect(init.method).toBe('POST');
    expect(init.signal).toBe(controller.signal);
    expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('triage-tok');
    expect(JSON.parse(String(init.body))).toEqual({
      repoRoot: '/repo',
      branch: 'main',
      filePath: 'src/billing-worker.ts',
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Path escapes repo', code: 'EACCES_PATH' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(
      fetchContextFile({
        repoRoot: '/repo',
        branch: 'main',
        filePath: '../secret.txt',
      }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 403,
      code: 'EACCES_PATH',
      message: 'Path escapes repo',
    });
  });

  it('fetchModels, fetchPreferences, updatePreferences, and sendReviewRound POST with X-Sidecar-Token', async () => {
    const modelsPayload = {
      models: [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }],
      tiers: [{ id: 'pro', label: 'Pro (tier)' }],
      source: 'cli',
      cachedAt: '2026-01-01T00:00:00.000Z',
      error: null,
    };
    const prefsPayload = {
      version: 1,
      dispatch: {
        plan: { model: 'gemini-4-neon-high', target: 'new' },
        quickFix: { model: null, target: 'current' },
      },
      navigation: {
        autoAdvanceTriage: true,
      },
    };
    const sendRoundPayload = {
      round: {
        roundId: 'round-1',
        index: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        mode: 'plan',
        preReviewSha: 'abc123',
        postReviewSha: null,
        reportedShas: [],
        status: 'open',
        exportMdPath: '/tmp/round-1.md',
        exportJsonPath: '/tmp/round-1.json',
        model: 'gemini-4-neon-high',
        target: 'new',
        dispatchConversationId: '11111111-2222-4333-8444-555555555555',
      },
      markdown: '# Review',
      dispatched: true,
      targetConversationId: '11111111-2222-4333-8444-555555555555',
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(modelsPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(prefsPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(prefsPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sendRoundPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const models = await fetchModels({ refresh: true });
    expect(models).toEqual(modelsPayload);

    const prefs = await fetchPreferences();
    expect(prefs).toEqual(prefsPayload);

    const updated = await updatePreferences({
      dispatch: { plan: { model: 'gemini-4-neon-high', target: 'new' } },
    });
    expect(updated).toEqual(prefsPayload);

    const sent = await sendReviewRound({
      conversationId: 'conv-1',
      repoRoot: '/repo',
      branch: 'main',
      mode: 'plan',
      commentIds: ['c1'],
      generalNote: 'Focus on edge cases',
      model: 'gemini-4-neon-high',
      target: 'new',
    });
    expect(sent).toEqual(sendRoundPayload);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const expectedCalls: Array<[string, Record<string, unknown>]> = [
      ['/api/review/models', { refresh: true }],
      ['/api/review/preferences', {}],
      [
        '/api/review/preferences/update',
        { dispatch: { plan: { model: 'gemini-4-neon-high', target: 'new' } } },
      ],
      [
        '/api/review/rounds/send',
        {
          conversationId: 'conv-1',
          repoRoot: '/repo',
          branch: 'main',
          mode: 'plan',
          commentIds: ['c1'],
          generalNote: 'Focus on edge cases',
          model: 'gemini-4-neon-high',
          target: 'new',
        },
      ],
    ];
    for (let i = 0; i < expectedCalls.length; i += 1) {
      const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit];
      expect(url).toBe(expectedCalls[i][0]);
      expect(init.method).toBe('POST');
      expect(new Headers(init.headers).get('X-Sidecar-Token')).toBe('triage-tok');
      expect(JSON.parse(String(init.body))).toEqual(expectedCalls[i][1]);
    }
  });
});
