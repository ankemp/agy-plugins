import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAuthTokenForTests } from './api/client';
import {
  getFilePatchKey,
  type DiffFileSummary,
  type FileDiffBatchItem,
  type FileDiffResponse,
  type FileDiffsBatchRequest,
  type ReviewComment,
  type ReviewSnapshotDataResponse,
  type ReviewStreamRequest,
  type SendReviewRoundResponse,
  type TurnFilesRequest,
  type TurnFilesResponse,
  type TurnSummary,
} from './api/types';
import { App } from './App';
import * as autoCollapseLib from './lib/autoCollapse';
import * as commentNavLib from './lib/commentNav';
import * as imageFilesLib from './lib/imageFiles';

const fileDiffRenderSpy = vi.fn();

vi.mock('@pierre/diffs/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/diffs/react')>();
  return {
    ...actual,
    FileDiff: (props: {
      fileDiff?: { cacheKey?: string; name?: string };
      lineAnnotations?: Array<{ side: string; lineNumber: number; metadata: unknown }>;
      renderAnnotation?: (annotation: {
        side: string;
        lineNumber: number;
        metadata: unknown;
      }) => ReactNode;
      options?: Record<string, unknown>;
    }) => {
      fileDiffRenderSpy(props);
      return (
        <div
          data-testid="mock-file-diff"
          data-file-name={props.fileDiff?.name ?? ''}
          data-cache-key={props.fileDiff?.cacheKey ?? ''}
        >
          {props.lineAnnotations?.map((ann) => (
            <div key={`${ann.side}:${ann.lineNumber}`} data-testid="mock-line-annotation">
              {props.renderAnnotation?.(ann)}
            </div>
          ))}
        </div>
      );
    },
    File: (props: {
      file: { name: string; contents: string };
      lineAnnotations?: Array<{ lineNumber: number; metadata: unknown }>;
      renderAnnotation?: (
        annotation: { lineNumber: number; metadata: unknown },
        file: { name: string; contents: string },
      ) => ReactNode;
    }) => (
      <div data-testid="mock-pierre-file" data-file-name={props.file.name}>
        {(props.lineAnnotations ?? []).map((ann) => (
          <div key={`ctx:${ann.lineNumber}`} data-testid={`ctx-ann-${ann.lineNumber}`}>
            {props.renderAnnotation?.(ann, props.file)}
          </div>
        ))}
      </div>
    ),
  };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeFile(overrides: Partial<DiffFileSummary> = {}): DiffFileSummary {
  return {
    path: overrides.path ?? 'src/a.ts',
    oldPath: overrides.oldPath,
    status: overrides.status ?? 'M',
    additions: overrides.additions ?? 1,
    deletions: overrides.deletions ?? 0,
    isBinary: overrides.isBinary ?? false,
    hasUncommitted: overrides.hasUncommitted ?? false,
    contentHash: overrides.contentHash ?? 'hash-a',
    worktreePath: overrides.worktreePath,
    workerName: overrides.workerName,
  };
}

function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id: overrides.id ?? 'c-1',
    filePath: overrides.filePath ?? 'src/a.ts',
    side: overrides.side ?? 'additions',
    lineNumber: overrides.lineNumber ?? 1,
    endLineNumber: overrides.endLineNumber,
    quote: overrides.quote ?? 'const a = 1;',
    anchor: overrides.anchor ?? { before: [], after: [] },
    body: overrides.body ?? 'Please fix this',
    createdAt: overrides.createdAt ?? '2026-12-23T20:00:00Z',
    resolved: overrides.resolved ?? false,
    roundId: overrides.roundId ?? null,
    ...(overrides.author !== undefined ? { author: overrides.author } : {}),
    ...(overrides.triageStatus !== undefined ? { triageStatus: overrides.triageStatus } : {}),
    ...(overrides.source !== undefined ? { source: overrides.source } : {}),
    ...(overrides.severity !== undefined ? { severity: overrides.severity } : {}),
    ...(overrides.category !== undefined ? { category: overrides.category } : {}),
    ...(overrides.fingerprint !== undefined ? { fingerprint: overrides.fingerprint } : {}),
    ...(overrides.parentId !== undefined ? { parentId: overrides.parentId } : {}),
    ...(overrides.resolvedBy !== undefined ? { resolvedBy: overrides.resolvedBy } : {}),
  };
}

function makeSnapshot(
  overrides: Partial<ReviewSnapshotDataResponse> = {},
): ReviewSnapshotDataResponse {
  return {
    unchanged: false,
    conversationId: overrides.conversationId ?? 'c1',
    etag: overrides.etag ?? 'etag-1',
    ...(overrides.diffEtag !== undefined ? { diffEtag: overrides.diffEtag } : {}),
    repos: overrides.repos ?? [
      {
        name: 'repo',
        repoRoot: '/repo',
        branch: 'feat/test',
        headSha: 'aaaaaaa111111111111111111111111111111111',
      },
    ],
    activeRepo:
      overrides.activeRepo !== undefined
        ? overrides.activeRepo
        : {
            name: 'repo',
            repoRoot: '/repo',
            branch: 'feat/test',
            headSha: 'aaaaaaa111111111111111111111111111111111',
          },
    baseRefInfo: overrides.baseRefInfo ?? {
      baseRef: 'main',
      baseSha: 'bbbbbbb222222222222222222222222222222222',
      source: 'merge-base',
      availableRefs: ['main'],
    },
    files: overrides.files ?? [makeFile({ path: 'src/a.ts' })],
    totalAdditions: overrides.totalAdditions ?? 1,
    totalDeletions: overrides.totalDeletions ?? 0,
    commits: overrides.commits ?? [],
    worktrees: overrides.worktrees ?? [],
    swarm: overrides.swarm ?? null,
    comments: overrides.comments ?? [],
    ...(overrides.contextFiles !== undefined ? { contextFiles: overrides.contextFiles } : {}),
    ...(overrides.uiBuildId !== undefined ? { uiBuildId: overrides.uiBuildId } : {}),
    viewed: overrides.viewed ?? {},
    rounds: overrides.rounds ?? [],
    turns: overrides.turns ?? [],
    openRound: overrides.openRound ?? null,
    artifacts: overrides.artifacts ?? {
      implementationPlan: true,
      designSpec: true,
      walkthrough: false,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface MockSseStream {
  pushEvent: (event: string, data: unknown) => void;
  close: () => void;
  error: (err: unknown) => void;
  response: Response;
  aborted: () => boolean;
}

function createMockSseStream(signal?: AbortSignal | null): MockSseStream {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let aborted = false;

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      closed = true;
    },
  });

  if (signal) {
    if (signal.aborted) {
      aborted = true;
    } else {
      signal.addEventListener(
        'abort',
        () => {
          aborted = true;
          if (!closed) {
            closed = true;
            try {
              controller.error(new DOMException('Aborted', 'AbortError'));
            } catch {
              // ignore already closed
            }
          }
        },
        { once: true },
      );
    }
  }

  return {
    pushEvent(event: string, data: unknown) {
      if (closed) return;
      controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    close() {
      if (closed) return;
      closed = true;
      controller.close();
    },
    error(err: unknown) {
      if (closed) return;
      closed = true;
      controller.error(err);
    },
    response: new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    aborted: () => aborted,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSimplePatch(filePath: string, oldPath?: string): string {
  const fromPath = oldPath ?? filePath;
  return [
    `diff --git a/${fromPath} b/${filePath}`,
    `--- a/${fromPath}`,
    `+++ b/${filePath}`,
    '@@ -1 +1 @@',
    '-const a = 0;',
    '+const a = 1;',
  ].join('\n');
}

function makeBatchDiffResponse(files: FileDiffBatchItem[]): Response {
  const diffs: Record<string, FileDiffResponse> = {};
  for (const item of files) {
    diffs[item.key] = {
      path: item.filePath,
      worktreePath: item.worktreePath ?? null,
      patch: makeSimplePatch(item.filePath, item.oldPath),
      isBinary: false,
      truncated: false,
    };
  }
  return jsonResponse({ diffs });
}

async function flushMicrotasks(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function selectBaseRef(container: HTMLElement, label: string): Promise<void> {
  const baseTrigger = container.querySelector(
    'button[aria-label="Base ref"]',
  ) as HTMLButtonElement | null;
  expect(baseTrigger).not.toBeNull();
  await act(async () => {
    baseTrigger!.click();
  });
  const option = Array.from(container.querySelectorAll('[role="option"]')).find(
    (opt) => opt.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
  expect(option).toBeDefined();
  await act(async () => {
    option!.click();
  });
  await flushMicrotasks();
}

describe('App integration (SSE & batched diffs)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let clipboardWrite: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/?conversationId=c1&repo=/repo');
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetAuthTokenForTests();
  });

  it('connects to POST /api/review/stream in tokenless dev mode and shows auth error on 401 without reconnecting', async () => {
    const streams: MockSseStream[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        streams.push(s);
        s.pushEvent('snapshot', makeSnapshot());
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/review/stream',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(container.textContent).not.toContain('Missing session token');
    expect(container.querySelector('.app-shell')).not.toBeNull();

    // Now simulate 401 in a fresh mount and verify reconnects halt
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    resetAuthTokenForTests();
    window.sessionStorage.clear();

    let streamCallsOn401 = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/review/stream') {
        streamCallsOn401 += 1;
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return jsonResponse({}, 404);
    });

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('401');
    expect(streamCallsOn401).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    await flushMicrotasks();
    expect(streamCallsOn401).toBe(1);
  });

  it('forwards oldPath strictly for R (not C), forwards cacheKey and worktreePath, and deduplicates concurrent requests', async () => {
    const renamedFile = makeFile({
      path: 'src/new.ts',
      oldPath: 'src/old.ts',
      status: 'R',
      contentHash: 'hash-r',
    });
    const copiedFile = makeFile({
      path: 'src/copy.ts',
      oldPath: 'src/orig.ts',
      status: 'C',
      contentHash: 'hash-c',
    });
    const wtFile = makeFile({
      path: 'src/wt.ts',
      status: 'M',
      contentHash: 'hash-wt',
      worktreePath: '/wt/worker-1',
      workerName: 'worker-1',
    });

    const baseSha = 'bbbbbbb222222222222222222222222222222222';
    const diffItems: FileDiffBatchItem[] = [];
    const pendingBatches: Array<{
      files: FileDiffBatchItem[];
      def: ReturnType<typeof deferred<Response>>;
    }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent(
          'snapshot',
          makeSnapshot({
            files: [renamedFile, copiedFile],
            worktrees: [
              {
                workerName: 'worker-1',
                worktreePath: '/wt/worker-1',
                wave: 'wave-1',
                headSha: 'ccccccc333333333333333333333333333333333',
                commits: [],
                files: [wtFile],
              },
            ],
            swarm: {
              active: true,
              title: 'Swarm',
              goal: { title: 'Goal', line: '' },
              members: {},
              threads: [{ id: 'wave-1', title: 'Wave 1', goal: '', tasks: [] }],
              briefs: {},
              tasks: {},
            },
          }),
        );
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        diffItems.push(...body.files);
        const def = deferred<Response>();
        pendingBatches.push({ files: body.files, def });
        return def.promise;
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Eager load should request R (with oldPath) and C (without oldPath) and cacheKey
    const rReq = diffItems.find((r) => r.filePath === 'src/new.ts');
    const cReq = diffItems.find((r) => r.filePath === 'src/copy.ts');
    expect(rReq).toBeDefined();
    expect(rReq?.oldPath).toBe('src/old.ts');
    expect(rReq?.cacheKey).toBe(getFilePatchKey(baseSha, renamedFile));
    expect(cReq).toBeDefined();
    expect(cReq?.oldPath).toBeUndefined();
    expect(cReq?.cacheKey).toBe(getFilePatchKey(baseSha, copiedFile));

    // Switch to Wave pivot and select wave-1 so live worktree file appears & auto-loads
    const waveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Wave',
    );
    expect(waveBtn).toBeDefined();
    await act(async () => {
      waveBtn!.click();
    });
    await flushMicrotasks();

    const waveCardBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Wave 1'),
    );
    expect(waveCardBtn).toBeDefined();
    await act(async () => {
      waveCardBtn!.click();
    });
    await flushMicrotasks();

    // Trigger explicit file selection for src/wt.ts while its eager request is still in-flight
    const wtRow = container.querySelector('[aria-label="Mark src/wt.ts as viewed"]')?.parentElement;
    expect(wtRow).toBeDefined();
    await act(async () => {
      wtRow!.click();
    });
    await flushMicrotasks();

    const wtReqs = diffItems.filter((r) => r.filePath === 'src/wt.ts');
    expect(wtReqs).toHaveLength(1);
    expect(wtReqs[0].worktreePath).toBe('/wt/worker-1');

    // Resolve all pending batches cleanly
    await act(async () => {
      for (const batch of pendingBatches) {
        batch.def.resolve(makeBatchDiffResponse(batch.files));
      }
    });
    await flushMicrotasks();
  });

  it('PlanDrawer (React.lazy) shows error without auto-retrying on pushed snapshot, Retry refetches, and rapid tab switches ignore stale completion', async () => {
    let planCallCount = 0;
    let shouldFailPlan = true;
    const planDeferred = deferred<Response>();
    const specDeferred = deferred<Response>();
    let activeStream: MockSseStream | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent('snapshot', makeSnapshot({ etag: 'etag-1' }));
        return activeStream.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      if (url === '/api/review/plan-artifact') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name: string };
        if (body.name === 'implementation_plan.md') {
          planCallCount += 1;
          if (shouldFailPlan) {
            return jsonResponse({ error: 'Disk read error' }, 500);
          }
          return planDeferred.promise;
        }
        if (body.name === 'design_spec.md') {
          return specDeferred.promise;
        }
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Open lazy-loaded Plan drawer
    const planBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Plan',
    );
    expect(planBtn).toBeDefined();
    await import('./components/PlanDrawer');
    await act(async () => {
      planBtn!.click();
    });
    await flushMicrotasks(25);

    expect(planCallCount).toBe(1);
    expect(container.textContent).toContain('Disk read error');

    // Push a new snapshot over SSE: must NOT auto-retry failed plan fetch
    await act(async () => {
      activeStream!.pushEvent('snapshot', makeSnapshot({ etag: 'etag-2' }));
    });
    await flushMicrotasks();
    expect(planCallCount).toBe(1);

    // Click Retry -> starts a new pending request for implementation_plan.md
    shouldFailPlan = false;
    const retryBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Retry',
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    await flushMicrotasks();
    expect(planCallCount).toBe(2);
    expect(container.textContent).toContain('Loading implementation_plan.md');

    // Switch quickly to design_spec.md while implementation_plan.md is still in flight
    const specTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'design_spec.md',
    );
    expect(specTab).toBeDefined();
    await act(async () => {
      specTab!.click();
    });
    await flushMicrotasks();

    // Resolve stale implementation_plan.md first: must NOT clear loading for design_spec.md
    await act(async () => {
      planDeferred.resolve(
        jsonResponse({
          name: 'implementation_plan.md',
          content: '# Old Plan',
          mtimeMs: 1,
        }),
      );
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Loading design_spec.md');

    // Now resolve design_spec.md
    await act(async () => {
      specDeferred.resolve(
        jsonResponse({
          name: 'design_spec.md',
          content: '# Spec Heading',
          mtimeMs: 2,
        }),
      );
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Spec Heading');
  });

  it('Wave pivot renders live worktrees and resets selectedScope to all when wave disappears on pushed snapshot', async () => {
    const wtFile = makeFile({
      path: 'src/live.ts',
      status: 'A',
      contentHash: 'hash-live',
      worktreePath: '/wt/w1',
      workerName: 'worker-1',
    });
    let activeStream: MockSseStream | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-wave-1',
            files: [makeFile({ path: 'src/a.ts' })],
            worktrees: [
              {
                workerName: 'worker-1',
                worktreePath: '/wt/w1',
                wave: 'wave-ephemeral',
                headSha: 'ddddddd444444444444444444444444444444444',
                commits: [],
                files: [wtFile],
              },
            ],
            swarm: {
              active: true,
              title: 'Swarm',
              goal: { title: 'Goal', line: '' },
              members: {},
              threads: [
                {
                  id: 'wave-ephemeral',
                  title: 'Ephemeral Wave',
                  goal: '',
                  tasks: [],
                },
              ],
              briefs: {},
              tasks: {},
            },
          }),
        );
        return activeStream.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Switch to Wave pivot and select Ephemeral Wave
    const wavePivotBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Wave',
    );
    await act(async () => {
      wavePivotBtn!.click();
    });
    await flushMicrotasks();

    const waveCard = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Ephemeral Wave'),
    );
    expect(waveCard).toBeDefined();
    await act(async () => {
      waveCard!.click();
    });
    await flushMicrotasks();

    // Sidebar shows live worktree file src/live.ts
    expect(container.textContent).toContain('live.ts');

    // Push updated snapshot where wave-ephemeral disappears
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-wave-2',
          files: [makeFile({ path: 'src/a.ts' })],
          worktrees: [],
          swarm: null,
        }),
      );
    });
    await flushMicrotasks();

    // selectedScope should reset to { kind: 'all' } so src/a.ts is visible again
    expect(container.textContent).toContain('a.ts');
    expect(container.textContent).not.toContain('No changed files in this scope.');
  });

  it('SendReviewModal (React.lazy) Copy Markdown submits via App, copies server res.markdown, and prunes exported comment IDs', async () => {
    const serverMarkdown = '# Canonical Server Round\n\n- round-1\n- branch: feat/test';
    const comments = [makeComment({ id: 'c-1', body: 'Export me' })];
    let sendCalled = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent('snapshot', makeSnapshot({ comments }));
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      if (url === '/api/review/rounds/send') {
        sendCalled = true;
        return jsonResponse({
          round: {
            roundId: 'round-1',
            index: 1,
            createdAt: '2026-12-23T20:00:00Z',
            mode: 'copy',
            preReviewSha: 'aaaaaaa111111111111111111111111111111111',
            postReviewSha: null,
            reportedShas: [],
            status: 'exported',
            exportMdPath: '/tmp/round-1.md',
            exportJsonPath: '/tmp/round-1.json',
          },
          markdown: serverMarkdown,
          dispatched: false,
        } satisfies SendReviewRoundResponse);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const sendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Send Review'),
    );
    expect(sendBtn).toBeDefined();
    await import('./components/SendReviewModal');
    await act(async () => {
      sendBtn!.click();
    });
    await flushMicrotasks(25);

    expect(container.textContent).toContain('1 selected');

    const copyBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Copy Markdown',
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
    });
    await flushMicrotasks();

    expect(sendCalled).toBe(true);
    expect(clipboardWrite).toHaveBeenCalledWith(serverMarkdown);
    expect(container.textContent).toContain('0 selected');
  });

  it('triggers only one initial /api/review/stream when ?repo= is omitted', async () => {
    window.history.replaceState({}, '', '/?conversationId=c1');
    let streamCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        streamCalls += 1;
        const s = createMockSseStream(init?.signal);
        s.pushEvent('snapshot', makeSnapshot());
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(streamCalls).toBe(1);
  });

  it('uses 2-stage batching (Batch 1 <= 5 files prioritizing selected, Batch 2 <= 10 files) and does not eagerly fetch files 16-40', async () => {
    const files = Array.from({ length: 40 }, (_, i) =>
      makeFile({
        path: `src/file-${i + 1}.ts`,
        contentHash: `hash-${i + 1}`,
      }),
    );

    const batches: FileDiffBatchItem[][] = [];
    let activeStream: MockSseStream | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent('snapshot', makeSnapshot({ files, etag: 'etag-1' }));
        return activeStream.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        batches.push(body.files);
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(batches.length).toBe(2);
    expect(batches[0].length).toBeLessThanOrEqual(5);
    expect(batches[1].length).toBeLessThanOrEqual(10);

    const allRequested = batches.flat().map((b) => b.filePath);
    expect(allRequested.length).toBe(15);
    expect(allRequested.some((p) => p === 'src/file-16.ts')).toBe(false);
    expect(allRequested.some((p) => p === 'src/file-40.ts')).toBe(false);

    // Push another snapshot: files 16-40 must NOT leak into eager loading.
    await act(async () => {
      activeStream!.pushEvent('snapshot', makeSnapshot({ files, etag: 'etag-2' }));
    });
    await flushMicrotasks();

    expect(batches.flat().length).toBe(15);
  });

  it('prunes stale patchesByKey when contentHash changes on pushed snapshot and clears on repo switch', async () => {
    const diffRequests: Array<{ repoRoot: string; filePath: string }> = [];
    let activeStream: MockSseStream | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const req = JSON.parse(String(init?.body ?? '{}')) as ReviewStreamRequest;
        const s = createMockSseStream(init?.signal);
        activeStream = s;
        if (req.repoRoot === '/repo-b') {
          s.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-b',
              activeRepo: {
                name: 'repo-b',
                repoRoot: '/repo-b',
                branch: 'main',
                headSha: 'ddddddd444444444444444444444444444444444',
              },
              repos: [
                {
                  name: 'repo',
                  repoRoot: '/repo',
                  branch: 'feat/test',
                  headSha: 'aaaaaaa111111111111111111111111111111111',
                },
                {
                  name: 'repo-b',
                  repoRoot: '/repo-b',
                  branch: 'main',
                  headSha: 'ddddddd444444444444444444444444444444444',
                },
              ],
              files: [makeFile({ path: 'src/b.ts', contentHash: 'hash-b' })],
            }),
          );
          return s.response;
        }

        s.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-1',
            repos: [
              {
                name: 'repo',
                repoRoot: '/repo',
                branch: 'feat/test',
                headSha: 'aaaaaaa111111111111111111111111111111111',
              },
              {
                name: 'repo-b',
                repoRoot: '/repo-b',
                branch: 'main',
                headSha: 'ddddddd444444444444444444444444444444444',
              },
            ],
            files: [makeFile({ path: 'src/a.ts', contentHash: 'hash-a-v1' })],
          }),
        );
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        for (const item of body.files) {
          diffRequests.push({ repoRoot: body.repoRoot, filePath: item.filePath });
        }
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();
    expect(diffRequests.filter((d) => d.filePath === 'src/a.ts')).toHaveLength(1);

    // Pushed snapshot updates contentHash of src/a.ts -> v2; patch should re-fetch
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-2',
          repos: [
            {
              name: 'repo',
              repoRoot: '/repo',
              branch: 'feat/test',
              headSha: 'aaaaaaa111111111111111111111111111111111',
            },
            {
              name: 'repo-b',
              repoRoot: '/repo-b',
              branch: 'main',
              headSha: 'ddddddd444444444444444444444444444444444',
            },
          ],
          files: [makeFile({ path: 'src/a.ts', contentHash: 'hash-a-v2' })],
        }),
      );
    });
    await flushMicrotasks();
    expect(diffRequests.filter((d) => d.filePath === 'src/a.ts')).toHaveLength(2);

    // Switch to repo-b via repo selector -> clears old cache; switching back re-fetches src/a.ts
    const repoSelect = container.querySelector<HTMLSelectElement>('select');
    expect(repoSelect).not.toBeNull();
    await act(async () => {
      repoSelect!.value = '/repo-b';
      repoSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(diffRequests.filter((d) => d.repoRoot === '/repo-b')).toHaveLength(1);

    await act(async () => {
      repoSelect!.value = '/repo';
      repoSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(diffRequests.filter((d) => d.filePath === 'src/a.ts')).toHaveLength(3);
  });

  it('SSE lifecycle: zero polling when open, closes on document.hidden and resumes with lastEtag, and backs off exponentially on disconnect', async () => {
    const streamRequests: ReviewStreamRequest[] = [];
    const streams: MockSseStream[] = [];
    let shouldFailStream = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const req = JSON.parse(String(init?.body ?? '{}')) as ReviewStreamRequest;
        streamRequests.push(req);
        if (shouldFailStream) {
          return jsonResponse({ error: 'Temporary failure' }, 500);
        }
        const s = createMockSseStream(init?.signal);
        streams.push(s);
        s.pushEvent('snapshot', makeSnapshot({ etag: `etag-${streams.length}` }));
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(1);

    // Zero periodic HTTP polling while SSE stream is open and idle
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(1);

    // document.hidden closes active stream; becoming visible reopens with lastEtag
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushMicrotasks();
    expect(streams[0].aborted()).toBe(true);

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(2);
    expect(streamRequests[1].lastEtag).toBe('etag-1');

    // Exponential reconnect backoff on error: 1000ms -> 2000ms -> 4000ms
    shouldFailStream = true;
    await act(async () => {
      streams[1].close();
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(2);

    // 1st reconnect after 1000ms
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(2);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(3);

    // 2nd reconnect after 2000ms
    await act(async () => {
      vi.advanceTimersByTime(1999);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(3);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(4);

    // 3rd reconnect after 4000ms (let it succeed -> backoff resets)
    shouldFailStream = false;
    await act(async () => {
      vi.advanceTimersByTime(3999);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(4);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushMicrotasks();
    expect(streamRequests).toHaveLength(5);
    expect(streamRequests[4].lastEtag).toBe('etag-2');
  });

  it('renders smart tabs (All/Turns in direct chat, Wave/Worker with Swarm) and auto-falls back to All when Swarm disappears', async () => {
    let activeStream: MockSseStream | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent('snapshot', makeSnapshot({ etag: 'etag-1', swarm: null }));
        return activeStream.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const getTabLabels = () =>
      Array.from(container.querySelectorAll('[aria-label="Review scope pivot"] [role="tab"]')).map(
        (el) => el.textContent?.trim(),
      );
    expect(getTabLabels()).toEqual(['All', 'Turns']);

    // Push Swarm context -> Wave and Worker appear
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-2',
          swarm: {
            active: true,
            title: 'Swarm',
            goal: { title: 'Goal', line: '' },
            members: {},
            threads: [{ id: 'wave-1', title: 'Wave 1', goal: '', tasks: [] }],
            briefs: {},
            tasks: {},
          },
        }),
      );
    });
    await flushMicrotasks();
    expect(getTabLabels()).toEqual(['All', 'Turns', 'Wave', 'Worker']);

    // Switch to Wave tab
    const waveTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Wave',
    )!;
    await act(async () => {
      waveTab.click();
    });
    await flushMicrotasks();
    expect(waveTab.getAttribute('aria-selected')).toBe('true');

    // Swarm disappears -> auto-falls back to All
    await act(async () => {
      activeStream!.pushEvent('snapshot', makeSnapshot({ etag: 'etag-3', swarm: null }));
    });
    await flushMicrotasks();
    expect(getTabLabels()).toEqual(['All', 'Turns']);
    const allTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'All',
    )!;
    expect(allTab.getAttribute('aria-selected')).toBe('true');
  });

  it('Turns tab auto-selects newest turn, isolates in-flight files, forwards branch/turnId/turnMode on diffs & blobs, and enforces read-only gating', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'First prompt verbatim',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    const turn2: TurnSummary = {
      turnId: 'turn-2',
      index: 2,
      conversationId: 'c1',
      prompt: 'Regenerate sprite and polish css',
      startedAt: '2026-12-29T10:05:00Z',
      endedAt: '2026-12-29T10:06:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 2,
      hasImages: true,
    };
    const turn2Files: DiffFileSummary[] = [
      makeFile({ path: 'src/turn2.ts', contentHash: 'hash-t2-code' }),
      makeFile({
        path: 'assets/sprite.png',
        status: 'M',
        isBinary: true,
        contentHash: 'hash-t2-img',
      }),
    ];

    const turnFilesDeferred = deferred<Response>();
    const turnFilesReqs: TurnFilesRequest[] = [];
    const diffReqs: FileDiffsBatchRequest[] = [];
    const blobReqs: Array<Record<string, unknown>> = [];
    const viewedReqs: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-turns-1',
            files: [makeFile({ path: 'src/branch.ts', contentHash: 'hash-branch' })],
            comments: [
              makeComment({ id: 'c-live', filePath: 'src/turn2.ts', body: 'Live comment' }),
            ],
            turns: [turn1, turn2],
          }),
        );
        return s.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        turnFilesReqs.push(body);
        return turnFilesDeferred.promise;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        diffReqs.push(body);
        return makeBatchDiffResponse(body.files);
      }
      if (url === '/api/review/file-blob') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        blobReqs.push(body);
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      if (url === '/api/review/viewed') {
        viewedReqs.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ viewed: {} });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // All tab requested src/branch.ts with baseSha scope
    expect(diffReqs).toHaveLength(1);
    expect(diffReqs[0].files[0].filePath).toBe('src/branch.ts');
    expect(diffReqs[0].turnId).toBeUndefined();

    // Click Turns tab
    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();

    // Should request turn-files for newest turn (turn-2) with mode: 'turn'
    expect(turnFilesReqs).toEqual([
      {
        conversationId: 'c1',
        repoRoot: '/repo',
        branch: 'feat/test',
        turnId: 'turn-2',
        mode: 'turn',
      },
    ]);
    // While turn-files is in flight, MUST expose [] (never leak src/branch.ts into DiffWorkspace)
    expect(container.querySelector('section[aria-label="src/branch.ts"]')).toBeNull();
    expect(diffReqs).toHaveLength(1);

    // Resolve turn-files
    await act(async () => {
      turnFilesDeferred.resolve(
        jsonResponse({
          turnId: 'turn-2',
          mode: 'turn',
          files: turn2Files,
          totalAdditions: 5,
          totalDeletions: 2,
          isLiveRightSide: false,
          expiredHead: false,
        } satisfies TurnFilesResponse),
      );
    });
    await flushMicrotasks();

    // Verbatim prompt + read-only notice visible, General Comments hidden, Comment on File hidden
    expect(container.textContent).toContain('Regenerate sprite and polish css');
    expect(container.textContent).toContain('Switch to All to comment');
    expect(container.querySelector('[aria-label="General review comments"]')).toBeNull();
    expect(container.textContent).not.toContain('Comment on File');

    // file-diffs and file-blob forwarded branch, turnId, turnMode
    const turnDiffReq = diffReqs.find((r) => r.turnId === 'turn-2');
    expect(turnDiffReq).toBeDefined();
    expect(turnDiffReq?.branch).toBe('feat/test');
    expect(turnDiffReq?.turnMode).toBe('turn');
    expect(turnDiffReq?.files[0].filePath).toBe('src/turn2.ts');
    expect(turnDiffReq?.files[0].cacheKey?.startsWith('turn:feat/test:turn-2:turn:')).toBe(true);

    expect(blobReqs.length).toBeGreaterThanOrEqual(2);
    expect(
      blobReqs.every(
        (b) => b.branch === 'feat/test' && b.turnId === 'turn-2' && b.turnMode === 'turn',
      ),
    ).toBe(true);

    // Pressing 'v' in read-only This turn mode is a safe no-op
    const sidebarFile = Array.from(
      container.querySelectorAll<HTMLButtonElement>('aside button'),
    ).find((b) => b.getAttribute('title') === 'src/turn2.ts');
    expect(sidebarFile).toBeDefined();
    await act(async () => {
      sidebarFile!.click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', cancelable: true }));
    });
    await flushMicrotasks();
    expect(viewedReqs).toHaveLength(0);
  });

  it('Since #N -> now enables commenting, skips refetch and loading flash on state-only SSE updates, and re-fetches on diffEtag change', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'Initial change',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    let streamCount = 0;
    let activeStream: MockSseStream | null = null;
    const turnFilesReqs: TurnFilesRequest[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        streamCount += 1;
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent(
          'snapshot',
          makeSnapshot({ etag: 'etag-s1', diffEtag: 'diff-1', turns: [turn1] }),
        );
        return activeStream.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        turnFilesReqs.push(body);
        return jsonResponse({
          turnId: body.turnId,
          mode: body.mode,
          files: [makeFile({ path: 'src/since.ts', contentHash: `hash-${turnFilesReqs.length}` })],
          totalAdditions: 3,
          totalDeletions: 1,
          isLiveRightSide: body.mode === 'since',
          expiredHead: false,
        } satisfies TurnFilesResponse);
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();
    expect(streamCount).toBe(1);
    expect(turnFilesReqs).toHaveLength(1);
    expect(turnFilesReqs[0].mode).toBe('turn');

    // Toggle to Since #1 -> now
    const sinceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Since #1'),
    )!;
    expect(sinceBtn).toBeDefined();
    await act(async () => {
      sinceBtn.click();
    });
    await flushMicrotasks();

    expect(turnFilesReqs).toHaveLength(2);
    expect(turnFilesReqs[1].mode).toBe('since');
    expect(container.textContent).toContain('Comment on File');
    expect(container.textContent).not.toContain('Loading turn diff');
    expect(streamCount).toBe(1);

    // Push state-only SSE snapshot (new etag, same diffEtag) -> zero turn-files calls and no loading flash
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-s2',
          diffEtag: 'diff-1',
          turns: [turn1],
          comments: [makeComment({ id: 'c-since-1', filePath: 'src/since.ts' })],
        }),
      );
    });
    expect(container.textContent).not.toContain('Loading turn diff');
    await flushMicrotasks();

    expect(streamCount).toBe(1);
    expect(turnFilesReqs).toHaveLength(2);
    expect(container.textContent).not.toContain('Loading turn diff');

    // Push SSE snapshot with new diffEtag -> automatically re-fetches turn-files for 'since' without SSE reconnect
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-s3',
          diffEtag: 'diff-2',
          turns: [turn1],
          comments: [makeComment({ id: 'c-since-1', filePath: 'src/since.ts' })],
        }),
      );
    });
    await flushMicrotasks();

    expect(streamCount).toBe(1);
    expect(turnFilesReqs).toHaveLength(3);
    expect(turnFilesReqs[2].mode).toBe('since');
  });

  it('Since #N -> now falls back to activeRepo and files signature when diffEtag is omitted', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'Fallback check',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    let activeStream: MockSseStream | null = null;
    const turnFilesReqs: TurnFilesRequest[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent('snapshot', makeSnapshot({ etag: 'etag-f1', turns: [turn1] }));
        return activeStream.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        turnFilesReqs.push(body);
        return jsonResponse({
          turnId: body.turnId,
          mode: body.mode,
          files: [makeFile({ path: 'src/a.ts', contentHash: `hash-${turnFilesReqs.length}` })],
          totalAdditions: 1,
          totalDeletions: 0,
          isLiveRightSide: body.mode === 'since',
          expiredHead: false,
        } satisfies TurnFilesResponse);
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();

    const sinceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Since #1'),
    )!;
    await act(async () => {
      sinceBtn.click();
    });
    await flushMicrotasks();
    expect(turnFilesReqs).toHaveLength(2);

    // State-only update without diffEtag -> fallback signature unchanged -> no refetch
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({ etag: 'etag-f2', turns: [turn1], comments: [makeComment()] }),
      );
    });
    await flushMicrotasks();
    expect(turnFilesReqs).toHaveLength(2);

    // File contentHash change without diffEtag -> fallback signature changes -> refetches once
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-f3',
          turns: [turn1],
          files: [makeFile({ path: 'src/a.ts', contentHash: 'hash-updated' })],
        }),
      );
    });
    await flushMicrotasks();
    expect(turnFilesReqs).toHaveLength(3);
    expect(turnFilesReqs[2].mode).toBe('since');
  });

  it('isolates All vs Turns cache keys and gracefully re-selects newest remaining turn if selected turnId disappears', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'Turn one',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    const turn2: TurnSummary = {
      turnId: 'turn-2',
      index: 2,
      conversationId: 'c1',
      prompt: 'Turn two',
      startedAt: '2026-12-29T10:05:00Z',
      endedAt: '2026-12-29T10:06:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    let activeStream: MockSseStream | null = null;
    const diffReqs: FileDiffsBatchRequest[] = [];
    const turnFilesReqs: TurnFilesRequest[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-iso-1',
            files: [makeFile({ path: 'src/shared.ts', contentHash: 'hash-same' })],
            turns: [turn1, turn2],
          }),
        );
        return activeStream.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        turnFilesReqs.push(body);
        return jsonResponse({
          turnId: body.turnId,
          mode: body.mode,
          files: [makeFile({ path: 'src/shared.ts', contentHash: 'hash-same' })],
          totalAdditions: 1,
          totalDeletions: 0,
          isLiveRightSide: false,
          expiredHead: false,
        } satisfies TurnFilesResponse);
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        diffReqs.push(body);
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // All tab key uses baseSha scope
    const allKey = diffReqs[0].files[0].cacheKey!;
    expect(allKey.startsWith('turn:')).toBe(false);

    // Switch to Turns -> selects turn-2 with isolated turn: cache key
    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();

    const turn2Key = diffReqs[1].files[0].cacheKey!;
    expect(turn2Key.startsWith('turn:feat/test:turn-2:turn:')).toBe(true);
    expect(turn2Key).not.toBe(allKey);

    // Switch back to All -> renders All diff from non-colliding cache key (no re-fetch needed)
    const allTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'All',
    )!;
    await act(async () => {
      allTab.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('section[aria-label="src/shared.ts"]')).not.toBeNull();

    // Switch back to Turns, then push SSE where turn-2 disappears -> re-selects turn-1
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-iso-2',
          files: [makeFile({ path: 'src/shared.ts', contentHash: 'hash-same' })],
          turns: [turn1],
        }),
      );
    });
    await flushMicrotasks();

    expect(turnFilesReqs[turnFilesReqs.length - 1].turnId).toBe('turn-1');
    expect(container.textContent).toContain('Turn one');
  });

  it('uses latest activeRepo from SSE when opened without ?repo= on subsequent refreshSnapshot', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1');
    const streams: MockSseStream[] = [];
    const snapshotRepos: Array<string | null | undefined> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        streams.push(s);
        s.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-repo-a',
            repos: [
              {
                name: 'repo-a',
                repoRoot: '/repo-a',
                branch: 'main',
                headSha: 'aaaaaaa111111111111111111111111111111111',
              },
              {
                name: 'repo-b',
                repoRoot: '/repo-b',
                branch: 'main',
                headSha: 'ccccccc333333333333333333333333333333333',
              },
            ],
            activeRepo: {
              name: 'repo-a',
              repoRoot: '/repo-a',
              branch: 'main',
              headSha: 'aaaaaaa111111111111111111111111111111111',
            },
            baseRefInfo: {
              baseRef: 'main',
              baseSha: 'bbbbbbb222222222222222222222222222222222',
              source: 'merge-base',
              availableRefs: ['main', 'develop'],
            },
          }),
        );
        return s.response;
      }
      if (url === '/api/review/base-ref') {
        return jsonResponse({ ok: true });
      }
      if (url === '/api/review/snapshot') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { repoRoot?: string | null };
        snapshotRepos.push(body.repoRoot);
        return jsonResponse(
          makeSnapshot({
            etag: 'etag-repo-b-2',
            activeRepo: {
              name: 'repo-b',
              repoRoot: '/repo-b',
              branch: 'main',
              headSha: 'ccccccc333333333333333333333333333333333',
            },
          }),
        );
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Backend pushes workspace switch to /repo-b over SSE
    await act(async () => {
      streams[0].pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-repo-b',
          repos: [
            {
              name: 'repo-a',
              repoRoot: '/repo-a',
              branch: 'main',
              headSha: 'aaaaaaa111111111111111111111111111111111',
            },
            {
              name: 'repo-b',
              repoRoot: '/repo-b',
              branch: 'main',
              headSha: 'ccccccc333333333333333333333333333333333',
            },
          ],
          activeRepo: {
            name: 'repo-b',
            repoRoot: '/repo-b',
            branch: 'main',
            headSha: 'ccccccc333333333333333333333333333333333',
          },
          baseRefInfo: {
            baseRef: 'main',
            baseSha: 'ddddddd444444444444444444444444444444444',
            source: 'merge-base',
            availableRefs: ['main', 'develop'],
          },
        }),
      );
    });
    await flushMicrotasks();

    // Mutation triggers refreshSnapshot -> must send /repo-b, not stale /repo-a
    await selectBaseRef(container, 'develop');

    expect(snapshotRepos).toEqual(['/repo-b']);
  });

  it('shows base-ref failure only in combobox inline alert without duplicate global banner-error', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent(
          'snapshot',
          makeSnapshot({
            baseRefInfo: {
              baseRef: 'main',
              baseSha: 'bbbbbbb222222222222222222222222222222222',
              source: 'merge-base',
              availableRefs: ['main', 'develop'],
            },
          }),
        );
        return s.response;
      }
      if (url === '/api/review/base-ref') {
        return jsonResponse({ error: 'Unknown git ref or commit: develop' }, 400);
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    await selectBaseRef(container, 'develop');

    expect(container.querySelector('.banner-error')).toBeNull();
    const inlineAlert = container.querySelector('[role="alert"]');
    expect(inlineAlert?.textContent).toContain('Unknown git ref or commit: develop');

    // Closing the popover leaves no lingering global error banner
    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('.banner-error')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('ignores global shortcut p while focus is on open base-ref combobox trigger or clearBtn', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent(
          'snapshot',
          makeSnapshot({
            baseRefInfo: {
              baseRef: 'main',
              baseSha: 'bbbbbbb222222222222222222222222222222222',
              source: 'merge-base',
              availableRefs: ['main', 'develop'],
            },
          }),
        );
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const trigger = container.querySelector('button[aria-label="Base ref"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    // Focus on trigger while popover is open
    trigger.focus();
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
    });
    await flushMicrotasks();
    expect(container.querySelector('[aria-label="Plan artifacts"]')).toBeNull();

    // Type query to show clearBtn, focus clearBtn, press p
    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      nativeSetter?.call(input, 'dev');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const clearBtn = container.querySelector(
      'button[aria-label="Clear search"]',
    ) as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();
    clearBtn.focus();
    await act(async () => {
      clearBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
    });
    await flushMicrotasks();
    expect(container.querySelector('[aria-label="Plan artifacts"]')).toBeNull();
  });

  it('filters auto-collapsed files and prioritizes selectedFile before slicing MAX_EAGER_FILES', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    const files: DiffFileSummary[] = Array.from({ length: 20 }, (_, i) => {
      const path = i < 5 ? `dist/gen-${i}.js` : `src/file-${i}.ts`;
      return makeFile({ path, contentHash: `h-${i}` });
    });
    const batchCalls: string[][] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent('snapshot', makeSnapshot({ files }));
        return s.response;
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        batchCalls.push(body.files.map((f) => f.filePath));
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // All 15 eligible non-collapsed files (indices 5..19) should be requested in 2 batches (5 + 10)
    const allRequested = batchCalls.flat();
    expect(allRequested).toHaveLength(15);
    expect(allRequested.every((p) => !p.startsWith('dist/'))).toBe(true);
    expect(allRequested).toContain('src/file-17.ts');
  });

  it('catches lazy overlay chunk-load rejection with error banner, closes overlay, and allows retry', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    let shouldFail = true;
    vi.doMock('./components/PlanDrawer', () => ({
      // biome-ignore lint/correctness/noComponentHookFactories: test mock component capturing per-test shouldFail flag
      PlanDrawer: ({ open }: { open: boolean }) => {
        if (shouldFail) {
          throw new Error('Chunk load failed');
        }
        return open ? <div data-testid="plan-drawer-ok">Plan Drawer Ready</div> : null;
      },
    }));
    try {
      const { App: FreshApp } = await import('./App');

      window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/review/stream') {
            const s = createMockSseStream(init?.signal);
            s.pushEvent('snapshot', makeSnapshot());
            return s.response;
          }
          if (url === '/api/review/plan-artifact') {
            return jsonResponse({
              name: 'implementation_plan.md',
              content: '# Plan',
            });
          }
          if (url === '/api/review/file-diffs') {
            const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
            return makeBatchDiffResponse(body.files);
          }
          return jsonResponse({}, 404);
        }),
      );

      await act(async () => {
        root.render(<FreshApp />);
      });
      await flushMicrotasks();

      const planBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Plan'),
      );
      expect(planBtn).toBeDefined();

      // First open fails -> caught by LazyOverlayErrorBoundary, closes overlay, shows banner
      await act(async () => {
        planBtn!.click();
      });
      await flushMicrotasks();
      await flushMicrotasks();

      expect(container.textContent).toContain('reload');
      expect(container.querySelector('[data-testid="plan-drawer-ok"]')).toBeNull();

      // Second open retries with fresh lazy() factory and succeeds
      shouldFail = false;
      await act(async () => {
        planBtn!.click();
      });
      await flushMicrotasks();
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="plan-drawer-ok"]')).not.toBeNull();
    } finally {
      vi.doUnmock('./components/PlanDrawer');
      consoleSpy.mockRestore();
    }
  });

  it('clears loadingKeys in the same React commit as patchesByKey on batch arrival', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    let resolveBatch!: (res: Response) => void;
    const batchPromise = new Promise<Response>((resolve) => {
      resolveBatch = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot());
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          return batchPromise;
        }
        return jsonResponse({}, 404);
      }),
    );

    const observedStates: string[] = [];
    const observer = new MutationObserver(() => {
      const text = container.textContent ?? '';
      if (text.includes('Loading diff')) observedStates.push('loading');
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    observedStates.length = 0;

    await act(async () => {
      resolveBatch(
        makeBatchDiffResponse([
          {
            key: getFilePatchKey('bbbbbbb222222222222222222222222222222222', makeFile()),
            filePath: 'src/a.ts',
            status: 'M',
            worktreePath: null,
            cacheKey: getFilePatchKey('bbbbbbb222222222222222222222222222222222', makeFile()),
          },
        ]),
      );
      await Promise.resolve();
    });
    observer.disconnect();

    expect(observedStates).not.toContain('loading');
    expect(container.textContent).not.toContain('Loading diff');
  });
});

describe('App image pipeline, LRU revocation, auth, and sidebar badges', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createdUrls: string[];
  let revokedUrls: string[];
  let urlSeq: number;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    createdUrls = [];
    revokedUrls = [];
    urlSeq = 0;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        urlSeq += 1;
        const url = `blob:test-img-${urlSeq}`;
        createdUrls.push(url);
        return url;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((url: string) => {
        revokedUrls.push(url);
      }),
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  function makeBlobResponse(mime = 'image/png', size = 16): Response {
    const bytes = new Uint8Array(size);
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'X-Blob-Byte-Length': String(size),
      },
    });
  }

  it('eagerly fetches /api/review/file-blob for .png and .svg, passes oldPath/worktreePath, and fetches .svg patch only on Code toggle', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    const blobRequests: Array<Record<string, unknown>> = [];
    const diffRequests: FileDiffsBatchRequest[] = [];

    const pngFile = makeFile({
      path: 'assets/logo.png',
      isBinary: true,
      additions: 0,
      deletions: 0,
    });
    const renamedPng = makeFile({
      path: 'assets/new-banner.png',
      oldPath: 'assets/old-banner.png',
      status: 'R',
      isBinary: true,
      additions: 0,
      deletions: 0,
    });
    const copiedPng = makeFile({
      path: 'assets/copy.png',
      oldPath: 'assets/orig.png',
      status: 'C',
      isBinary: true,
      additions: 0,
      deletions: 0,
    });
    const wtPng = makeFile({
      path: 'assets/wt.png',
      isBinary: true,
      additions: 0,
      deletions: 0,
      worktreePath: '/wt/worker-1',
      workerName: 'worker-1',
    });
    const svgFile = makeFile({
      path: 'assets/icon.svg',
      isBinary: false,
      additions: 2,
      deletions: 1,
    });
    const binFile = makeFile({
      path: 'assets/data.bin',
      isBinary: true,
      additions: 0,
      deletions: 0,
    });
    const tsFile = makeFile({ path: 'src/index.ts', isBinary: false, additions: 4, deletions: 1 });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent(
            'snapshot',
            makeSnapshot({
              files: [pngFile, renamedPng, copiedPng, wtPng, svgFile, binFile, tsFile],
            }),
          );
          return s.response;
        }
        if (url === '/api/review/file-blob') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          blobRequests.push(body);
          const isSvg = String(body.filePath ?? '').endsWith('.svg');
          return makeBlobResponse(isSvg ? 'image/svg+xml' : 'image/png');
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          diffRequests.push(body);
          return makeBatchDiffResponse(body.files);
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Blob fetches happened for .png, renamed .png, copied .png, wt .png, and .svg
    expect(blobRequests.some((r) => r.filePath === 'assets/logo.png')).toBe(true);
    expect(blobRequests.some((r) => r.filePath === 'assets/icon.svg')).toBe(true);
    expect(
      blobRequests.some(
        (r) => r.filePath === 'assets/new-banner.png' && r.oldPath === 'assets/old-banner.png',
      ),
    ).toBe(true);
    expect(
      blobRequests.some((r) => r.filePath === 'assets/copy.png' && r.oldPath === 'assets/orig.png'),
    ).toBe(true);
    expect(
      blobRequests.some((r) => r.filePath === 'assets/wt.png' && r.worktreePath === '/wt/worker-1'),
    ).toBe(true);

    // /api/review/file-diffs was NEVER called for .png or .svg initially
    const requestedDiffPaths = diffRequests.flatMap((r) =>
      r.files.map((f: FileDiffBatchItem) => f.filePath),
    );
    expect(requestedDiffPaths).toContain('src/index.ts');
    expect(requestedDiffPaths).not.toContain('assets/logo.png');
    expect(requestedDiffPaths).not.toContain('assets/icon.svg');

    // Sidebar badges: img for raster, bin for non-image binary, +N/-N for svg and ts
    const sidebar = container.querySelector('aside[aria-label="Review scope and file tree"]')!;
    const sidebarRows = Array.from(sidebar.querySelectorAll('button'));
    const pngRow = sidebarRows.find((el) => el.getAttribute('title')?.includes('assets/logo.png'));
    const binRow = sidebarRows.find((el) => el.getAttribute('title')?.includes('assets/data.bin'));
    const svgRow = sidebarRows.find((el) => el.getAttribute('title')?.includes('assets/icon.svg'));
    const tsRow = sidebarRows.find((el) => el.getAttribute('title')?.includes('src/index.ts'));
    expect(pngRow?.textContent).toContain('img');
    expect(binRow?.textContent).toContain('bin');
    expect(svgRow?.textContent).toContain('+2');
    expect(svgRow?.textContent).toContain('-1');
    expect(tsRow?.textContent).toContain('+4');
    expect(tsRow?.textContent).toContain('-1');

    // Clicking Code on icon.svg triggers /api/review/file-diffs for icon.svg
    const svgCard = container.querySelector('section[aria-label="assets/icon.svg"]')!;
    const codeBtn = Array.from(svgCard.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Code',
    );
    expect(codeBtn).toBeDefined();
    await act(async () => {
      codeBtn!.click();
    });
    await flushMicrotasks();

    const updatedDiffPaths = diffRequests.flatMap((r) =>
      r.files.map((f: FileDiffBatchItem) => f.filePath),
    );
    expect(updatedDiffPaths).toContain('assets/icon.svg');
  });

  it('revokes object URLs on snapshot contentHash change, repo switch, and unmount, and aborts in-flight image fetches', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    let streamRef!: MockSseStream;
    const abortedSignals: AbortSignal[] = [];
    let holdSecondFetch = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          streamRef = createMockSseStream(init?.signal);
          streamRef.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-1',
              files: [makeFile({ path: 'assets/a.png', isBinary: true, contentHash: 'h1' })],
            }),
          );
          return streamRef.response;
        }
        if (url === '/api/review/file-blob') {
          if (holdSecondFetch && init?.signal) {
            abortedSignals.push(init.signal);
            return new Promise<Response>(() => {});
          }
          return makeBlobResponse('image/png');
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(createdUrls.length).toBe(2);
    const firstBatchUrls = [...createdUrls];

    // Snapshot update with changed contentHash revokes old URLs
    holdSecondFetch = true;
    await act(async () => {
      streamRef.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-2',
          files: [makeFile({ path: 'assets/a.png', isBinary: true, contentHash: 'h2' })],
        }),
      );
    });
    await flushMicrotasks();

    for (const url of firstBatchUrls) {
      expect(revokedUrls).toContain(url);
    }

    // Repo switch aborts in-flight image fetches
    holdSecondFetch = false;
    await act(async () => {
      streamRef.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-3',
          activeRepo: {
            name: 'repo2',
            repoRoot: '/repo2',
            branch: 'main',
            headSha: 'ccccccc333333333333333333333333333333333',
          },
          files: [makeFile({ path: 'assets/b.png', isBinary: true, contentHash: 'h3' })],
        }),
      );
    });
    await flushMicrotasks();

    expect(abortedSignals.some((s) => s.aborted)).toBe(true);
    const repo2Urls = createdUrls.slice(2);
    expect(repo2Urls.length).toBe(2);

    // Unmount revokes remaining URLs
    await act(async () => {
      root.unmount();
    });
    for (const url of repo2Urls) {
      expect(revokedUrls).toContain(url);
    }
    // Re-create root so afterEach unmount is safe
    root = createRoot(container);
  });

  it('sets authError when /api/review/file-blob returns 401', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent(
            'snapshot',
            makeSnapshot({
              files: [makeFile({ path: 'assets/logo.png', isBinary: true })],
            }),
          );
          return s.response;
        }
        if (url === '/api/review/file-blob') {
          return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'Invalid token' } }, 401);
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('401');
  });

  it('cancels in-flight image fetches on baseSha change (same repoRoot) and revokes late-resolving stale URLs', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    let streamRef!: MockSseStream;
    const base1Signals: AbortSignal[] = [];
    const base1Deferreds: Array<ReturnType<typeof deferred<Response>>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          streamRef = createMockSseStream(init?.signal);
          streamRef.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-b1',
              baseRefInfo: {
                baseRef: 'main',
                baseSha: '1111111111111111111111111111111111111111',
                source: 'merge-base',
                availableRefs: ['main'],
              },
              files: [makeFile({ path: 'assets/a.png', isBinary: true, contentHash: 'h1' })],
            }),
          );
          return streamRef.response;
        }
        if (url === '/api/review/file-blob') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { baseSha?: string };
          if (body.baseSha === '1111111111111111111111111111111111111111') {
            if (init?.signal) base1Signals.push(init.signal);
            const d = deferred<Response>();
            base1Deferreds.push(d);
            return d.promise;
          }
          return makeBlobResponse('image/png');
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(base1Deferreds.length).toBe(2);
    expect(base1Signals.every((s) => !s.aborted)).toBe(true);

    // Same repoRoot, new baseSha -> must abort in-flight fetches for base1
    await act(async () => {
      streamRef.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-b2',
          baseRefInfo: {
            baseRef: 'main',
            baseSha: '2222222222222222222222222222222222222222',
            source: 'merge-base',
            availableRefs: ['main'],
          },
          files: [makeFile({ path: 'assets/a.png', isBinary: true, contentHash: 'h1' })],
        }),
      );
    });
    await flushMicrotasks();

    expect(base1Signals.every((s) => s.aborted)).toBe(true);
    const urlsBeforeStaleResolve = [...createdUrls];
    expect(urlsBeforeStaleResolve.length).toBe(2);

    // Resolve stale base1 fetches late -> any URL created for stale result must be revoked,
    // and the rendered img srcs must remain the base2 URLs.
    await act(async () => {
      for (const d of base1Deferreds) {
        d.resolve(makeBlobResponse('image/png'));
      }
    });
    await flushMicrotasks();

    const imgs = Array.from(container.querySelectorAll('img'));
    const srcs = imgs.map((img) => img.getAttribute('src'));
    for (const base2Url of urlsBeforeStaleResolve) {
      expect(srcs).toContain(base2Url);
      expect(revokedUrls).not.toContain(base2Url);
    }
    for (const url of createdUrls) {
      if (!urlsBeforeStaleResolve.includes(url)) {
        expect(revokedUrls).toContain(url);
      }
    }
  });

  it('does not lose or leak a newly loaded active image when completion interleaves with applySnapshot', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    let streamRef!: MockSseStream;
    const imgADeferreds: Array<ReturnType<typeof deferred<Response>>> = [];
    const blobCalls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          streamRef = createMockSseStream(init?.signal);
          streamRef.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-1',
              files: [makeFile({ path: 'assets/a.png', isBinary: true, contentHash: 'ha' })],
            }),
          );
          return streamRef.response;
        }
        if (url === '/api/review/file-blob') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { filePath?: string };
          blobCalls.push(body.filePath ?? '');
          if (body.filePath === 'assets/a.png') {
            const d = deferred<Response>();
            imgADeferreds.push(d);
            return d.promise;
          }
          return makeBlobResponse('image/png');
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(imgADeferreds.length).toBe(2);

    // Resolve assets/a.png and push a snapshot adding assets/b.png (keeping assets/a.png active)
    // in the same act() turn before passive effects flush.
    await act(async () => {
      for (const d of imgADeferreds) {
        d.resolve(makeBlobResponse('image/png'));
      }
      await Promise.resolve();
      await Promise.resolve();
      streamRef.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-2',
          files: [
            makeFile({ path: 'assets/a.png', isBinary: true, contentHash: 'ha' }),
            makeFile({ path: 'assets/b.png', isBinary: true, contentHash: 'hb' }),
          ],
        }),
      );
    });
    await flushMicrotasks();

    // assets/a.png should NOT have been re-fetched (was kept in imagesByKeyRef) and its URLs not revoked
    const aFetches = blobCalls.filter((p) => p === 'assets/a.png');
    expect(aFetches.length).toBe(2);
    expect(revokedUrls.length).toBe(0);
    const imgCardA = container.querySelector('section[aria-label="assets/a.png"]');
    expect(imgCardA?.querySelectorAll('img').length).toBeGreaterThan(0);
  });

  it('on 401 in drainImageQueue sets authError, revokes cached image URLs, and stops draining queued requests', async () => {
    window.history.replaceState({}, '', '/review/?token=t&conversationId=c1&repo=%2Frepo');
    let streamRef!: MockSseStream;
    let should401 = false;
    const blobCalls: string[] = [];

    const filesBatch1 = [makeFile({ path: 'assets/ok.png', isBinary: true, contentHash: 'ok-1' })];
    const filesBatch2 = [
      makeFile({ path: 'assets/ok.png', isBinary: true, contentHash: 'ok-1' }),
      makeFile({ path: 'assets/f1.png', isBinary: true, contentHash: 'h1' }),
      makeFile({ path: 'assets/f2.png', isBinary: true, contentHash: 'h2' }),
      makeFile({ path: 'assets/f3.png', isBinary: true, contentHash: 'h3' }),
      makeFile({ path: 'assets/f4.png', isBinary: true, contentHash: 'h4' }),
      makeFile({ path: 'assets/f5.png', isBinary: true, contentHash: 'h5' }),
      makeFile({ path: 'assets/f6.png', isBinary: true, contentHash: 'h6' }),
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          streamRef = createMockSseStream(init?.signal);
          streamRef.pushEvent('snapshot', makeSnapshot({ etag: 'etag-1', files: filesBatch1 }));
          return streamRef.response;
        }
        if (url === '/api/review/file-blob') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { filePath?: string };
          blobCalls.push(body.filePath ?? '');
          if (should401) {
            return jsonResponse({ error: 'Unauthorized' }, 401);
          }
          return makeBlobResponse('image/png');
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // First image succeeded and created 2 object URLs
    expect(createdUrls.length).toBe(2);
    const cachedUrls = [...createdUrls];
    blobCalls.length = 0;

    // Now enqueue 6 more images (exceeding MAX_CONCURRENT_IMAGE_LOADS=4) and return 401
    should401 = true;
    await act(async () => {
      streamRef.pushEvent('snapshot', makeSnapshot({ etag: 'etag-2', files: filesBatch2 }));
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('401');
    for (const url of cachedUrls) {
      expect(revokedUrls).toContain(url);
    }
    // f5 and f6 were queued behind MAX_CONCURRENT_IMAGE_LOADS=4 and must NOT be fetched after 401
    expect(blobCalls).not.toContain('assets/f5.png');
    expect(blobCalls).not.toContain('assets/f6.png');
  });
});

function setNativeTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('App SSE diff memoization & stable callbacks', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    fileDiffRenderSpy.mockClear();
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/?conversationId=c1&repo=/repo');
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetAuthTokenForTests();
  });

  it('keeps <FileDiff> re-renders at O(1) across 15 mounted files on SSE no-op, viewed toggle, and single-file comment pushes', async () => {
    const files: DiffFileSummary[] = Array.from({ length: 15 }, (_, idx) =>
      makeFile({
        path: `src/file-${idx}.ts`,
        contentHash: `hash-${idx}`,
      }),
    );

    let stream!: MockSseStream;
    let fileDiffFetchCount = 0;
    const fileDiffCardRenderSpy = vi.spyOn(imageFilesLib, 'isToggleableSvgFile');
    const eagerLoadScanSpy = vi.spyOn(autoCollapseLib, 'shouldUseLazyLoading');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          stream = createMockSseStream(init?.signal);
          stream.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-init',
              files,
            }),
          );
          return stream.response;
        }
        if (url === '/api/review/file-diffs') {
          fileDiffFetchCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks(24);

    // All 15 <FileDiff> components should now be mounted with loaded patches.
    expect(container.querySelectorAll('[data-testid="mock-file-diff"]').length).toBe(15);
    const initialDiffFetches = fileDiffFetchCount;
    expect(initialDiffFetches).toBeGreaterThan(0);

    // 1. No-op SSE push (fresh JSON snapshot object, unchanged files/viewed/comments) -> 0 / 15 re-renders
    fileDiffRenderSpy.mockClear();
    fileDiffCardRenderSpy.mockClear();
    eagerLoadScanSpy.mockClear();
    await act(async () => {
      stream.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-noop',
          files: files.map((f) => ({ ...f })),
        }),
      );
    });
    await flushMicrotasks();
    expect(fileDiffRenderSpy.mock.calls.length).toBe(0);
    expect(fileDiffCardRenderSpy.mock.calls.length).toBe(0);
    expect(eagerLoadScanSpy.mock.calls.length).toBe(0);
    expect(fileDiffFetchCount).toBe(initialDiffFetches);

    // 2. Single-file viewed toggle SSE push -> 0 / 15 <FileDiff> re-renders (only 1 FileDiffCard header updates)
    const viewedEntry = {
      shaOrHash: 'hash-0',
      viewedAt: '2026-12-25T00:00:00Z',
    };
    fileDiffRenderSpy.mockClear();
    fileDiffCardRenderSpy.mockClear();
    eagerLoadScanSpy.mockClear();
    await act(async () => {
      stream.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-viewed',
          files: files.map((f) => ({ ...f })),
          viewed: { 'src/file-0.ts': viewedEntry },
        }),
      );
    });
    await flushMicrotasks();
    expect(
      (
        container.querySelector(
          'section[aria-label="src/file-0.ts"] input[type="checkbox"]',
        ) as HTMLInputElement | null
      )?.checked,
    ).toBe(true);
    expect(fileDiffRenderSpy.mock.calls.length).toBe(0);
    expect(fileDiffCardRenderSpy.mock.calls.length).toBe(1);
    expect(eagerLoadScanSpy.mock.calls.length).toBe(0);
    expect(fileDiffFetchCount).toBe(initialDiffFetches);

    // 3. Single-file inline comment added SSE push -> 1 / 15 <FileDiff> re-render (only src/file-3.ts)
    const comment1 = makeComment({
      id: 'c-inline-1',
      filePath: 'src/file-3.ts',
      side: 'additions',
      lineNumber: 1,
      quote: 'const a = 1;',
      body: 'Initial inline comment',
    });
    fileDiffRenderSpy.mockClear();
    fileDiffCardRenderSpy.mockClear();
    eagerLoadScanSpy.mockClear();
    await act(async () => {
      stream.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-comment-add',
          files: files.map((f) => ({ ...f })),
          viewed: { 'src/file-0.ts': viewedEntry },
          comments: [comment1],
        }),
      );
    });
    await flushMicrotasks();
    expect(fileDiffRenderSpy.mock.calls.length).toBe(1);
    expect(fileDiffCardRenderSpy.mock.calls.length).toBe(1);
    expect(eagerLoadScanSpy.mock.calls.length).toBe(0);
    expect(
      (fileDiffRenderSpy.mock.calls[0]?.[0] as { fileDiff?: { name?: string } })?.fileDiff?.name,
    ).toBe('src/file-3.ts');

    // 4. Single-file inline comment edited SSE push -> 1 / 15 <FileDiff> re-render
    fileDiffRenderSpy.mockClear();
    fileDiffCardRenderSpy.mockClear();
    eagerLoadScanSpy.mockClear();
    await act(async () => {
      stream.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-comment-edit',
          files: files.map((f) => ({ ...f })),
          viewed: { 'src/file-0.ts': viewedEntry },
          comments: [{ ...comment1, body: 'Edited inline comment' }],
        }),
      );
    });
    await flushMicrotasks();
    expect(fileDiffRenderSpy.mock.calls.length).toBe(1);
    expect(fileDiffCardRenderSpy.mock.calls.length).toBe(1);
    expect(eagerLoadScanSpy.mock.calls.length).toBe(0);
    expect(
      (fileDiffRenderSpy.mock.calls[0]?.[0] as { fileDiff?: { name?: string } })?.fileDiff?.name,
    ).toBe('src/file-3.ts');

    // 5. Single-file inline comment deleted SSE push -> 1 / 15 <FileDiff> re-render
    fileDiffRenderSpy.mockClear();
    fileDiffCardRenderSpy.mockClear();
    eagerLoadScanSpy.mockClear();
    await act(async () => {
      stream.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-comment-delete',
          files: files.map((f) => ({ ...f })),
          viewed: { 'src/file-0.ts': viewedEntry },
          comments: [],
        }),
      );
    });
    await flushMicrotasks();
    expect(fileDiffRenderSpy.mock.calls.length).toBe(1);
    expect(fileDiffCardRenderSpy.mock.calls.length).toBe(1);
    expect(eagerLoadScanSpy.mock.calls.length).toBe(0);
    expect(
      (fileDiffRenderSpy.mock.calls[0]?.[0] as { fileDiff?: { name?: string } })?.fileDiff?.name,
    ).toBe('src/file-3.ts');
  });

  it('directs viewed and comment API mutations to the newly active repoRoot and branch after repo switch and branch change', async () => {
    const repoA = {
      name: 'repo-a',
      repoRoot: '/repo-a',
      branch: 'feat/alpha',
      headSha: 'aaaaaaa111111111111111111111111111111111',
    };
    const repoB = {
      name: 'repo-b',
      repoRoot: '/repo-b',
      branch: 'feat/beta',
      headSha: 'bbbbbbb222222222222222222222222222222222',
    };
    const repoBUpdatedBranch = {
      ...repoB,
      branch: 'feat/beta-v2',
    };

    const streams: MockSseStream[] = [];
    const viewedPayloads: Array<{
      repoRoot: string;
      branch: string;
      filePath: string;
      viewed: boolean;
    }> = [];
    const addCommentPayloads: Array<{
      repoRoot: string;
      branch: string;
      filePath: string;
      body: string;
    }> = [];

    window.history.replaceState({}, '', '/?conversationId=c1&repo=/repo-a');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const reqBody = JSON.parse(String(init?.body ?? '{}')) as ReviewStreamRequest;
          const s = createMockSseStream(init?.signal);
          streams.push(s);
          const isRepoB = reqBody.repoRoot === '/repo-b';
          s.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: isRepoB ? 'etag-b1' : 'etag-a1',
              repos: [repoA, repoB],
              activeRepo: isRepoB ? repoB : repoA,
              files: [
                makeFile({
                  path: isRepoB ? 'src/b.ts' : 'src/a.ts',
                  contentHash: isRepoB ? 'hash-b' : 'hash-a',
                }),
              ],
            }),
          );
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/viewed') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            repoRoot: string;
            branch: string;
            filePath: string;
            shaOrHash: string;
            viewed: boolean;
          };
          viewedPayloads.push({
            repoRoot: body.repoRoot,
            branch: body.branch,
            filePath: body.filePath,
            viewed: body.viewed,
          });
          return jsonResponse({
            viewed: body.viewed
              ? {
                  [body.filePath]: {
                    shaOrHash: body.shaOrHash,
                    viewedAt: '2026-12-25T00:00:00Z',
                  },
                }
              : {},
          });
        }
        if (url === '/api/review/comments/add') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            repoRoot: string;
            branch: string;
            filePath: string;
            body: string;
          };
          addCommentPayloads.push({
            repoRoot: body.repoRoot,
            branch: body.branch,
            filePath: body.filePath,
            body: body.body,
          });
          return jsonResponse({
            comment: makeComment({
              id: `c-${addCommentPayloads.length}`,
              filePath: body.filePath,
              body: body.body,
            }),
          });
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Switch repository to /repo-b via TopBar repo selector
    const repoSelect = container.querySelector(
      'select[aria-label="Repository"]',
    ) as HTMLSelectElement | null;
    expect(repoSelect).not.toBeNull();
    await act(async () => {
      repoSelect!.value = '/repo-b';
      repoSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushMicrotasks();

    // Toggle viewed on src/b.ts -> must target /repo-b and feat/beta
    const viewedCheckbox = container.querySelector(
      'section[aria-label="src/b.ts"] input[type="checkbox"]',
    ) as HTMLInputElement | null;
    expect(viewedCheckbox).not.toBeNull();
    await act(async () => {
      viewedCheckbox!.click();
    });
    await flushMicrotasks();

    expect(viewedPayloads).toEqual([
      {
        repoRoot: '/repo-b',
        branch: 'feat/beta',
        filePath: 'src/b.ts',
        viewed: true,
      },
    ]);

    // Push a branch change over SSE on /repo-b (feat/beta -> feat/beta-v2)
    const activeStream = streams[streams.length - 1];
    await act(async () => {
      activeStream.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-b2',
          repos: [repoA, repoBUpdatedBranch],
          activeRepo: repoBUpdatedBranch,
          files: [makeFile({ path: 'src/b.ts', contentHash: 'hash-b' })],
          viewed: {
            'src/b.ts': {
              shaOrHash: 'hash-b',
              viewedAt: '2026-12-25T00:00:00Z',
            },
          },
        }),
      );
    });
    await flushMicrotasks();

    // Add a file-level comment on src/b.ts -> must target /repo-b and feat/beta-v2
    const commentBtn = Array.from(
      container.querySelectorAll('section[aria-label="src/b.ts"] button'),
    ).find((b) => b.textContent?.trim() === 'Comment on File') as HTMLButtonElement | undefined;
    expect(commentBtn).toBeDefined();
    await act(async () => {
      commentBtn!.click();
    });
    const textarea = container.querySelector(
      'section[aria-label="src/b.ts"] textarea',
    ) as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    await act(async () => {
      setNativeTextareaValue(textarea!, 'Comment on updated branch');
    });
    const submitBtn = Array.from(
      container.querySelectorAll('section[aria-label="src/b.ts"] button'),
    ).find((b) => b.textContent?.trim() === 'Add file comment') as HTMLButtonElement | undefined;
    expect(submitBtn).toBeDefined();
    await act(async () => {
      submitBtn!.click();
    });
    await flushMicrotasks();

    expect(addCommentPayloads).toEqual([
      {
        repoRoot: '/repo-b',
        branch: 'feat/beta-v2',
        filePath: 'src/b.ts',
        body: 'Comment on updated branch',
      },
    ]);
  });

  it('supports adding, editing, resolving, and deleting inline comments without stale closures', async () => {
    const addCalls: Array<{ repoRoot: string; branch: string; body: string }> = [];
    const updateCalls: Array<{
      repoRoot: string;
      branch: string;
      id: string;
      body?: string;
      resolved?: boolean;
    }> = [];
    const deleteCalls: Array<{ repoRoot: string; branch: string; id: string }> = [];

    let storedComment: ReviewComment | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-c1',
              files: [makeFile({ path: 'src/a.ts', contentHash: 'hash-a' })],
              comments: [],
            }),
          );
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/comments/add') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            repoRoot: string;
            branch: string;
            filePath: string;
            side: 'additions' | 'deletions';
            lineNumber: number;
            body: string;
          };
          addCalls.push({ repoRoot: body.repoRoot, branch: body.branch, body: body.body });
          storedComment = makeComment({
            id: 'c-life-1',
            filePath: body.filePath,
            side: body.side,
            lineNumber: body.lineNumber,
            quote: 'const a = 1;',
            body: body.body,
            resolved: false,
          });
          return jsonResponse({ comment: storedComment });
        }
        if (url === '/api/review/comments/update') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            repoRoot: string;
            branch: string;
            id: string;
            body?: string;
            resolved?: boolean;
          };
          updateCalls.push(body);
          storedComment = {
            ...(storedComment ?? makeComment({ id: body.id })),
            ...(body.body !== undefined ? { body: body.body } : {}),
            ...(body.resolved !== undefined ? { resolved: body.resolved } : {}),
          };
          return jsonResponse({ comment: storedComment });
        }
        if (url === '/api/review/comments/delete') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            repoRoot: string;
            branch: string;
            id: string;
          };
          deleteCalls.push(body);
          storedComment = null;
          return jsonResponse({ deleted: true });
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Trigger inline line selection via FileDiff options.onLineSelectionEnd
    const lastRenderProps = fileDiffRenderSpy.mock.calls[
      fileDiffRenderSpy.mock.calls.length - 1
    ]?.[0] as {
      options?: {
        onLineSelectionEnd?: (range: {
          side: 'additions' | 'deletions';
          start: number;
          end: number;
        }) => void;
      };
    };
    expect(lastRenderProps?.options?.onLineSelectionEnd).toBeTypeOf('function');

    await act(async () => {
      lastRenderProps.options!.onLineSelectionEnd!({
        side: 'additions',
        start: 1,
        end: 1,
      });
    });

    // Submit inline comment
    const composerTextarea = container.querySelector(
      '[data-testid="mock-line-annotation"] textarea',
    ) as HTMLTextAreaElement | null;
    expect(composerTextarea).not.toBeNull();
    await act(async () => {
      setNativeTextareaValue(composerTextarea!, 'First inline note');
    });
    const addBtn = Array.from(
      container.querySelectorAll('[data-testid="mock-line-annotation"] button'),
    ).find((b) => b.textContent?.trim() === 'Add comment') as HTMLButtonElement | undefined;
    expect(addBtn).toBeDefined();
    await act(async () => {
      addBtn!.click();
    });
    await flushMicrotasks();

    expect(addCalls).toEqual([
      { repoRoot: '/repo', branch: 'feat/test', body: 'First inline note' },
    ]);
    expect(container.textContent).toContain('First inline note');

    // Edit inline comment
    const editBtn = Array.from(
      container.querySelectorAll('[data-testid="mock-line-annotation"] button'),
    ).find((b) => b.textContent?.trim() === 'Edit') as HTMLButtonElement | undefined;
    expect(editBtn).toBeDefined();
    await act(async () => {
      editBtn!.click();
    });
    const editTextarea = container.querySelector(
      'textarea[aria-label="Edit comment"]',
    ) as HTMLTextAreaElement | null;
    expect(editTextarea).not.toBeNull();
    await act(async () => {
      setNativeTextareaValue(editTextarea!, 'Updated inline note');
    });
    const saveBtn = Array.from(
      container.querySelectorAll('[data-testid="mock-line-annotation"] button'),
    ).find((b) => b.textContent?.trim() === 'Save') as HTMLButtonElement | undefined;
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
    });
    await flushMicrotasks();

    expect(updateCalls[0]).toEqual({
      repoRoot: '/repo',
      branch: 'feat/test',
      id: 'c-life-1',
      body: 'Updated inline note',
    });
    expect(container.textContent).toContain('Updated inline note');

    // Resolve inline comment
    const resolveBtn = Array.from(
      container.querySelectorAll('[data-testid="mock-line-annotation"] button'),
    ).find((b) => b.textContent?.trim() === 'Resolve') as HTMLButtonElement | undefined;
    expect(resolveBtn).toBeDefined();
    await act(async () => {
      resolveBtn!.click();
    });
    await flushMicrotasks();

    expect(updateCalls[1]).toEqual({
      repoRoot: '/repo',
      branch: 'feat/test',
      id: 'c-life-1',
      resolved: true,
    });
    expect(container.textContent).toContain('Resolved');

    // Delete inline comment
    const deleteBtn = Array.from(
      container.querySelectorAll('[data-testid="mock-line-annotation"] button'),
    ).find((b) => b.textContent?.trim() === 'Delete') as HTMLButtonElement | undefined;
    expect(deleteBtn).toBeDefined();
    await act(async () => {
      deleteBtn!.click();
    });
    const confirmBtn = Array.from(
      container.querySelectorAll('[data-testid="mock-line-annotation"] button'),
    ).find((b) => b.textContent?.trim() === 'Confirm') as HTMLButtonElement | undefined;
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
    await flushMicrotasks();

    expect(deleteCalls).toEqual([{ repoRoot: '/repo', branch: 'feat/test', id: 'c-life-1' }]);
    expect(container.textContent).not.toContain('Updated inline note');
  });

  it('blocks [, ], and v global shortcuts while PlanDrawer is open and updates Plan button aria-expanded', async () => {
    const files = [
      makeFile({ path: 'src/a.ts', contentHash: 'hash-a' }),
      makeFile({ path: 'src/b.ts', contentHash: 'hash-b' }),
    ];
    const snapshot = makeSnapshot({ files });
    const viewedRequests: Array<{ filePath: string; viewed: boolean }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/review/stream')) {
        const s = createMockSseStream(init?.signal);
        s.pushEvent('snapshot', snapshot);
        return s.response;
      }
      if (url.includes('/api/review/file-diffs')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      if (url.includes('/api/review/plan')) {
        return jsonResponse({ name: 'implementation_plan.md', content: '# Plan\n\nDetails' });
      }
      if (url.includes('/api/review/viewed')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          filePath: string;
          viewed: boolean;
        };
        viewedRequests.push(body);
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const planBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Plan',
    )!;
    expect(planBtn.getAttribute('aria-expanded')).toBe('false');

    // Open PlanDrawer via Plan button.
    await import('./components/PlanDrawer');
    planBtn.focus();
    await act(async () => {
      planBtn.click();
    });
    await flushMicrotasks(25);

    expect(planBtn.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[role="dialog"][aria-label="Plan artifacts"]')).not.toBeNull();

    // Press ], [, and v while PlanDrawer is open — background selection and viewed state must not change.
    const sidebar = container.querySelector('aside[aria-label="Review scope and file tree"]')!;
    const getSelectedFileTitle = () =>
      sidebar
        .querySelector<HTMLButtonElement>('button[aria-current="true"]')
        ?.getAttribute('title');
    const initialSelected = getSelectedFileTitle();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', cancelable: true }));
    });
    await flushMicrotasks();

    expect(getSelectedFileTitle()).toBe(initialSelected);
    expect(viewedRequests).toHaveLength(0);

    // Escape closes PlanDrawer and restores focus to Plan button.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    await flushMicrotasks();

    expect(container.querySelector('[role="dialog"][aria-label="Plan artifacts"]')).toBeNull();
    expect(planBtn.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(planBtn);
  });

  it('Since #N -> now keeps commenting enabled while disabling viewed checkboxes in sidebar & DiffWorkspace and v shortcut', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'Edit for since viewed test',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    const viewedReqs: Array<{ filePath: string; viewed: boolean }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent('snapshot', makeSnapshot({ etag: 'etag-sv-1', turns: [turn1] }));
        return s.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        return jsonResponse({
          turnId: body.turnId,
          mode: body.mode,
          files: [makeFile({ path: 'src/since.ts', contentHash: 'turn-pair-hash' })],
          totalAdditions: 4,
          totalDeletions: 2,
          isLiveRightSide: body.mode === 'since',
          expiredHead: false,
        } satisfies TurnFilesResponse);
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      if (url === '/api/review/viewed') {
        viewedReqs.push(
          JSON.parse(String(init?.body ?? '{}')) as { filePath: string; viewed: boolean },
        );
        return jsonResponse({ viewed: {} });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();

    const sinceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Since #1'),
    )!;
    await act(async () => {
      sinceBtn.click();
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Comment on File');
    expect(container.querySelectorAll('aside input[type="checkbox"]')).toHaveLength(0);
    const fileCard = container.querySelector('section[aria-label="src/since.ts"]')!;
    expect(fileCard.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

    // Select file and press 'v' — must NOT send /api/review/viewed in Turns -> Since mode
    const sidebarFile = Array.from(
      container.querySelectorAll<HTMLButtonElement>('aside button'),
    ).find((b) => b.getAttribute('title') === 'src/since.ts')!;
    await act(async () => {
      sidebarFile.click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', cancelable: true }));
    });
    await flushMicrotasks();
    expect(viewedReqs).toHaveLength(0);
  });

  it('resets turnFilesState, caches, and turnStatsById on SSE branch switch with identical baseSha', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'Turn one',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    const sameBaseSha = '1111111111111111111111111111111111111111';
    let activeStream: MockSseStream | null = null;
    const turnFilesReqs: TurnFilesRequest[] = [];
    const diffReqs: FileDiffsBatchRequest[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-branch-a',
            activeRepo: {
              name: 'repo',
              repoRoot: '/repo',
              branch: 'feat-a',
              headSha: '2222222222222222222222222222222222222222',
            },
            baseRefInfo: {
              baseRef: 'main',
              baseSha: sameBaseSha,
              source: 'merge-base',
              availableRefs: ['main'],
            },
            turns: [turn1],
          }),
        );
        return activeStream.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        turnFilesReqs.push(body);
        if (body.branch === 'feat-a') {
          return jsonResponse({
            turnId: body.turnId,
            mode: body.mode,
            files: [makeFile({ path: 'src/shared.ts', contentHash: 'h-same' })],
            totalAdditions: 7,
            totalDeletions: 3,
            isLiveRightSide: false,
            expiredHead: false,
          } satisfies TurnFilesResponse);
        }
        return jsonResponse({
          turnId: body.turnId,
          mode: body.mode,
          files: [makeFile({ path: 'src/shared.ts', contentHash: 'h-same' })],
          totalAdditions: 1,
          totalDeletions: 0,
          isLiveRightSide: false,
          expiredHead: false,
        } satisfies TurnFilesResponse);
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        diffReqs.push(body);
        const diffs: Record<string, FileDiffResponse> = {};
        for (const f of body.files) {
          const marker = body.branch === 'feat-a' ? 'BRANCH_A_LINE' : 'BRANCH_B_LINE';
          diffs[f.key] = {
            path: f.filePath,
            worktreePath: f.worktreePath ?? null,
            patch: `diff --git a/${f.filePath} b/${f.filePath}\n--- a/${f.filePath}\n+++ b/${f.filePath}\n@@ -1 +1 @@\n-old\n+${marker}\n`,
            isBinary: false,
            truncated: false,
          };
        }
        return jsonResponse({ diffs });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();

    expect(turnFilesReqs.some((r) => r.branch === 'feat-a')).toBe(true);
    expect(container.textContent).toContain('+7');
    expect(container.textContent).toContain('-3');
    const featADiffReq = diffReqs.find((r) => r.branch === 'feat-a')!;
    expect(featADiffReq.files[0].cacheKey?.startsWith('turn:feat-a:turn-1:turn:')).toBe(true);

    // Switch branch via SSE keeping identical baseSha
    await act(async () => {
      activeStream!.pushEvent(
        'snapshot',
        makeSnapshot({
          etag: 'etag-branch-b',
          activeRepo: {
            name: 'repo',
            repoRoot: '/repo',
            branch: 'feat-b',
            headSha: '3333333333333333333333333333333333333333',
          },
          baseRefInfo: {
            baseRef: 'main',
            baseSha: sameBaseSha,
            source: 'merge-base',
            availableRefs: ['main'],
          },
          turns: [turn1],
        }),
      );
    });
    await flushMicrotasks();

    expect(turnFilesReqs.some((r) => r.branch === 'feat-b')).toBe(true);
    const featBDiffReq = diffReqs.find((r) => r.branch === 'feat-b')!;
    expect(featBDiffReq).toBeDefined();
    expect(featBDiffReq.files[0].cacheKey?.startsWith('turn:feat-b:turn-1:turn:')).toBe(true);
    expect(container.textContent).not.toContain('BRANCH_A_LINE');
    // Cached feat-a stats (+7/-3) must be cleared and replaced by feat-b (+1/-0)
    const turnSidebar = container.querySelector('aside')!;
    expect(turnSidebar.textContent).toContain('+1');
    expect(turnSidebar.textContent).not.toContain('+7');
  });

  it('treats clicking already-active Pivot tab, Turn card, and mode button as no-ops without aborting in-flight diffs', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'Turn one',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    const signals: AbortSignal[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        const s = createMockSseStream(init?.signal);
        s.pushEvent('snapshot', makeSnapshot({ etag: 'etag-noop', turns: [turn1] }));
        return s.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        return jsonResponse({
          turnId: body.turnId,
          mode: body.mode,
          files: [makeFile({ path: 'src/a.ts', contentHash: 'h-a' })],
          totalAdditions: 2,
          totalDeletions: 1,
          isLiveRightSide: false,
          expiredHead: false,
        } satisfies TurnFilesResponse);
      }
      if (url === '/api/review/file-diffs') {
        if (init?.signal) signals.push(init.signal);
        // Keep promise pending to observe whether clicks abort it
        return new Promise<Response>(() => {});
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();

    expect(signals.length).toBeGreaterThanOrEqual(2);
    const activeTurnSignal = signals[signals.length - 1];
    expect(activeTurnSignal.aborted).toBe(false);

    // Clicking already-active Turns tab, active turn card, and active 'This turn' mode button
    const turnCardBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('aside button[aria-pressed="true"]'),
    )[0]!;
    const thisTurnBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'This turn',
    )!;

    await act(async () => {
      turnsTab.click();
      turnCardBtn.click();
      thisTurnBtn.click();
    });
    await flushMicrotasks();

    expect(activeTurnSignal.aborted).toBe(false);
  });

  it('auto-selects newest visible turn when SSE delivers a turn while on empty Turns tab or when showing no-edit turns', async () => {
    const turn1: TurnSummary = {
      turnId: 'turn-1',
      index: 1,
      conversationId: 'c1',
      prompt: 'Arriving turn',
      startedAt: '2026-12-29T10:00:00Z',
      endedAt: '2026-12-29T10:01:00Z',
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      changedFileCount: 1,
      hasImages: false,
    };
    let activeStream: MockSseStream | null = null;
    const turnFilesReqs: TurnFilesRequest[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/review/stream') {
        activeStream = createMockSseStream(init?.signal);
        activeStream.pushEvent('snapshot', makeSnapshot({ etag: 'etag-empty-1', turns: [] }));
        return activeStream.response;
      }
      if (url === '/api/review/turn-files') {
        const body = JSON.parse(String(init?.body ?? '{}')) as TurnFilesRequest;
        turnFilesReqs.push(body);
        return jsonResponse({
          turnId: body.turnId,
          mode: body.mode,
          files: [makeFile({ path: 'src/arrived.ts', contentHash: 'h-arrived' })],
          totalAdditions: 5,
          totalDeletions: 2,
          isLiveRightSide: false,
          expiredHead: false,
        } satisfies TurnFilesResponse);
      }
      if (url === '/api/review/file-diffs') {
        const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
        return makeBatchDiffResponse(body.files);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    const turnsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'Turns',
    )!;
    await act(async () => {
      turnsTab.click();
    });
    await flushMicrotasks();
    expect(turnFilesReqs).toHaveLength(0);

    // Push SSE delivering turn-1 while staying on empty Turns tab
    await act(async () => {
      activeStream!.pushEvent('snapshot', makeSnapshot({ etag: 'etag-empty-2', turns: [turn1] }));
    });
    await flushMicrotasks();

    expect(turnFilesReqs).toHaveLength(1);
    expect(turnFilesReqs[0].turnId).toBe('turn-1');
    expect(container.textContent).toContain('Arriving turn');
    // Cached turn stats appear in both turn header and turn sidebar card
    expect(container.querySelector('aside')!.textContent).toContain('+5');
    expect(container.querySelector('aside')!.textContent).toContain('-2');
    expect(container.querySelector('section[aria-label="Turn details"]')!.textContent).toContain(
      '+5',
    );
    expect(container.querySelector('section[aria-label="Turn details"]')!.textContent).toContain(
      '-2',
    );
  });

  describe('Triage loop, cascade delete, context files & Send Review parity', () => {
    it('approves a proposed finding via triageComment and updates TopBar Send Review badge from 0 to 1, and forwards source+severity on bulkTriageComments', async () => {
      const triageBodies: unknown[] = [];
      const bulkBodies: unknown[] = [];
      const proposed = makeComment({
        id: 'c-prop-1',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'AI proposed bug',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'software-review',
        severity: 'critical',
      });
      const proposed2 = makeComment({
        id: 'c-prop-2',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'AI proposed nit',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'blast-radius',
        severity: 'note',
      });

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments: [proposed, proposed2] }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/comments/triage') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            id: string;
            action: string;
          };
          triageBodies.push(body);
          return jsonResponse({
            comment: { ...proposed, triageStatus: 'approved' },
          });
        }
        if (url === '/api/review/comments/triage-bulk') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            action: string;
            source?: string;
            severity?: string;
          };
          bulkBodies.push(body);
          return jsonResponse({
            updatedCount: 1,
            comments: [{ ...proposed2, triageStatus: 'dismissed' }],
          });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const sendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Send Review'),
      )!;
      // Proposed findings are NOT counted in Send Review badge (no badge or 0)
      expect(sendBtn.textContent?.trim()).toBe('Send Review');

      // Click Approve on c-prop-1
      const propCard = container.querySelector('[data-comment-id="c-prop-1"]')!;
      const approveBtn = Array.from(propCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Approve',
      )!;
      await act(async () => {
        approveBtn.click();
      });
      await flushMicrotasks();

      expect(triageBodies).toHaveLength(1);
      expect(triageBodies[0]).toMatchObject({ id: 'c-prop-1', action: 'approve' });
      expect(sendBtn.textContent).toContain('1');

      // Filter triage bar by source = blast-radius and severity = note, then Dismiss All
      const triageBar = container.querySelector('[aria-label="AI findings triage"]')!;
      const sourceSelect = triageBar.querySelector<HTMLSelectElement>(
        'select[aria-label="Filter by source"]',
      )!;
      const severitySelect = triageBar.querySelector<HTMLSelectElement>(
        'select[aria-label="Filter by severity"]',
      )!;
      await act(async () => {
        sourceSelect.value = 'blast-radius';
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
        severitySelect.value = 'note';
        severitySelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const dismissAllBtn = Array.from(
        triageBar.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Dismiss All'))!;
      await act(async () => {
        dismissAllBtn.click();
      });
      await flushMicrotasks();

      expect(bulkBodies).toHaveLength(1);
      expect(bulkBodies[0]).toMatchObject({
        action: 'dismiss',
        source: 'blast-radius',
        severity: 'note',
      });
    });

    it('cascade-removes linked parentId replies optimistically on handleDeleteComment', async () => {
      const parent = makeComment({
        id: 'c-parent',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Parent comment',
      });
      const reply = makeComment({
        id: 'c-child',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Child agent reply',
        author: 'agent',
        parentId: 'c-parent',
      });
      const deleteDef = deferred<Response>();

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments: [parent, reply] }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/comments/delete') {
          return deleteDef.promise;
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      expect(container.textContent).toContain('Parent comment');
      expect(container.textContent).toContain('Child agent reply');

      const parentCard = container.querySelector('[data-comment-id="c-parent"]')!;
      const delBtn = Array.from(parentCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Delete',
      )!;
      await act(async () => {
        delBtn.click();
      });
      const confirmBtn = Array.from(parentCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Confirm',
      )!;
      await act(async () => {
        confirmBtn.click();
      });
      await flushMicrotasks(4);

      // Optimistically removed BEFORE server responds
      expect(container.textContent).not.toContain('Parent comment');
      expect(container.textContent).not.toContain('Child agent reply');

      await act(async () => {
        deleteDef.resolve(jsonResponse({ ok: true }));
      });
      await flushMicrotasks();
    });

    it('lazy-loads context file with error retry, syncs showDismissed between DiffWorkspace and ScopeSidebar, and passes diffFilePaths to SendReviewModal', async () => {
      let contextCalls = 0;
      const contextFiles = [
        { path: 'src/caller.ts', exists: true, isBinary: false, sizeBytes: 120 },
        { path: 'src/dismissed.ts', exists: true, isBinary: false, sizeBytes: 90 },
      ];
      const comments = [
        makeComment({
          id: 'c-ctx-approved',
          filePath: 'src/caller.ts',
          lineNumber: 1,
          quote: 'run();',
          body: 'Approved outside-diff finding',
          author: 'agent',
          triageStatus: 'approved',
          source: 'blast-radius',
          severity: 'warning',
        }),
        makeComment({
          id: 'c-ctx-dismissed',
          filePath: 'src/dismissed.ts',
          lineNumber: 1,
          quote: 'skip();',
          body: 'Dismissed outside-diff finding',
          author: 'agent',
          triageStatus: 'dismissed',
          source: 'blast-radius',
        }),
      ];

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments, contextFiles }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/context-file') {
          contextCalls += 1;
          if (contextCalls === 1) {
            return jsonResponse({ error: 'Temporary read failure' }, 500);
          }
          return jsonResponse({
            path: 'src/caller.ts',
            contents: 'run();\n',
            sizeBytes: 7,
            isBinary: false,
            truncated: false,
            missing: false,
          });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      // Off-screen context file does NOT eagerly fetch on mount
      expect(contextCalls).toBe(0);

      // Selecting src/caller.ts in the sidebar triggers its load (fails on first attempt -> shows Retry)
      const callerSidebarBtn = container.querySelector<HTMLButtonElement>(
        'aside button[title="src/caller.ts"]',
      )!;
      expect(callerSidebarBtn).not.toBeNull();
      await act(async () => {
        callerSidebarBtn.click();
      });
      await flushMicrotasks();

      expect(contextCalls).toBe(1);
      expect(container.textContent).toContain('Temporary read failure');
      const retryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Retry',
      )!;
      await act(async () => {
        retryBtn.click();
      });
      await flushMicrotasks();
      expect(contextCalls).toBe(2);
      expect(container.querySelector('[data-testid="mock-pierre-file"]')).not.toBeNull();

      // Dismissed context file hidden in both sidebar and workspace initially
      expect(container.querySelector('aside button[title="src/dismissed.ts"]')).toBeNull();
      expect(container.querySelector('[data-context-file="src/dismissed.ts"]')).toBeNull();

      // Toggle Show dismissed in triage bar -> updates BOTH DiffWorkspace and ScopeSidebar
      const showDismissedBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Show dismissed'))!;
      await act(async () => {
        showDismissedBtn.click();
      });
      await flushMicrotasks();

      expect(container.querySelector('aside button[title="src/dismissed.ts"]')).not.toBeNull();
      expect(container.querySelector('[data-context-file="src/dismissed.ts"]')).not.toBeNull();

      // Open SendReviewModal -> verifies diffFilePaths marks outside-diff approved comment
      await import('./components/SendReviewModal');
      const sendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Send Review'),
      )!;
      await act(async () => {
        sendBtn.click();
      });
      await flushMicrotasks(25);

      expect(container.textContent).toContain('src/caller.ts:1 (additions) (outside diff)');
    });

    it('restores comment and surfaces actionError on failed deleteComment or triageComment(dismiss), and sets authError on 401', async () => {
      const target = makeComment({
        id: 'c-del-fail',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Will fail to delete',
      });
      const proposed = makeComment({
        id: 'c-dismiss-fail',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Will fail to dismiss',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'software-review',
      });
      let failStatus = 500;
      const deleteDef = deferred<Response>();
      const triageDef = deferred<Response>();

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments: [target, proposed] }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/comments/delete') {
          return deleteDef.promise;
        }
        if (url === '/api/review/comments/triage') {
          return triageDef.promise;
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      // Trigger delete failure -> comment disappears optimistically, then restores + shows alert
      const delCard = container.querySelector('[data-comment-id="c-del-fail"]')!;
      const delBtn = Array.from(delCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Delete',
      )!;
      await act(async () => {
        delBtn.click();
      });
      const confirmBtn = Array.from(delCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Confirm',
      )!;
      await act(async () => {
        confirmBtn.click();
      });
      await flushMicrotasks(4);
      expect(container.textContent).not.toContain('Will fail to delete');

      await act(async () => {
        deleteDef.resolve(jsonResponse({ error: 'Delete exploded' }, failStatus));
      });
      await flushMicrotasks();

      expect(container.textContent).toContain('Will fail to delete');
      expect(container.querySelector('.banner-error[role="alert"]')?.textContent).toContain(
        'Delete exploded',
      );

      // Dismiss the error banner before triggering triage dismiss failure
      await act(async () => {
        (
          container.querySelector('button[aria-label="Dismiss error"]') as HTMLButtonElement
        ).click();
      });

      // Trigger triage('dismiss') 401 -> restores comment + triggers authError screen
      const propCard = container.querySelector('[data-comment-id="c-dismiss-fail"]')!;
      const dismissBtn = Array.from(propCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Dismiss',
      )!;
      await act(async () => {
        dismissBtn.click();
      });
      await flushMicrotasks(4);
      expect(container.textContent).not.toContain('Will fail to dismiss');

      failStatus = 401;
      await act(async () => {
        triageDef.resolve(jsonResponse({ error: 'Token expired' }, failStatus));
      });
      await flushMicrotasks();

      expect(container.querySelector('.status-card[role="alert"]')?.textContent).toContain('401');
    });

    it('does not inject old-repo comments into newly active repo when failing delete/triage/bulkTriage resolves after repo switch', async () => {
      let activeStream: MockSseStream | null = null;
      const oldDelete = deferred<Response>();
      const oldTriage = deferred<Response>();
      const oldBulk = deferred<Response>();

      const oldComment = makeComment({
        id: 'c-old-del',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Old repo delete target',
      });
      const oldProposed = makeComment({
        id: 'c-old-prop',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Old repo proposed target',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'software-review',
      });
      const newComment = makeComment({
        id: 'c-new',
        filePath: 'src/b.ts',
        lineNumber: 0,
        body: 'New repo comment',
      });

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          activeStream = createMockSseStream(init?.signal);
          activeStream.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-repo-1',
              comments: [oldComment, oldProposed],
            }),
          );
          return activeStream.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/comments/delete') {
          return oldDelete.promise;
        }
        if (url === '/api/review/comments/triage') {
          return oldTriage.promise;
        }
        if (url === '/api/review/comments/triage-bulk') {
          return oldBulk.promise;
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      // Start delete, triage, and bulkTriage while on /repo
      const delCard = container.querySelector('[data-comment-id="c-old-del"]')!;
      await act(async () => {
        Array.from(delCard.querySelectorAll<HTMLButtonElement>('button'))
          .find((b) => b.textContent?.trim() === 'Delete')!
          .click();
      });
      await act(async () => {
        Array.from(delCard.querySelectorAll<HTMLButtonElement>('button'))
          .find((b) => b.textContent?.trim() === 'Confirm')!
          .click();
      });

      const propCard = container.querySelector('[data-comment-id="c-old-prop"]')!;
      await act(async () => {
        Array.from(propCard.querySelectorAll<HTMLButtonElement>('button'))
          .find((b) => b.textContent?.trim() === 'Approve')!
          .click();
      });

      // Switch active repo via SSE before those 3 requests reject
      await act(async () => {
        activeStream!.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-repo-2',
            activeRepo: {
              name: 'repo-2',
              repoRoot: '/repo-2',
              branch: 'main',
              headSha: 'ccccccc333333333333333333333333333333333',
            },
            files: [makeFile({ path: 'src/b.ts', contentHash: 'hash-b' })],
            comments: [newComment],
          }),
        );
      });
      await flushMicrotasks();

      expect(container.textContent).toContain('New repo comment');
      expect(container.textContent).not.toContain('Old repo delete target');
      expect(container.textContent).not.toContain('Old repo proposed target');

      // Reject old requests
      await act(async () => {
        oldDelete.resolve(jsonResponse({ error: 'Old delete failed' }, 500));
        oldTriage.resolve(jsonResponse({ error: 'Old triage failed' }, 500));
        oldBulk.resolve(jsonResponse({ error: 'Old bulk failed' }, 500));
      });
      await flushMicrotasks();

      // Must NOT leak old-repo comments into /repo-2
      expect(container.textContent).toContain('New repo comment');
      expect(container.textContent).not.toContain('Old repo delete target');
      expect(container.textContent).not.toContain('Old repo proposed target');
    });

    it('rolls back unconfirmed optimistic bulkTriageComments items when server returns fewer updated comments', async () => {
      const p1 = makeComment({
        id: 'c-bulk-1',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Bulk finding 1',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'software-review',
        severity: 'warning',
      });
      const p2 = makeComment({
        id: 'c-bulk-2',
        filePath: 'src/a.ts',
        lineNumber: 0,
        body: 'Bulk finding 2',
        author: 'agent',
        triageStatus: 'proposed',
        source: 'software-review',
        severity: 'warning',
      });

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments: [p1, p2] }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/comments/triage-bulk') {
          // Server confirms 0 updated comments (e.g., stale state on disk)
          return jsonResponse({ updatedCount: 0, comments: [] });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const triageBar = container.querySelector('[aria-label="AI findings triage"]')!;
      const approveAllBtn = Array.from(
        triageBar.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Approve All'))!;
      await act(async () => {
        approveAllBtn.click();
      });
      await flushMicrotasks();

      // Both items must be rolled back to proposed (Send Review badge stays empty)
      const sendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Send Review'),
      )!;
      expect(sendBtn.textContent?.trim()).toBe('Send Review');
      expect(container.querySelector('[aria-label="AI findings triage"]')?.textContent).toContain(
        '2 proposed',
      );
    });

    it('invalidates cached contextFilesByPath entries when baseSha or context file metadata changes', async () => {
      let activeStream: MockSseStream | null = null;
      let contextCalls = 0;
      const comment = makeComment({
        id: 'c-ctx-inv',
        filePath: 'src/caller.ts',
        lineNumber: 1,
        quote: 'run();',
        body: 'Outside diff finding',
        author: 'agent',
        triageStatus: 'approved',
        source: 'blast-radius',
      });

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          activeStream = createMockSseStream(init?.signal);
          activeStream.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-ctx-1',
              comments: [comment],
              contextFiles: [
                { path: 'src/caller.ts', exists: true, isBinary: false, sizeBytes: 100 },
              ],
            }),
          );
          return activeStream.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/context-file') {
          contextCalls += 1;
          return jsonResponse({
            path: 'src/caller.ts',
            contents: `run(); // v${contextCalls}\n`,
            sizeBytes: contextCalls === 1 ? 100 : 120,
            isBinary: false,
            truncated: false,
            missing: false,
          });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();
      expect(contextCalls).toBe(0);

      // Select src/caller.ts to load it
      const callerSidebarBtn = container.querySelector<HTMLButtonElement>(
        'aside button[title="src/caller.ts"]',
      )!;
      await act(async () => {
        callerSidebarBtn.click();
      });
      await flushMicrotasks();
      expect(contextCalls).toBe(1);

      // Change sizeBytes in snapshot metadata -> should invalidate cache and re-fetch
      await act(async () => {
        activeStream!.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-ctx-2',
            comments: [comment],
            contextFiles: [
              { path: 'src/caller.ts', exists: true, isBinary: false, sizeBytes: 120 },
            ],
          }),
        );
      });
      await flushMicrotasks();
      expect(contextCalls).toBe(2);

      // Change baseSha with identical contextFiles metadata -> should also invalidate cache and re-fetch
      await act(async () => {
        activeStream!.pushEvent(
          'snapshot',
          makeSnapshot({
            etag: 'etag-ctx-3',
            baseRefInfo: {
              baseRef: 'main',
              baseSha: 'ddddddd444444444444444444444444444444444',
              source: 'merge-base',
              availableRefs: ['main'],
            },
            comments: [comment],
            contextFiles: [
              { path: 'src/caller.ts', exists: true, isBinary: false, sizeBytes: 120 },
            ],
          }),
        );
      });
      await flushMicrotasks();
      expect(contextCalls).toBe(3);
    });

    it('renders dismissible version-skew reload banner when uiBuildId changes, stays dismissed for same build, and re-opens on newer build', async () => {
      let activeStream: MockSseStream | null = null;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          activeStream = createMockSseStream(init?.signal);
          activeStream.pushEvent(
            'snapshot',
            makeSnapshot({ etag: 'etag-ui-1', uiBuildId: 'build-v1' }),
          );
          return activeStream.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      expect(container.textContent).not.toContain('Review Board was updated');

      // Subsequent snapshot with a different non-null uiBuildId -> shows reload banner
      await act(async () => {
        activeStream!.pushEvent(
          'snapshot',
          makeSnapshot({ etag: 'etag-ui-2', uiBuildId: 'build-v2' }),
        );
      });
      await flushMicrotasks();

      expect(container.textContent).toContain('Review Board was updated');
      const banner = container.querySelector('.banner-notice[role="status"]')!;
      expect(banner).not.toBeNull();
      const reloadBtn = Array.from(banner.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Reload',
      );
      expect(reloadBtn).toBeDefined();

      // Dismiss hides banner and keeps it hidden for subsequent snapshots with build-v2
      const dismissBtn = banner.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss update notice"]',
      )!;
      expect(dismissBtn).not.toBeNull();
      await act(async () => {
        dismissBtn.click();
      });
      await flushMicrotasks();
      expect(container.textContent).not.toContain('Review Board was updated');

      await act(async () => {
        activeStream!.pushEvent(
          'snapshot',
          makeSnapshot({ etag: 'etag-ui-3', uiBuildId: 'build-v2' }),
        );
      });
      await flushMicrotasks();
      expect(container.textContent).not.toContain('Review Board was updated');

      // Even newer uiBuildId re-opens the banner
      await act(async () => {
        activeStream!.pushEvent(
          'snapshot',
          makeSnapshot({ etag: 'etag-ui-4', uiBuildId: 'build-v3' }),
        );
      });
      await flushMicrotasks();
      expect(container.textContent).toContain('Review Board was updated');
    });

    it('bounds context-file concurrency, prioritizes selected off-screen card, aborts on repo/branch/baseSha change, and enforces LRU cap', async () => {
      const originalIO = globalThis.IntersectionObserver;
      const observers: Array<{
        callback: IntersectionObserverCallback;
        options?: IntersectionObserverInit;
        observed: Set<Element>;
      }> = [];
      class MockIO {
        callback: IntersectionObserverCallback;
        options?: IntersectionObserverInit;
        observed = new Set<Element>();
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.callback = callback;
          this.options = options;
          observers.push(this);
        }
        observe(el: Element) {
          this.observed.add(el);
        }
        unobserve(el: Element) {
          this.observed.delete(el);
        }
        disconnect() {
          this.observed.clear();
        }
        takeRecords(): IntersectionObserverEntry[] {
          return [];
        }
      }
      globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

      const rafQueue: FrameRequestCallback[] = [];
      const rafSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation((cb: FrameRequestCallback) => {
          rafQueue.push(cb);
          return rafQueue.length;
        });
      const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      try {
        let activeStream: MockSseStream | null = null;
        const contextFiles = Array.from({ length: 22 }, (_, i) => ({
          path: `src/ctx-${i}.ts`,
          exists: true,
          isBinary: false,
          sizeBytes: 32,
        }));
        const comments = contextFiles.map((cf, i) =>
          makeComment({
            id: `c-ctx-${i}`,
            filePath: cf.path,
            lineNumber: 1,
            quote: `fn${i}();`,
            body: `Finding ${i}`,
          }),
        );

        let inFlight = 0;
        let peakInFlight = 0;
        const startedOrder: string[] = [];
        const signalsByPath = new Map<string, AbortSignal[]>();
        const deferredByPath = new Map<
          string,
          { resolve: (res: Response) => void; reject: (err: unknown) => void }
        >();
        let holdContextRequests = true;

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/review/stream') {
            activeStream = createMockSseStream(init?.signal);
            activeStream.pushEvent(
              'snapshot',
              makeSnapshot({ etag: 'etag-q-1', comments, contextFiles }),
            );
            return activeStream.response;
          }
          if (url === '/api/review/file-diffs') {
            const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
            return makeBatchDiffResponse(body.files);
          }
          if (url === '/api/review/context-file') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { filePath: string };
            startedOrder.push(body.filePath);
            if (init?.signal) {
              const list = signalsByPath.get(body.filePath) ?? [];
              list.push(init.signal);
              signalsByPath.set(body.filePath, list);
            }
            if (!holdContextRequests) {
              return jsonResponse({
                path: body.filePath,
                contents: `// ${body.filePath}\n`,
                sizeBytes: 32,
                isBinary: false,
                truncated: false,
                missing: false,
              });
            }
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            return new Promise<Response>((resolve, reject) => {
              const cleanup = () => {
                inFlight -= 1;
              };
              init?.signal?.addEventListener('abort', () => {
                cleanup();
                reject(new DOMException('Aborted', 'AbortError'));
              });
              deferredByPath.set(body.filePath, {
                resolve: (res) => {
                  cleanup();
                  resolve(res);
                },
                reject: (err) => {
                  cleanup();
                  reject(err);
                },
              });
            });
          }
          return jsonResponse({}, 404);
        });
        vi.stubGlobal('fetch', fetchMock);

        await act(async () => {
          root.render(<App />);
        });
        await flushMicrotasks();

        // 22 off-screen context files fire 0 requests on mount
        expect(startedOrder).toEqual([]);

        const loaderObserver = observers.find((o) => o.options?.rootMargin === '300px 0px')!;
        expect(loaderObserver).toBeDefined();

        // Make 6 cards visible at once -> concurrency capped at 3
        const visibleCards = Array.from(
          { length: 6 },
          (_, i) => container.querySelector(`[data-context-file="src/ctx-${i}.ts"]`)!,
        );
        await act(async () => {
          loaderObserver.callback(
            visibleCards.map(
              (target) => ({ isIntersecting: true, target }) as IntersectionObserverEntry,
            ),
            loaderObserver as unknown as IntersectionObserver,
          );
          while (rafQueue.length > 0) {
            rafQueue.shift()!(0);
          }
        });
        await flushMicrotasks();

        expect(startedOrder).toEqual(['src/ctx-0.ts', 'src/ctx-1.ts', 'src/ctx-2.ts']);
        expect(peakInFlight).toBe(3);

        // Clicking off-screen src/ctx-18.ts in sidebar prioritizes it ahead of queued ctx-3..5
        const sidebarBtn18 = container.querySelector<HTMLButtonElement>(
          'aside button[title="src/ctx-18.ts"]',
        )!;
        await act(async () => {
          sidebarBtn18.click();
        });
        await flushMicrotasks();

        // Complete ctx-0 -> ctx-18 dispatches next (ahead of ctx-3)
        await act(async () => {
          deferredByPath.get('src/ctx-0.ts')!.resolve(
            jsonResponse({
              path: 'src/ctx-0.ts',
              contents: '// ctx-0\n',
              sizeBytes: 32,
              isBinary: false,
              truncated: false,
              missing: false,
            }),
          );
        });
        await flushMicrotasks();
        expect(startedOrder).toEqual([
          'src/ctx-0.ts',
          'src/ctx-1.ts',
          'src/ctx-2.ts',
          'src/ctx-18.ts',
        ]);
        expect(peakInFlight).toBe(3);

        // Base SHA change aborts all active in-flight context requests and clears queue
        const sig1 = signalsByPath.get('src/ctx-1.ts')![0];
        const sig2 = signalsByPath.get('src/ctx-2.ts')![0];
        const sig18 = signalsByPath.get('src/ctx-18.ts')![0];
        expect(sig1.aborted).toBe(false);
        expect(sig2.aborted).toBe(false);
        expect(sig18.aborted).toBe(false);

        holdContextRequests = false;
        await act(async () => {
          activeStream!.pushEvent(
            'snapshot',
            makeSnapshot({
              etag: 'etag-q-2',
              baseRefInfo: {
                baseRef: 'main',
                baseSha: 'eeeeeee555555555555555555555555555555555',
                source: 'merge-base',
                availableRefs: ['main'],
              },
              comments,
              contextFiles,
            }),
          );
        });
        await flushMicrotasks();

        expect(sig1.aborted).toBe(true);
        expect(sig2.aborted).toBe(true);
        expect(sig18.aborted).toBe(true);

        // Load all 22 context files sequentially (> 20 LRU cap); active ctx-18 stays cached while oldest non-active (ctx-0) is evicted
        startedOrder.length = 0;
        for (let i = 0; i < 22; i += 1) {
          const card = container.querySelector(`[data-context-file="src/ctx-${i}.ts"]`)!;
          await act(async () => {
            loaderObserver.callback(
              [{ isIntersecting: true, target: card } as IntersectionObserverEntry],
              loaderObserver as unknown as IntersectionObserver,
            );
            while (rafQueue.length > 0) {
              rafQueue.shift()!(0);
            }
          });
          await flushMicrotasks();
        }

        // ctx-0 should have been evicted (> 20 entries) so re-entering viewport re-fetches it
        startedOrder.length = 0;
        const card0 = container.querySelector('[data-context-file="src/ctx-0.ts"]')!;
        await act(async () => {
          loaderObserver.callback(
            [{ isIntersecting: true, target: card0 } as IntersectionObserverEntry],
            loaderObserver as unknown as IntersectionObserver,
          );
          while (rafQueue.length > 0) {
            rafQueue.shift()!(0);
          }
        });
        await flushMicrotasks();
        expect(startedOrder).toEqual(['src/ctx-0.ts']);
      } finally {
        rafSpy.mockRestore();
        cancelRafSpy.mockRestore();
        globalThis.IntersectionObserver = originalIO;
      }
    });
  });

  describe('Comment navigation, preferences & configurable dispatch', () => {
    const mockModelsResponse = {
      models: [
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      ],
      tiers: [
        { id: 'pro', label: 'Pro (tier)' },
        { id: 'flash', label: 'Flash (tier)' },
        { id: 'flash_lite', label: 'Flash Lite (tier)' },
      ],
      source: 'cli' as const,
      cachedAt: '2026-12-30T00:00:00Z',
      error: null,
    };

    const defaultPrefs: {
      version: 1;
      dispatch: {
        plan: { model: string | null; target: 'current' | 'new' };
        quickFix: { model: string | null; target: 'current' | 'new' };
      };
      navigation: { autoAdvanceTriage: boolean };
    } = {
      version: 1,
      dispatch: {
        plan: { model: null, target: 'current' },
        quickFix: { model: null, target: 'current' },
      },
      navigation: { autoAdvanceTriage: true },
    };

    it('fetches preferences and models on mount and updates preferences via SettingsPopover', async () => {
      let currentPrefs = structuredClone(defaultPrefs);
      const updateBodies: unknown[] = [];
      let modelsCalls = 0;

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot());
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') {
          return jsonResponse(currentPrefs);
        }
        if (url === '/api/review/models') {
          modelsCalls += 1;
          return jsonResponse(mockModelsResponse);
        }
        if (url === '/api/review/preferences/update') {
          const patch = JSON.parse(String(init?.body ?? '{}')) as {
            dispatch?: { plan?: Partial<{ model: string | null; target: 'current' | 'new' }> };
            navigation?: { autoAdvanceTriage?: boolean };
          };
          updateBodies.push(patch);
          currentPrefs = {
            ...currentPrefs,
            dispatch: {
              ...currentPrefs.dispatch,
              plan: { ...currentPrefs.dispatch.plan, ...(patch.dispatch?.plan ?? {}) },
            },
            navigation: {
              ...currentPrefs.navigation,
              ...(patch.navigation ?? {}),
            },
          };
          return jsonResponse(currentPrefs);
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledWith(
        '/api/review/preferences',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(modelsCalls).toBe(1);

      const settingsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      );
      expect(settingsBtn).not.toBeNull();
      await act(async () => {
        settingsBtn!.click();
      });
      await flushMicrotasks();

      const planModelSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Plan Follow-up (/plan) default model"]',
      );
      expect(planModelSelect).not.toBeNull();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(planModelSelect!, 'gemini-4-neon-high');
        planModelSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flushMicrotasks();

      expect(updateBodies).toEqual([{ dispatch: { plan: { model: 'gemini-4-neon-high' } } }]);
      expect(planModelSelect!.value).toBe('gemini-4-neon-high');
    });

    it('supports global n/N wrap-around shortcuts and blocks them inside inputs, modals, Plan drawer, and open popovers', async () => {
      const comments = [
        makeComment({
          id: 'c-1',
          filePath: '',
          lineNumber: 0,
          body: 'General one',
          triageStatus: 'proposed',
        }),
        makeComment({
          id: 'c-2',
          filePath: '',
          lineNumber: 0,
          body: 'General two',
          triageStatus: 'proposed',
        }),
      ];

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const getCounter = () =>
        container
          .querySelector('button[aria-label="Previous comment (N)"] + span')
          ?.textContent?.trim() ?? '';

      // Press n -> jumps to c-1 (1 / 2)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
      });
      await flushMicrotasks();
      expect(getCounter()).toBe('1 / 2');
      expect(container.querySelector('[aria-live="polite"]')?.textContent?.trim()).toBe(
        'Comment 1 of 2: General, proposed',
      );
      expect(
        container.querySelector('[data-comment-id="c-1"]')?.getAttribute('data-highlighted'),
      ).toBe('true');

      // Press n -> jumps to c-2 (2 / 2)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
      });
      await flushMicrotasks();
      expect(getCounter()).toBe('2 / 2');

      // Press n -> wraps to c-1 (1 / 2)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
      });
      await flushMicrotasks();
      expect(getCounter()).toBe('1 / 2');

      // Press N (Shift+n) -> wraps back to c-2 (2 / 2)
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'N', shiftKey: true, bubbles: true }),
        );
      });
      await flushMicrotasks();
      expect(getCounter()).toBe('2 / 2');

      // Blocked inside an editable input
      const input = document.createElement('input');
      document.body.appendChild(input);
      try {
        await act(async () => {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
        });
        await flushMicrotasks();
        expect(getCounter()).toBe('2 / 2');
      } finally {
        input.remove();
      }

      // Blocked when a popover has data-combobox-open="true"
      const settingsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      );
      await act(async () => {
        settingsBtn!.click();
      });
      await flushMicrotasks();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
      });
      await flushMicrotasks();
      expect(getCounter()).toBe('2 / 2');

      // Close settings popover
      await act(async () => {
        settingsBtn!.click();
      });
      await flushMicrotasks();

      // Highlight timer auto-clears after 1800ms
      await act(async () => {
        vi.advanceTimersByTime(1900);
      });
      await flushMicrotasks();
      expect(
        container.querySelector('[data-comment-id="c-2"]')?.getAttribute('data-highlighted'),
      ).toBeNull();
    });

    it('auto-advances to the next proposed finding on approve when enabled and stays put when disabled', async () => {
      const comments = [
        makeComment({
          id: 'p-1',
          filePath: '',
          lineNumber: 0,
          body: 'Proposed one',
          triageStatus: 'proposed',
        }),
        makeComment({
          id: 'p-2',
          filePath: '',
          lineNumber: 0,
          body: 'Proposed two',
          triageStatus: 'proposed',
        }),
      ];

      let prefs = structuredClone(defaultPrefs);
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(prefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        if (url === '/api/review/comments/triage') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id: string; action: string };
          const found = comments.find((c) => c.id === body.id)!;
          return jsonResponse({
            comment: {
              ...found,
              triageStatus: body.action === 'approve' ? 'approved' : 'dismissed',
            },
          });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      // 1) autoAdvanceTriage: true
      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      // Jump to p-1 to expand the General comments panel
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
      });
      await flushMicrotasks();

      const p1Card = container.querySelector('[data-comment-id="p-1"]')!;
      expect(p1Card).not.toBeNull();
      const approveBtn = Array.from(p1Card.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Approve',
      );
      expect(approveBtn).toBeDefined();
      await act(async () => {
        approveBtn!.click();
      });
      await flushMicrotasks();

      expect(
        container.querySelector('[data-comment-id="p-2"]')?.getAttribute('data-highlighted'),
      ).toBe('true');

      // 2) autoAdvanceTriage: false
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      prefs = { ...defaultPrefs, navigation: { autoAdvanceTriage: false } };

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      // Jump to p-1 to expand the General comments panel
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
      });
      await flushMicrotasks();

      const p1Card2 = container.querySelector('[data-comment-id="p-1"]')!;
      expect(p1Card2).not.toBeNull();
      const approveBtn2 = Array.from(p1Card2.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Approve',
      );
      await act(async () => {
        approveBtn2!.click();
      });
      await flushMicrotasks();

      expect(
        container.querySelector('[data-comment-id="p-2"]')?.getAttribute('data-highlighted'),
      ).toBeNull();
    });

    it('saves action defaults and forwards model/target from SendReviewModal to /api/review/rounds/send', async () => {
      const comments = [makeComment({ id: 'c-send', body: 'Send me' })];
      const updateBodies: unknown[] = [];
      let sendBody: Record<string, unknown> | null = null;
      let currentPrefs = structuredClone(defaultPrefs);

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(currentPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        if (url === '/api/review/preferences/update') {
          const patch = JSON.parse(String(init?.body ?? '{}')) as {
            dispatch?: {
              quickFix?: Partial<{ model: string | null; target: 'current' | 'new' }>;
            };
          };
          updateBodies.push(patch);
          currentPrefs = {
            ...currentPrefs,
            dispatch: {
              ...currentPrefs.dispatch,
              quickFix: {
                ...currentPrefs.dispatch.quickFix,
                ...(patch.dispatch?.quickFix ?? {}),
              },
            },
          };
          return jsonResponse(currentPrefs);
        }
        if (url === '/api/review/rounds/send') {
          sendBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return jsonResponse({
            round: {
              roundId: 'round-7',
              index: 7,
              createdAt: '2026-12-30T00:00:00Z',
              mode: 'quick-fix',
              preReviewSha: 'aaaaaaa111111111111111111111111111111111',
              postReviewSha: null,
              reportedShas: [],
              status: 'open',
              exportMdPath: '/tmp/round-7.md',
              exportJsonPath: '/tmp/round-7.json',
              model: 'pro',
              target: 'new',
            },
            markdown: '# Round 7',
            dispatched: true,
            targetConversationId: '11111111-2222-4333-8444-555555555555',
          } satisfies SendReviewRoundResponse);
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const openSendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Send Review'),
      );
      await import('./components/SendReviewModal');
      await act(async () => {
        openSendBtn!.click();
      });
      await flushMicrotasks(25);

      const modelSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
      expect(modelSelect).not.toBeNull();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(modelSelect!, 'pro');
        modelSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flushMicrotasks();

      const newChatBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'New chat',
      );
      expect(newChatBtn).toBeDefined();
      await act(async () => {
        newChatBtn!.click();
      });
      await flushMicrotasks();

      const saveDefaultBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.trim() === 'Save as default');
      expect(saveDefaultBtn).toBeDefined();
      await act(async () => {
        saveDefaultBtn!.click();
      });
      await flushMicrotasks();

      expect(updateBodies).toEqual([{ dispatch: { quickFix: { model: 'pro', target: 'new' } } }]);

      const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Send Quick Fix',
      );
      expect(submitBtn).toBeDefined();
      await act(async () => {
        submitBtn!.click();
      });
      await flushMicrotasks();

      expect(sendBody).toMatchObject({
        mode: 'quick-fix',
        model: 'pro',
        target: 'new',
      });
      expect(container.textContent).toContain('round-7');
      expect(container.textContent).toContain('quick-fix');
      expect(container.textContent).toContain('pro');
      expect(container.textContent).toContain('new chat');
    });

    it('blocks global shortcuts p, ], [, and v when [data-combobox-open="true"] is present', async () => {
      const files = [makeFile({ path: 'src/a.ts' }), makeFile({ path: 'src/b.ts' })];
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ files }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        if (url === '/api/review/viewed') return jsonResponse({ viewed: {} });
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const settingsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      );
      expect(settingsBtn).not.toBeNull();
      await act(async () => {
        settingsBtn!.click();
      });
      await flushMicrotasks();

      expect(document.querySelector('[data-combobox-open="true"]')).not.toBeNull();

      const viewedCallsBefore = fetchMock.mock.calls.filter(
        ([u]) => String(u) === '/api/review/viewed',
      ).length;

      for (const key of ['p', ']', '[', 'v']) {
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        });
      }
      await flushMicrotasks();

      // Plan drawer should not have opened.
      expect(container.querySelector('[role="dialog"][aria-label*="Plan"]')).toBeNull();
      // Active file should still be the first file (src/a.ts), not switched by ]/[.
      const selectedFileBtn = container.querySelector('[aria-current="true"]');
      expect(selectedFileBtn?.textContent ?? '').not.toContain('src/b.ts');
      // Viewed endpoint should not have been called by 'v'.
      const viewedCallsAfter = fetchMock.mock.calls.filter(
        ([u]) => String(u) === '/api/review/viewed',
      ).length;
      expect(viewedCallsAfter).toBe(viewedCallsBefore);
    });

    it('hydrates SendReviewModal drafts once mount fetchPreferences resolves', async () => {
      let resolvePrefs!: (res: Response) => void;
      const prefsPromise = new Promise<Response>((resolve) => {
        resolvePrefs = resolve;
      });
      const comments = [makeComment({ id: 'c-hyd', body: 'Hydrate me' })];

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return prefsPromise;
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const openSendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Send Review'),
      );
      await import('./components/SendReviewModal');
      await act(async () => {
        openSendBtn!.click();
      });
      await flushMicrotasks(25);

      const modelSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
      expect(modelSelect).not.toBeNull();
      expect(modelSelect!.value).toBe('');

      await act(async () => {
        resolvePrefs(
          jsonResponse({
            ...defaultPrefs,
            dispatch: {
              quickFix: { model: 'pro', target: 'new' },
              plan: { model: 'flash', target: 'current' },
            },
          }),
        );
      });
      await flushMicrotasks(25);

      expect(modelSelect!.value).toBe('pro');
    });

    it('guards concurrent updatePreferences against out-of-order responses and premature saving=false', async () => {
      const pendingUpdates: Array<{
        resolve: (res: Response) => void;
        patch: Record<string, unknown>;
      }> = [];
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot());
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        if (url === '/api/review/preferences/update') {
          const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return new Promise<Response>((resolve) => {
            pendingUpdates.push({ resolve, patch });
          });
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const settingsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      );
      await act(async () => {
        settingsBtn!.click();
      });
      await flushMicrotasks();

      // Trigger two overlapping updates directly (quickFix model then plan model) via separate selects.
      const quickFixSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Quick Fix default model"]',
      )!;
      const planSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Plan Follow-up (/plan) default model"]',
      )!;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;

      await act(async () => {
        setter?.call(quickFixSelect, 'flash');
        quickFixSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      // Even though saving is true, call a second overlapping update via SendReviewModal Save as default
      // or temporarily re-check disabled state; for deterministic race testing, inspect SendReviewModal's save button.
      expect(pendingUpdates.length).toBe(1);
      expect(quickFixSelect.disabled).toBe(true);
      expect(planSelect.disabled).toBe(true);

      // Open SendReviewModal while update 1 is in flight and save a newer preference (update 2).
      await act(async () => {
        settingsBtn!.click();
      });
      await import('./components/SendReviewModal');
      const openSendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Send Review'),
      );
      await act(async () => {
        openSendBtn!.click();
      });
      await flushMicrotasks(25);

      const modalSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!;
      await act(async () => {
        setter?.call(modalSelect, 'pro');
        modalSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const saveDefaultBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.trim() === 'Save as default')!;
      await act(async () => {
        saveDefaultBtn.click();
      });
      await flushMicrotasks();
      expect(pendingUpdates.length).toBe(2);

      // Resolve newer update (2) FIRST with quickFix.model = 'pro'.
      await act(async () => {
        pendingUpdates[1]!.resolve(
          jsonResponse({
            ...defaultPrefs,
            dispatch: {
              ...defaultPrefs.dispatch,
              quickFix: { model: 'pro', target: 'current' },
            },
          }),
        );
      });
      await flushMicrotasks();

      // Reopen SettingsPopover: saving must still be true because update 1 is still in flight.
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Close modal"]')?.click();
      });
      await flushMicrotasks();
      await act(async () => {
        settingsBtn!.click();
      });
      await flushMicrotasks();
      const quickFixSelectAfter = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Quick Fix default model"]',
      )!;
      expect(quickFixSelectAfter.value).toBe('pro');
      expect(quickFixSelectAfter.disabled).toBe(true);

      // Now resolve older slow update (1) with stale 'flash'. It must NOT overwrite 'pro'.
      await act(async () => {
        pendingUpdates[0]!.resolve(
          jsonResponse({
            ...defaultPrefs,
            dispatch: {
              ...defaultPrefs.dispatch,
              quickFix: { model: 'flash', target: 'current' },
            },
          }),
        );
      });
      await flushMicrotasks();

      expect(quickFixSelectAfter.value).toBe('pro');
      expect(quickFixSelectAfter.disabled).toBe(false);
    });

    it('isolates SendReviewModal save errors from SettingsPopover while retaining failed custom model drafts inside SettingsPopover', async () => {
      const comments = [makeComment({ id: 'c-err', body: 'Err' })];
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        if (url === '/api/review/preferences/update') {
          return jsonResponse({ error: 'Disk full' }, 500);
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      await import('./components/SendReviewModal');
      const openSendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Send Review'),
      );
      await act(async () => {
        openSendBtn!.click();
      });
      await flushMicrotasks(25);

      const saveDefaultBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.trim() === 'Save as default')!;
      await act(async () => {
        saveDefaultBtn.click();
      });
      await flushMicrotasks();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Close modal"]')?.click();
      });
      await flushMicrotasks();

      const settingsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      )!;
      await act(async () => {
        settingsBtn.click();
      });
      await flushMicrotasks();

      const popover = container.querySelector(
        '[role="dialog"][aria-label="Dispatch & navigation settings"]',
      )!;
      expect(popover).not.toBeNull();
      // SendReviewModal's save error must NOT leak into SettingsPopover.
      expect(popover.querySelector('[role="alert"]')).toBeNull();

      // Trigger a failed custom-model save inside SettingsPopover through App.
      const quickFixSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Quick Fix default model"]',
      )!;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      await act(async () => {
        setter?.call(quickFixSelect, '__custom__');
        quickFixSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flushMicrotasks();

      const customInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Quick Fix custom model ID"]',
      )!;
      expect(customInput).not.toBeNull();
      const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      await act(async () => {
        inputSetter?.call(customInput, 'custom/my-model');
        customInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flushMicrotasks();

      const applyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Apply',
      )!;
      await act(async () => {
        applyBtn.click();
      });
      await flushMicrotasks();

      // Inline error rendered and custom draft retained.
      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Disk full');
      expect(
        container.querySelector<HTMLInputElement>('input[aria-label="Quick Fix custom model ID"]')
          ?.value,
      ).toBe('custom/my-model');
    });

    it('triggers session-expired screen on HTTP 401 from updatePreferences', async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot());
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        if (url === '/api/review/preferences/update') {
          return jsonResponse({ error: 'Unauthorized' }, 401);
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const settingsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      )!;
      await act(async () => {
        settingsBtn.click();
      });
      await flushMicrotasks();

      const quickFixSelect = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Quick Fix default model"]',
      )!;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      await act(async () => {
        setter?.call(quickFixSelect, 'pro');
        quickFixSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flushMicrotasks();

      expect(container.textContent).toContain('Session expired or unauthorized (401)');
    });

    it('triggers session-expired screen on HTTP 401 from fetchModels({ refresh: true })', async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot());
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') {
          const body = init?.body ? (JSON.parse(String(init.body)) as { refresh?: boolean }) : {};
          if (body.refresh) {
            return jsonResponse({ error: 'Unauthorized' }, 401);
          }
          return jsonResponse(mockModelsResponse);
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const settingsBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dispatch settings"]',
      )!;
      await act(async () => {
        settingsBtn.click();
      });
      await flushMicrotasks();

      const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Refresh models',
      )!;
      await act(async () => {
        refreshBtn.click();
      });
      await flushMicrotasks();

      expect(container.textContent).toContain('Session expired or unauthorized (401)');
    });

    it('rolls back navigation to the failed comment when triageComment rejects after optimistic auto-advance', async () => {
      const comments = [
        makeComment({
          id: 'p-1',
          filePath: '',
          lineNumber: 0,
          body: 'First finding',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'ai-review',
        }),
        makeComment({
          id: 'p-2',
          filePath: '',
          lineNumber: 0,
          body: 'Second finding',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'ai-review',
        }),
      ];

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ comments }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') {
          return jsonResponse({ ...defaultPrefs, navigation: { autoAdvanceTriage: true } });
        }
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        if (url === '/api/review/comments/triage') {
          return jsonResponse({ error: 'Server error' }, 500);
        }
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      // Jump to p-1 to expand the General comments panel.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
      });
      await flushMicrotasks();

      const p1Card = container.querySelector('[data-comment-id="p-1"]')!;
      const approveBtn = Array.from(p1Card.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Approve',
      )!;
      await act(async () => {
        approveBtn.click();
      });
      await flushMicrotasks();

      expect(
        container.querySelector('[data-comment-id="p-1"]')?.getAttribute('data-highlighted'),
      ).toBe('true');
      expect(
        container.querySelector('[data-comment-id="p-2"]')?.getAttribute('data-highlighted'),
      ).toBeNull();
    });

    it('hides filtered-out context files in ScopeSidebar Files tab when an AI triage filter is active', async () => {
      const files = [makeFile({ path: 'src/a.ts' })];
      const comments = [
        makeComment({
          id: 'ctx-sec',
          filePath: 'src/ctx-security.ts',
          lineNumber: 3,
          body: 'Security issue',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'security',
          severity: 'critical',
        }),
        makeComment({
          id: 'ctx-style',
          filePath: 'src/ctx-style.ts',
          lineNumber: 5,
          body: 'Style nit',
          author: 'agent',
          triageStatus: 'proposed',
          source: 'linter',
          severity: 'note',
        }),
      ];
      const contextFiles = [
        { path: 'src/ctx-security.ts', exists: true, isBinary: false, sizeBytes: 120 },
        { path: 'src/ctx-style.ts', exists: true, isBinary: false, sizeBytes: 80 },
      ];

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ files, comments, contextFiles }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const sidebar = container.querySelector('aside')!;
      expect(sidebar.textContent).toContain('ctx-security.ts');
      expect(sidebar.textContent).toContain('ctx-style.ts');

      const sourceFilter = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Filter by source"]',
      )!;
      expect(sourceFilter).not.toBeNull();
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      await act(async () => {
        setter?.call(sourceFilter, 'security');
        sourceFilter.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flushMicrotasks();

      expect(sidebar.textContent).toContain('ctx-security.ts');
      expect(sidebar.textContent).not.toContain('ctx-style.ts');
    });

    it('does not recompute buildCommentNavList when handleToggleViewed updates snapshot.viewed', async () => {
      const files = [makeFile({ path: 'src/a.ts', contentHash: 'hash-a' })];
      const comments = [
        makeComment({
          id: 'c-viewed-test',
          filePath: 'src/a.ts',
          lineNumber: 1,
          quote: 'const a = 1;',
          body: 'Check this line',
        }),
      ];

      let viewedCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/stream') {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', makeSnapshot({ files, comments }));
          return s.response;
        }
        if (url === '/api/review/file-diffs') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/viewed') {
          viewedCalls += 1;
          return jsonResponse({
            viewed: {
              'src/a.ts': {
                shaOrHash: 'hash-a',
                viewedAt: '2026-12-25T00:00:00Z',
              },
            },
          });
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      const buildNavSpy = vi.spyOn(commentNavLib, 'buildCommentNavList');
      try {
        await act(async () => {
          root.render(<App />);
        });
        await flushMicrotasks();

        expect(buildNavSpy).toHaveBeenCalled();
        buildNavSpy.mockClear();

        const viewedCheckbox = container.querySelector<HTMLInputElement>(
          'section[aria-label="src/a.ts"] input[type="checkbox"]',
        );
        expect(viewedCheckbox).not.toBeNull();
        expect(viewedCheckbox!.checked).toBe(false);

        await act(async () => {
          viewedCheckbox!.click();
        });
        await flushMicrotasks();

        expect(viewedCalls).toBe(1);
        expect(viewedCheckbox!.checked).toBe(true);
        expect(buildNavSpy).not.toHaveBeenCalled();
      } finally {
        buildNavSpy.mockRestore();
      }
    });

    it('links TopBar pivot tabs to the workspace .app-body tabpanel via aria-controls and aria-labelledby', async () => {
      const files = [makeFile({ path: 'src/a.ts', contentHash: 'hash-a' })];
      const snapshot = makeSnapshot({ files });

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/review/stream')) {
          const s = createMockSseStream(init?.signal);
          s.pushEvent('snapshot', snapshot);
          return s.response;
        }
        if (url.includes('/api/review/file-diffs')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffsBatchRequest;
          return makeBatchDiffResponse(body.files);
        }
        if (url === '/api/review/preferences') return jsonResponse(defaultPrefs);
        if (url === '/api/review/models') return jsonResponse(mockModelsResponse);
        return jsonResponse({}, 404);
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(<App />);
      });
      await flushMicrotasks();

      const pivotTablist = container.querySelector<HTMLElement>(
        '[role="tablist"][aria-label="Review scope pivot"]',
      );
      expect(pivotTablist).not.toBeNull();
      const pivotTabs = Array.from(
        pivotTablist!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      );
      expect(pivotTabs.length).toBeGreaterThanOrEqual(2);

      const appBodyPanel = container.querySelector<HTMLElement>('.app-body[role="tabpanel"]');
      expect(appBodyPanel).not.toBeNull();
      expect(appBodyPanel?.id).toBeTruthy();
      expect(appBodyPanel?.getAttribute('aria-labelledby')).toBe(pivotTabs[0].id);

      for (const tab of pivotTabs) {
        expect(tab.id).toBeTruthy();
        expect(tab.getAttribute('aria-controls')).toBe(appBodyPanel?.id);
      }

      // Switching pivot updates aria-labelledby on .app-body.
      pivotTabs[0].focus();
      await act(async () => {
        pivotTabs[0].dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
      });
      await flushMicrotasks();
      expect(appBodyPanel?.getAttribute('aria-labelledby')).toBe(pivotTabs[1].id);
    });
  });
});
