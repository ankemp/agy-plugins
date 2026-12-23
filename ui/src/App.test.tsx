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
});
