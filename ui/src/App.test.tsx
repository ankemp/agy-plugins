import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAuthTokenForTests } from './api/client';
import type {
  DiffFileSummary,
  FileDiffRequest,
  FileDiffResponse,
  ReviewComment,
  ReviewSnapshotDataResponse,
  SendReviewRoundResponse,
} from './api/types';
import { App } from './App';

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
  };
}

function makeSnapshot(
  overrides: Partial<ReviewSnapshotDataResponse> = {},
): ReviewSnapshotDataResponse {
  return {
    unchanged: false,
    conversationId: overrides.conversationId ?? 'c1',
    etag: overrides.etag ?? 'etag-1',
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
    latestSeq: overrides.latestSeq ?? 0,
    deltaEntries: overrides.deltaEntries ?? [],
    comments: overrides.comments ?? [],
    viewed: overrides.viewed ?? {},
    rounds: overrides.rounds ?? [],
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

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('App integration (Task 8)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let clipboardWrite: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/?conversationId=c1&repo=/repo');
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

  it('attempts snapshot in tokenless dev mode and renders on 200; shows auth error on 401', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/review/snapshot') {
        return jsonResponse(makeSnapshot());
      }
      if (url === '/api/review/file-diff') {
        return jsonResponse({
          path: 'src/a.ts',
          worktreePath: null,
          patch: makeSimplePatch('src/a.ts'),
          isBinary: false,
          truncated: false,
        } satisfies FileDiffResponse);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/review/snapshot',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(container.textContent).not.toContain('Missing session token');
    expect(container.querySelector('.app-shell')).not.toBeNull();

    // Now simulate 401 in a fresh mount
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    resetAuthTokenForTests();
    window.sessionStorage.clear();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/review/snapshot') {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return jsonResponse({}, 404);
    });

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('401');
  });

  it('forwards oldPath strictly for R (not C), forwards worktreePath, and deduplicates concurrent requests', async () => {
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

    const diffRequests: FileDiffRequest[] = [];
    const pendingByPath = new Map<string, ReturnType<typeof deferred<Response>>>();

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/snapshot') {
          return jsonResponse(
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
                threads: [
                  { id: 'wave-1', title: 'Wave 1', goal: '', tasks: [] },
                ],
                briefs: {},
                tasks: {},
              },
            }),
          );
        }
        if (url === '/api/review/file-diff') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffRequest;
          diffRequests.push(body);
          const def = deferred<Response>();
          pendingByPath.set(body.filePath, def);
          return def.promise;
        }
        return jsonResponse({}, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Eager load should request R (with oldPath) and C (without oldPath)
    const rReq = diffRequests.find((r) => r.filePath === 'src/new.ts');
    const cReq = diffRequests.find((r) => r.filePath === 'src/copy.ts');
    expect(rReq).toBeDefined();
    expect(rReq?.oldPath).toBe('src/old.ts');
    expect(cReq).toBeDefined();
    expect(cReq?.oldPath).toBeUndefined();

    // Switch to Wave pivot and select wave-1 so live worktree file appears & auto-loads
    const waveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Wave',
    );
    expect(waveBtn).toBeDefined();
    await act(async () => {
      waveBtn!.click();
    });
    await flushMicrotasks();

    const waveCardBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Wave 1'),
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

    const wtReqs = diffRequests.filter((r) => r.filePath === 'src/wt.ts');
    expect(wtReqs).toHaveLength(1);
    expect(wtReqs[0].worktreePath).toBe('/wt/worker-1');

    // Resolve all pending diffs cleanly
    await act(async () => {
      for (const [filePath, def] of pendingByPath.entries()) {
          def.resolve(
            jsonResponse({
              path: filePath,
              worktreePath: filePath === 'src/wt.ts' ? '/wt/worker-1' : null,
              patch: makeSimplePatch(filePath),
              isBinary: false,
              truncated: false,
            } satisfies FileDiffResponse),
          );
      }
    });
    await flushMicrotasks();
  });

  it('PlanDrawer shows error without auto-retrying on poll, Retry refetches, and rapid tab switches ignore stale completion', async () => {
    let planCallCount = 0;
    let shouldFailPlan = true;
    const planDeferred = deferred<Response>();
    const specDeferred = deferred<Response>();
    let snapshotCount = 0;

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/snapshot') {
          snapshotCount += 1;
          return jsonResponse(makeSnapshot({ etag: `etag-${snapshotCount}` }));
        }
        if (url === '/api/review/file-diff') {
          return jsonResponse({
            path: 'src/a.ts',
            worktreePath: null,
            patch: makeSimplePatch('src/a.ts'),
            isBinary: false,
            truncated: false,
          } satisfies FileDiffResponse);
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
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    // Open Plan drawer
    const planBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Plan',
    );
    expect(planBtn).toBeDefined();
    await act(async () => {
      planBtn!.click();
    });
    await flushMicrotasks();

    expect(planCallCount).toBe(1);
    expect(container.textContent).toContain('Disk read error');

    // Advance past a snapshot poll: must NOT auto-retry failed plan fetch
    await act(async () => {
      vi.advanceTimersByTime(3100);
    });
    await flushMicrotasks();
    expect(snapshotCount).toBeGreaterThanOrEqual(2);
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
    const specTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((b) => b.textContent?.trim() === 'design_spec.md');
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

  it('Wave pivot renders live worktrees and resets selectedScope to all when wave disappears on poll', async () => {
    let pollStep = 0;
    const wtFile = makeFile({
      path: 'src/live.ts',
      status: 'A',
      contentHash: 'hash-live',
      worktreePath: '/wt/w1',
      workerName: 'worker-1',
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/review/snapshot') {
        pollStep += 1;
        if (pollStep === 1) {
          return jsonResponse(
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
        }
        return jsonResponse(
          makeSnapshot({
            etag: 'etag-wave-2',
            files: [makeFile({ path: 'src/a.ts' })],
            worktrees: [],
            swarm: null,
          }),
        );
      }
      if (url === '/api/review/file-diff') {
        return jsonResponse({
          path: 'src/a.ts',
          worktreePath: null,
          patch: makeSimplePatch('src/a.ts'),
          isBinary: false,
          truncated: false,
        } satisfies FileDiffResponse);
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

    // Trigger next poll where wave-ephemeral disappears
    await act(async () => {
      vi.advanceTimersByTime(3100);
    });
    await flushMicrotasks();

    // selectedScope should reset to { kind: 'all' } so src/a.ts is visible again
    expect(container.textContent).toContain('a.ts');
    expect(container.textContent).not.toContain('No changed files in this scope.');
  });

  it('Copy Markdown submits via App, copies server res.markdown, and prunes exported comment IDs', async () => {
    const serverMarkdown = '# Canonical Server Round\n\n- round-1\n- branch: feat/test';
    const comments = [makeComment({ id: 'c-1', body: 'Export me' })];
    let sendCalled = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/review/snapshot') {
        return jsonResponse(makeSnapshot({ comments }));
      }
      if (url === '/api/review/file-diff') {
        return jsonResponse({
          path: 'src/a.ts',
          worktreePath: null,
          patch: makeSimplePatch('src/a.ts'),
          isBinary: false,
          truncated: false,
        } satisfies FileDiffResponse);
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
    await act(async () => {
      sendBtn!.click();
    });
    await flushMicrotasks();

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

  it('triggers only one initial /api/review/snapshot when ?repo= is omitted', async () => {
    window.history.replaceState({}, '', '/?conversationId=c1');
    let snapshotCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/review/snapshot') {
        snapshotCalls += 1;
        return jsonResponse(makeSnapshot());
      }
      if (url === '/api/review/file-diff') {
        return jsonResponse({
          path: 'src/a.ts',
          worktreePath: null,
          patch: makeSimplePatch('src/a.ts'),
          isBinary: false,
          truncated: false,
        } satisfies FileDiffResponse);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(snapshotCalls).toBe(1);
  });

  it('caps eager file-diff concurrency at 4 and does not leak files 16-40 across polls', async () => {
    const files = Array.from({ length: 25 }, (_, i) =>
      makeFile({
        path: `src/file-${i + 1}.ts`,
        contentHash: `hash-${i + 1}`,
      }),
    );

    let inFlight = 0;
    let maxInFlight = 0;
    const requestedPaths: string[] = [];
    const pendingDiffs: Array<{
      path: string;
      def: ReturnType<typeof deferred<Response>>;
    }> = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/snapshot') {
          return jsonResponse(makeSnapshot({ files, etag: `etag-${requestedPaths.length}` }));
        }
        if (url === '/api/review/file-diff') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffRequest;
          requestedPaths.push(body.filePath);
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          const def = deferred<Response>();
          pendingDiffs.push({ path: body.filePath, def });
          try {
            return await def.promise;
          } finally {
            inFlight -= 1;
          }
        }
        return jsonResponse({}, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();

    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(0);

    // Drain all queued/in-flight eager diffs in waves.
    while (pendingDiffs.length > 0) {
      const batch = pendingDiffs.splice(0, pendingDiffs.length);
      await act(async () => {
        for (const item of batch) {
          item.def.resolve(
            jsonResponse({
              path: item.path,
              worktreePath: null,
              patch: makeSimplePatch(item.path),
              isBinary: false,
              truncated: false,
            } satisfies FileDiffResponse),
          );
        }
      });
      await flushMicrotasks();
    }

    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(requestedPaths.length).toBeLessThanOrEqual(15);

    // Advance across another snapshot poll: files 16-25 must NOT leak into eager loading.
    await act(async () => {
      vi.advanceTimersByTime(3100);
    });
    await flushMicrotasks();
    while (pendingDiffs.length > 0) {
      const batch = pendingDiffs.splice(0, pendingDiffs.length);
      await act(async () => {
        for (const item of batch) {
          item.def.resolve(
            jsonResponse({
              path: item.path,
              worktreePath: null,
              patch: makeSimplePatch(item.path),
              isBinary: false,
              truncated: false,
            } satisfies FileDiffResponse),
          );
        }
      });
      await flushMicrotasks();
    }

    expect(requestedPaths.length).toBeLessThanOrEqual(15);
    expect(requestedPaths.some((p) => p === 'src/file-16.ts')).toBe(false);
  });

  it('prunes stale patchesByKey when contentHash changes and clears on repo switch', async () => {
    let pollCount = 0;
    const diffRequests: Array<{ repoRoot: string; filePath: string }> = [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/review/snapshot') {
          const req = JSON.parse(String(init?.body ?? '{}')) as { repoRoot?: string };
          pollCount += 1;
          if (req.repoRoot === '/repo-b') {
            return jsonResponse(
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
          }

          return jsonResponse(
            makeSnapshot({
              etag: `etag-${pollCount}`,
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
              files: [
                makeFile({
                  path: 'src/a.ts',
                  contentHash: pollCount >= 2 ? 'hash-a-v2' : 'hash-a-v1',
                }),
              ],
            }),
          );
        }
        if (url === '/api/review/file-diff') {
          const body = JSON.parse(String(init?.body ?? '{}')) as FileDiffRequest;
          diffRequests.push({ repoRoot: body.repoRoot, filePath: body.filePath });
          return jsonResponse({
            path: body.filePath,
            worktreePath: null,
            patch: makeSimplePatch(body.filePath),
            isBinary: false,
            truncated: false,
          } satisfies FileDiffResponse);
        }
        return jsonResponse({}, 404);
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();
    expect(diffRequests.filter((d) => d.filePath === 'src/a.ts')).toHaveLength(1);

    // Poll #2 updates contentHash of src/a.ts -> v2; patch should re-fetch
    await act(async () => {
      vi.advanceTimersByTime(3100);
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

  it('steps up polling delay on consecutive unchanged polls and backs off exponentially on errors', async () => {
    let snapshotCalls = 0;
    let shouldFail = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/review/snapshot') {
        snapshotCalls += 1;
        if (shouldFail) {
          return jsonResponse({ error: 'Server error' }, 500);
        }
        if (snapshotCalls === 1) {
          return jsonResponse(makeSnapshot({ etag: 'etag-stable' }));
        }
        return jsonResponse({ unchanged: true, etag: 'etag-stable' });
      }
      if (url === '/api/review/file-diff') {
        return jsonResponse({
          path: 'src/a.ts',
          worktreePath: null,
          patch: makeSimplePatch('src/a.ts'),
          isBinary: false,
          truncated: false,
        } satisfies FileDiffResponse);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<App />);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(1);

    // First 3 unchanged polls run at 3000ms cadence
    for (const expectedCalls of [2, 3, 4]) {
      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
      await flushMicrotasks();
      expect(snapshotCalls).toBe(expectedCalls);
    }

    // Streak is now 3 -> next delay is 6000ms (must NOT fire at 3000ms)
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(4);
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(5);

    // Trigger error backoff: 500 error -> next retry at 6000ms, then 12000ms
    shouldFail = true;
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(6);

    // Error streak 1 -> 6000ms
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(6);
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(7);

    // Error streak 2 -> 12000ms
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(7);
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    await flushMicrotasks();
    expect(snapshotCalls).toBe(8);
  });
});
