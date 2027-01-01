import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveGitDir,
  resolveGitCommonDir,
  isIgnoredWatchPath,
  createChangeHub,
} from '../sidecars/review/lib/watcher.mjs';

function makeTempDir(prefix = 'agy-watch-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const isMac = process.platform === 'darwin';

async function waitFor(predicate, { timeoutMs = 2500, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function waitForQuiet(
  getCount,
  {
    minWaitMs = isMac ? 300 : 80,
    quietMs = isMac ? 250 : 80,
    intervalMs = 20,
    timeoutMs = 3000,
  } = {},
) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let lastCount = getCount();
  let lastChange = start;
  while (Date.now() < deadline) {
    await delay(intervalMs);
    const now = Date.now();
    const count = getCount();
    if (count !== lastCount) {
      lastCount = count;
      lastChange = now;
    }
    if (now - start >= minWaitMs && now - lastChange >= quietMs) {
      return;
    }
  }
}

async function writeAndWait(
  write,
  predicate,
  { timeoutMs = 4000, intervalMs = 20, retryMs = 500, label = 'condition' } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  write(attempt);
  attempt += 1;
  let nextRetry = Date.now() + retryMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
    if (predicate()) return;
    if (Date.now() >= nextRetry && Date.now() < deadline) {
      write(attempt);
      attempt += 1;
      nextRetry = Date.now() + retryMs;
    }
  }
  if (predicate()) return;
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function distinctSha(baseSha, attempt) {
  if (attempt === 0) return baseSha;
  const next = ((Number.parseInt(baseSha.slice(-8), 16) + attempt) >>> 0)
    .toString(16)
    .padStart(8, '0');
  return `${baseSha.slice(0, -8)}${next}`;
}

describe('watcher.mjs', () => {
  const tempDirs = [];
  const hubs = [];

  afterEach(() => {
    while (hubs.length > 0) {
      hubs.pop().close();
    }
    while (tempDirs.length > 0) {
      rmTempDir(tempDirs.pop());
    }
  });

  function trackDir(dir) {
    tempDirs.push(dir);
    return dir;
  }

  function trackHub(hub) {
    hubs.push(hub);
    return hub;
  }

  describe('isIgnoredWatchPath', () => {
    it('ignores noisy build, dependency, lock, and temp paths', () => {
      assert.equal(isIgnoredWatchPath('node_modules/a.js'), true);
      assert.equal(isIgnoredWatchPath('packages/ui/node_modules/x/y.js'), true);
      assert.equal(isIgnoredWatchPath('.git/objects/ab/cd'), true);
      assert.equal(isIgnoredWatchPath('.git/objects'), true);
      assert.equal(isIgnoredWatchPath('.git/logs/HEAD'), true);
      assert.equal(isIgnoredWatchPath('.git/index.lock'), true);
      assert.equal(isIgnoredWatchPath('yarn.lock'), true);
      assert.equal(isIgnoredWatchPath('.next/cache/foo'), true);
      assert.equal(isIgnoredWatchPath('dist/index.js'), true);
      assert.equal(isIgnoredWatchPath('build/out.js'), true);
      assert.equal(isIgnoredWatchPath('target/debug/bin'), true);
      assert.equal(isIgnoredWatchPath('.DS_Store'), true);
      assert.equal(isIgnoredWatchPath('src/.DS_Store'), true);
      assert.equal(isIgnoredWatchPath('foo.swp'), true);
      assert.equal(isIgnoredWatchPath('foo.tmp'), true);
      assert.equal(isIgnoredWatchPath('notes.txt~'), true);
    });

    it('allows source files and meaningful git metadata', () => {
      assert.equal(isIgnoredWatchPath('src/app.ts'), false);
      assert.equal(isIgnoredWatchPath('.git/HEAD'), false);
      assert.equal(isIgnoredWatchPath('.git/index'), false);
      assert.equal(isIgnoredWatchPath('.git/refs/heads/main'), false);
      assert.equal(isIgnoredWatchPath('sidecars/review/lib/watcher.mjs'), false);
      assert.equal(isIgnoredWatchPath(''), false);
    });
  });

  describe('resolveGitDir', () => {
    it('resolves a standard .git/ directory', () => {
      const repo = trackDir(makeTempDir());
      const gitDir = path.join(repo, '.git');
      fs.mkdirSync(gitDir);

      assert.equal(resolveGitDir(repo), fs.realpathSync(gitDir));
    });

    it('resolves a linked worktree .git file containing relative gitdir', () => {
      const root = trackDir(makeTempDir());
      const mainGitWorktree = path.join(root, 'main', '.git', 'worktrees', 'w1');
      fs.mkdirSync(mainGitWorktree, { recursive: true });

      const wt = path.join(root, 'wt1');
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ../main/.git/worktrees/w1\n');

      assert.equal(resolveGitDir(wt), fs.realpathSync(mainGitWorktree));
    });

    it('returns null for directories without .git', () => {
      const plain = trackDir(makeTempDir());
      assert.equal(resolveGitDir(plain), null);
      assert.equal(resolveGitDir(null), null);
    });
  });

  describe('createChangeHub', () => {
    it('emits coalesced git events and calls onRepoInvalidated on tracked file edits, ignoring noise paths', async () => {
      const repo = trackDir(makeTempDir());
      fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });

      const events = [];
      const invalidations = [];
      const hub = trackHub(
        createChangeHub({
          debounceMs: 150,
          mutationDebounceMs: 10,
          idleGraceMs: 50,
        }),
      );
      const unsubInv = hub.onRepoInvalidated((repoRoot, reason) => {
        invalidations.push({ repoRoot, reason });
      });

      const sub = hub.subscribe({ repoRoot: repo }, (ev) => events.push(ev));
      assert.equal(hub.hasActiveWatch(repo), true);

      // Wait for replayed macOS FSEvents and armed debounce timers to settle before clearing
      await waitForQuiet(() => events.length + invalidations.length);
      events.length = 0;
      invalidations.length = 0;

      // Write to an ignored path first
      fs.writeFileSync(path.join(repo, 'node_modules', 'x.js'), 'ignored\n');
      await delay(250);
      assert.equal(events.length, 0);
      assert.equal(invalidations.length, 0);

      // Rapidly write to tracked source file twice -> should coalesce into 1 git event
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 2;\n');

      await waitFor(() => events.length >= 1, { label: 'coalesced git event' });
      await delay(250);

      assert.equal(events.length, 1);
      assert.deepEqual(events[0].scopes, ['git']);
      assert.equal(events[0].degraded, false);
      assert.ok(events[0].rev > 0);

      assert.ok(invalidations.length >= 1);
      assert.equal(invalidations[0].reason, 'change');
      assert.equal(fs.realpathSync(invalidations[0].repoRoot), fs.realpathSync(repo));

      unsubInv();
      sub.unsubscribe();
    });

    it('detects round-1-result.json written in reviewDir with state scope', async () => {
      const dataDir = trackDir(makeTempDir());
      const reviewDir = path.join(dataDir, 'reviews', 'repo-hash', 'main');
      fs.mkdirSync(reviewDir, { recursive: true });

      const events = [];
      const hub = trackHub(createChangeHub({ debounceMs: 40, idleGraceMs: 50 }));
      const sub = hub.subscribe({ dataDir, reviewDir }, (ev) => events.push(ev));

      await waitForQuiet(() => events.length);
      events.length = 0;
      await writeAndWait(
        (attempt) =>
          fs.writeFileSync(
            path.join(reviewDir, 'round-1-result.json'),
            JSON.stringify({ ok: true, attempt }),
          ),
        () => events.some((ev) => ev.scopes.includes('state') && !ev.degraded),
        { label: 'reviewDir state event' },
      );
      assert.ok(events[0].scopes.includes('state'));
      assert.equal(events[0].degraded, false);

      sub.unsubscribe();
    });

    it('supports dynamic updateTargets including ancestor-to-reviewDir and swarm promotion with zero churn', async () => {
      const repo = trackDir(makeTempDir());
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      const dataDir = trackDir(makeTempDir());
      const brainDir = trackDir(makeTempDir());
      const reviewDir = path.join(dataDir, 'reviews', 'abc123', 'feat-x');

      const events = [];
      const hub = trackHub(createChangeHub({ debounceMs: 40, idleGraceMs: 50 }));
      const sub = hub.subscribe({ repoRoot: null, reviewDir: null, dataDir, brainDir }, (ev) =>
        events.push(ev),
      );

      assert.equal(hub.getStats().subscribers, 1);

      // Promote repoRoot and not-yet-existing reviewDir
      sub.updateTargets({ repoRoot: repo, reviewDir, brainDir });
      assert.equal(hub.hasActiveWatch(repo), true);
      const watchersAfterPromote = hub.getStats().activeWatchers;

      // Calling updateTargets with unchanged keys must cause zero watcher churn
      sub.updateTargets({ repoRoot: repo, reviewDir, brainDir });
      assert.equal(hub.getStats().activeWatchers, watchersAfterPromote);

      await waitForQuiet(() => events.length);
      events.length = 0;
      await writeAndWait(
        (attempt) => fs.writeFileSync(path.join(repo, 'index.js'), `console.log(${attempt});\n`),
        () => events.some((e) => e.scopes.includes('git') && !e.degraded),
        { label: 'git event after updateTargets' },
      );

      // Now create reviewDir and .system_generated/swarm and promote via updateTargets
      fs.mkdirSync(reviewDir, { recursive: true });
      const swarmDir = path.join(brainDir, '.system_generated', 'swarm');
      fs.mkdirSync(swarmDir, { recursive: true });
      sub.updateTargets({ repoRoot: repo, reviewDir, brainDir });

      await waitForQuiet(() => events.length);
      events.length = 0;
      await writeAndWait(
        (attempt) =>
          fs.writeFileSync(
            path.join(reviewDir, 'round-2-result.json'),
            JSON.stringify({ attempt }),
          ),
        () => events.some((e) => e.scopes.includes('state') && !e.degraded),
        { label: 'promoted reviewDir state event' },
      );

      await waitForQuiet(() => events.length);
      events.length = 0;
      await writeAndWait(
        (attempt) => fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), `{"n":${attempt}}\n`),
        () => events.some((e) => e.scopes.includes('swarm') && !e.degraded),
        { label: 'promoted swarm event' },
      );

      sub.unsubscribe();
    });

    it('notifyMutation wakes matching subscribers without triggering onRepoInvalidated for state scope', async () => {
      const repoA = trackDir(makeTempDir());
      const repoB = trackDir(makeTempDir());
      fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });
      fs.mkdirSync(path.join(repoB, '.git'), { recursive: true });

      const eventsA = [];
      const eventsB = [];
      const invalidations = [];
      const hub = trackHub(
        createChangeHub({
          debounceMs: 60,
          mutationDebounceMs: 10,
          idleGraceMs: 50,
          onRepoInvalidated: (r, reason) => invalidations.push({ repoRoot: r, reason }),
        }),
      );

      const subA = hub.subscribe({ repoRoot: repoA, conversationId: 'conv-a' }, (e) =>
        eventsA.push(e),
      );
      const subB = hub.subscribe({ repoRoot: repoB, conversationId: 'conv-b' }, (e) =>
        eventsB.push(e),
      );

      // Allow initial FSEvents registration events from mkdirSync(.git) to settle
      await waitForQuiet(() => eventsA.length + eventsB.length + invalidations.length);
      eventsA.length = 0;
      eventsB.length = 0;
      invalidations.length = 0;

      const rev0 = hub.getRevision();
      hub.notifyMutation({ scope: 'state', repoRoot: repoA, conversationId: 'conv-a' });
      await waitFor(() => eventsA.length === 1, { label: 'state mutation event for repoA' });
      await delay(40);

      assert.equal(eventsA[0].scopes.includes('state'), true);
      assert.ok(eventsA[0].rev > rev0);
      assert.equal(eventsB.length, 0);
      assert.equal(invalidations.length, 0);

      hub.notifyMutation({ scope: 'git', repoRoot: repoA, conversationId: 'conv-a' });
      await waitFor(() => eventsA.length === 2, { label: 'git mutation event for repoA' });

      assert.equal(eventsA[1].scopes.includes('git'), true);
      assert.equal(eventsB.length, 0);
      assert.equal(invalidations.length, 1);
      assert.equal(invalidations[0].reason, 'change');
      assert.equal(fs.realpathSync(invalidations[0].repoRoot), fs.realpathSync(repoA));

      subA.unsubscribe();
      subB.unsubscribe();
    });

    it('ref-counts shared watchers, tears down after idleGraceMs with teardown callback, and cleans up on close()', async () => {
      const repo = trackDir(makeTempDir());
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });

      const invalidations = [];
      const hub = trackHub(
        createChangeHub({
          debounceMs: 40,
          idleGraceMs: 30,
          onRepoInvalidated: (r, reason) => invalidations.push({ repoRoot: r, reason }),
        }),
      );

      const sub1 = hub.subscribe({ repoRoot: repo }, () => {});
      const countAfterFirst = hub.getStats().activeWatchers;
      assert.ok(countAfterFirst >= 1);
      assert.equal(hub.getStats().subscribers, 1);
      assert.equal(hub.hasActiveWatch(repo), true);

      const sub2 = hub.subscribe({ repoRoot: repo }, () => {});
      assert.equal(hub.getStats().activeWatchers, countAfterFirst);
      assert.equal(hub.getStats().subscribers, 2);

      // Allow initial FSEvents registration events from mkdirSync(.git) to settle
      await waitForQuiet(() => invalidations.length);
      invalidations.length = 0;

      sub1.unsubscribe();
      await delay(60);
      // sub2 is still subscribed, so watcher must remain active
      assert.equal(hub.hasActiveWatch(repo), true);
      assert.equal(hub.getStats().activeWatchers, countAfterFirst);
      assert.equal(invalidations.length, 0);

      sub2.unsubscribe();
      assert.equal(hub.hasActiveWatch(repo), false);
      await waitFor(() => hub.getStats().activeWatchers === 0, { label: 'idleGraceMs teardown' });
      assert.equal(hub.getStats().activeWatchers, 0);
      assert.equal(hub.getStats().subscribers, 0);
      assert.equal(invalidations.length, 1);
      assert.equal(invalidations[0].reason, 'teardown');
      assert.equal(fs.realpathSync(invalidations[0].repoRoot), fs.realpathSync(repo));

      hub.close();
      assert.equal(hub.getStats().activeWatchers, 0);
      assert.equal(hub.getStats().subscribers, 0);
    });

    it('detects linked worktree commits on slashed branch feat/build and emits canonicalized symlink repoRoot', async () => {
      const root = trackDir(makeTempDir());
      const mainRepo = path.join(root, 'main');
      const wtDir = path.join(root, 'wt');
      fs.mkdirSync(mainRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
      fs.writeFileSync(path.join(mainRepo, 'init.txt'), 'init\n');
      execFileSync('git', ['add', 'init.txt'], { cwd: mainRepo });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
      execFileSync('git', ['worktree', 'add', '-b', 'feat/build', wtDir], { cwd: mainRepo });

      const wtGitDir = resolveGitDir(wtDir);
      const commonDir = resolveGitCommonDir(wtGitDir);
      assert.equal(commonDir, fs.realpathSync(path.join(mainRepo, '.git')));

      const wtLink = path.join(root, 'wt-link');
      fs.symlinkSync(wtDir, wtLink);
      const canonicalWt = fs.realpathSync(wtDir);

      const events = [];
      const invalidations = [];
      const hub = trackHub(
        createChangeHub({
          debounceMs: 40,
          idleGraceMs: 50,
          onRepoInvalidated: (r, reason) => invalidations.push({ repoRoot: r, reason }),
        }),
      );

      const sub = hub.subscribe({ repoRoot: wtLink }, (ev) => events.push(ev));
      await waitForQuiet(() => events.length + invalidations.length);
      events.length = 0;
      invalidations.length = 0;

      // Write directly to the ref file under commonDir/refs/heads/feat/build
      const refFile = path.join(commonDir, 'refs', 'heads', 'feat', 'build');
      const curSha = fs.readFileSync(refFile, 'utf8').trim();
      await writeAndWait(
        (attempt) => fs.writeFileSync(refFile, `${distinctSha(curSha, attempt)}\n`),
        () => events.some((e) => e.scopes.includes('git') && !e.degraded),
        { label: 'git event on feat/build ref update' },
      );
      assert.ok(invalidations.some((i) => i.repoRoot === canonicalWt && i.reason === 'change'));

      // notifyMutation with symlink path also emits canonical repoRoot
      invalidations.length = 0;
      hub.notifyMutation({ scope: 'git', repoRoot: wtLink });
      assert.equal(invalidations.length, 1);
      assert.equal(invalidations[0].repoRoot, canonicalWt);

      sub.unsubscribe();
    });

    it('watches pre-existing .system_generated/ and promotes to .system_generated/swarm/ on updateTargets', async () => {
      const brainDir = trackDir(makeTempDir());
      const sysGen = path.join(brainDir, '.system_generated');
      const swarmDir = path.join(sysGen, 'swarm');
      fs.mkdirSync(sysGen, { recursive: true });

      const events = [];
      const hub = trackHub(createChangeHub({ debounceMs: 40, idleGraceMs: 50 }));
      const sub = hub.subscribe({ brainDir }, (ev) => events.push(ev));

      await waitForQuiet(() => events.length);
      events.length = 0;

      // Creating swarm/ inside already-existing .system_generated/ must fire swarm event
      await writeAndWait(
        (attempt) => {
          if (attempt > 0) {
            fs.rmSync(swarmDir, { recursive: true, force: true });
          }
          fs.mkdirSync(swarmDir, { recursive: true });
        },
        () => events.some((e) => e.scopes.includes('swarm') && !e.degraded),
        { label: 'swarm dir creation inside pre-existing .system_generated' },
      );

      // Promote via updateTargets and verify board.jsonl edits inside swarmDir fire
      sub.updateTargets({ brainDir });
      await waitForQuiet(() => events.length);
      events.length = 0;
      await writeAndWait(
        (attempt) => fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), `{"n":${attempt}}\n`),
        () => events.some((e) => e.scopes.includes('swarm') && !e.degraded),
        { label: 'board.jsonl event after swarm promotion' },
      );

      sub.unsubscribe();
    });

    it('notifyMutation matches conversationId null for context scope and increments revision with 0 subscribers', async () => {
      const hub = trackHub(createChangeHub({ debounceMs: 40, mutationDebounceMs: 10 }));
      const rev0 = hub.getRevision();

      // 0 matching subscribers still increments rev
      hub.notifyMutation({ scope: 'context', conversationId: 'nobody' });
      assert.equal(hub.getRevision(), rev0 + 1);

      const nullEvents = [];
      const convEvents = [];
      const subNull = hub.subscribe({ conversationId: null }, (ev) => nullEvents.push(ev));
      const subConv = hub.subscribe({ conversationId: 'conv-1' }, (ev) => convEvents.push(ev));

      hub.notifyMutation({ scope: 'context', conversationId: null });
      await waitFor(() => nullEvents.length === 1, {
        label: 'context event for null conversationId',
      });
      await delay(40);
      assert.deepEqual(nullEvents[0].scopes, ['context']);
      assert.equal(convEvents.length, 0);

      // swarm scope must NOT match null === null
      hub.notifyMutation({ scope: 'swarm', conversationId: null });
      await delay(50);
      assert.equal(nullEvents.length, 1);

      subNull.unsubscribe();
      subConv.unsubscribe();
    });

    it('degrades all repos sharing a failing commonDir/refs watch including late-joining worktree and retries failed non-degraded entries', async () => {
      const root = trackDir(makeTempDir());
      const mainRepo = path.join(root, 'main');
      const wtDir = path.join(root, 'wt');
      fs.mkdirSync(mainRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
      fs.writeFileSync(path.join(mainRepo, 'init.txt'), 'init\n');
      execFileSync('git', ['add', 'init.txt'], { cwd: mainRepo });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
      execFileSync('git', ['worktree', 'add', '-b', 'wt-branch', wtDir], { cwd: mainRepo });

      const canonicalMain = fs.realpathSync(mainRepo);
      const canonicalWt = fs.realpathSync(wtDir);
      const refsDir = fs.realpathSync(path.join(mainRepo, '.git', 'refs'));
      const dataDir = trackDir(makeTempDir());

      const origWatch = fs.watch;
      let failRefsRecursive = true;
      let failDataDirOnce = true;
      const retryCounts = new Map();

      fs.watch = function patchedWatch(target, options, listener) {
        const realTarget = fs.existsSync(target) ? fs.realpathSync(target) : target;
        if (realTarget === refsDir && options?.recursive && failRefsRecursive) {
          const err = new Error('recursive watch failed');
          err.code = 'ENOSPC';
          throw err;
        }
        if (realTarget === fs.realpathSync(dataDir) && failDataDirOnce) {
          failDataDirOnce = false;
          retryCounts.set('dataDir', (retryCounts.get('dataDir') ?? 0) + 1);
          const err = new Error('transient dataDir failure');
          err.code = 'EMFILE';
          throw err;
        }
        if (realTarget === fs.realpathSync(dataDir)) {
          retryCounts.set('dataDir', (retryCounts.get('dataDir') ?? 0) + 1);
        }
        return origWatch.call(fs, target, options, listener);
      };

      try {
        const invalidations = [];
        const hub = trackHub(
          createChangeHub({
            debounceMs: 40,
            idleGraceMs: 50,
            degradedFallbackMs: 5000,
            onRepoInvalidated: (r, reason) => invalidations.push({ repoRoot: r, reason }),
          }),
        );

        const sub1 = hub.subscribe({ repoRoot: mainRepo, dataDir }, () => {});
        assert.equal(hub.hasActiveWatch(canonicalMain), false);
        assert.equal(hub.getStats().degraded, true);
        assert.ok(
          invalidations.some((i) => i.repoRoot === canonicalMain && i.reason === 'teardown'),
          `expected teardown invalidation for mainRepo, got ${JSON.stringify(invalidations)}`,
        );

        // Late-joining worktree sharing already-degraded refs/heads must also be degraded
        // AND dataDir (non-degraded, watcher === null) should be retried on acquireWatch
        invalidations.length = 0;
        const sub2 = hub.subscribe({ repoRoot: wtDir, dataDir }, () => {});
        assert.equal(hub.hasActiveWatch(canonicalWt), false);
        assert.ok(
          invalidations.some((i) => i.repoRoot === canonicalWt && i.reason === 'teardown'),
          `expected teardown invalidation for late-joining wtDir, got ${JSON.stringify(invalidations)}`,
        );
        assert.equal(retryCounts.get('dataDir'), 2);

        sub1.unsubscribe();
        sub2.unsubscribe();
      } finally {
        fs.watch = origWatch;
      }
    });

    it('watches commonDir/refs recursively for linked worktrees including remotes and branches under logs/', async () => {
      const root = trackDir(makeTempDir());
      const mainRepo = path.join(root, 'main');
      const wtDir = path.join(root, 'wt');
      fs.mkdirSync(mainRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
      fs.writeFileSync(path.join(mainRepo, 'init.txt'), 'init\n');
      execFileSync('git', ['add', 'init.txt'], { cwd: mainRepo });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: mainRepo,
        encoding: 'utf8',
      }).trim();
      execFileSync('git', ['worktree', 'add', '-b', 'wt-branch', wtDir], { cwd: mainRepo });

      const events = [];
      const hub = trackHub(
        createChangeHub({ debounceMs: 40, idleGraceMs: 5000, degradedFallbackMs: 5000 }),
      );
      const sub = hub.subscribe({ repoRoot: wtDir }, (ev) => {
        events.push(ev);
      });

      try {
        await waitForQuiet(() => events.length);
        events.length = 0;

        // (a) Creating a remote ref under <main>/.git/refs/remotes/origin/remote-test fires git invalidation
        const remoteRefDir = path.join(mainRepo, '.git', 'refs', 'remotes', 'origin');
        fs.mkdirSync(remoteRefDir, { recursive: true });
        const remoteRefFile = path.join(remoteRefDir, 'remote-test');
        await writeAndWait(
          (attempt) =>
            fs.writeFileSync(remoteRefFile, `${distinctSha(headSha, attempt)}\n`, 'utf8'),
          () =>
            events.some(
              (ev) => !ev.degraded && (ev.scopes?.includes?.('git') || ev.scope === 'git'),
            ),
          { label: 'git invalidation for remote ref update' },
        );

        // (b) Creating a branch ref named logs/feature (<main>/.git/refs/heads/logs/feature) fires git invalidation
        // and creating a top-level ref under <main>/.git/refs/logs/feature is not swallowed by logs/ ignore
        await waitForQuiet(() => events.length);
        events.length = 0;
        const logsBranchDir = path.join(mainRepo, '.git', 'refs', 'logs');
        fs.mkdirSync(logsBranchDir, { recursive: true });
        const logsBranchRefFile = path.join(logsBranchDir, 'feature');
        await writeAndWait(
          (attempt) =>
            fs.writeFileSync(logsBranchRefFile, `${distinctSha(headSha, attempt)}\n`, 'utf8'),
          () =>
            events.some(
              (ev) => !ev.degraded && (ev.scopes?.includes?.('git') || ev.scope === 'git'),
            ),
          { label: 'git invalidation for refs/logs/feature update' },
        );

        // Also verify heads/logs/feature works
        await waitForQuiet(() => events.length);
        events.length = 0;
        const headsLogsDir = path.join(mainRepo, '.git', 'refs', 'heads', 'logs');
        fs.mkdirSync(headsLogsDir, { recursive: true });
        const headsLogsRefFile = path.join(headsLogsDir, 'feature');
        await writeAndWait(
          (attempt) =>
            fs.writeFileSync(headsLogsRefFile, `${distinctSha(headSha, attempt)}\n`, 'utf8'),
          () =>
            events.some(
              (ev) => !ev.degraded && (ev.scopes?.includes?.('git') || ev.scope === 'git'),
            ),
          { label: 'git invalidation for refs/heads/logs/feature update' },
        );

        assert.equal(isIgnoredWatchPath('.git/logs/HEAD'), true);
      } finally {
        sub.unsubscribe();
      }
    });

    it('isolates worker worktree edits to worktree scope and onWorktreeInvalidated without triggering onRepoInvalidated', async () => {
      const root = trackDir(makeTempDir());
      const mainRepo = path.join(root, 'main');
      const wtDir = path.join(root, 'wt-worker');
      fs.mkdirSync(mainRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
      fs.writeFileSync(path.join(mainRepo, 'init.txt'), 'init\n');
      execFileSync('git', ['add', 'init.txt'], { cwd: mainRepo });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
      execFileSync('git', ['worktree', 'add', '-b', 'worker/isolated', wtDir], { cwd: mainRepo });

      const realMain = fs.realpathSync(mainRepo);
      const realWt = fs.realpathSync(wtDir);
      const wtGitDir = resolveGitDir(realWt);
      assert.ok(wtGitDir, 'linked worktree git dir should resolve');
      fs.mkdirSync(path.join(realWt, 'node_modules'), { recursive: true });

      const events = [];
      const repoInvalidations = [];
      const wtInvalidations = [];
      const hub = trackHub(
        createChangeHub({
          debounceMs: 40,
          idleGraceMs: 40,
          onRepoInvalidated: (r, reason) => repoInvalidations.push({ repoRoot: r, reason }),
          onWorktreeInvalidated: (r, w, reason) =>
            wtInvalidations.push({ repoRoot: r, worktreePath: w, reason }),
        }),
      );

      const sub = hub.subscribe({ repoRoot: mainRepo, worktreePaths: [wtDir] }, (ev) =>
        events.push(ev),
      );
      assert.equal(hub.hasActiveWatch(mainRepo), true);
      assert.equal(hub.hasActiveWorktreeWatch(wtDir), true);

      try {
        await waitForQuiet(() => events.length + repoInvalidations.length + wtInvalidations.length);
        events.length = 0;
        repoInvalidations.length = 0;
        wtInvalidations.length = 0;

        // Ignored noise path inside worktree must not fire worktree or repo invalidations
        fs.writeFileSync(path.join(realWt, 'node_modules', 'noise.js'), 'ignored\n');
        await delay(250);
        assert.equal(events.length, 0);
        assert.equal(repoInvalidations.length, 0);
        assert.equal(wtInvalidations.length, 0);

        // Tracked file edit inside worktree emits scope 'worktree' and onWorktreeInvalidated only
        await writeAndWait(
          (attempt) =>
            fs.writeFileSync(path.join(realWt, 'worker-file.txt'), `hello worker ${attempt}\n`),
          () => events.some((e) => !e.degraded && e.scopes.includes('worktree')),
          { label: 'worktree scope event' },
        );
        await waitForQuiet(() => events.length + repoInvalidations.length + wtInvalidations.length);

        assert.deepEqual(events[0].scopes, ['worktree']);
        assert.equal(events[0].degraded, false);
        assert.equal(repoInvalidations.length, 0);
        assert.ok(
          wtInvalidations.some(
            (item) =>
              item.repoRoot === realMain &&
              item.worktreePath === realWt &&
              item.reason === 'change',
          ),
        );

        // Linked worktree gitdir update (e.g. git add updating index) also stays scoped to worktree
        events.length = 0;
        repoInvalidations.length = 0;
        wtInvalidations.length = 0;
        await writeAndWait(
          (attempt) => {
            if (attempt > 0) {
              fs.writeFileSync(
                path.join(realWt, 'worker-file.txt'),
                `hello worker git ${attempt}\n`,
              );
            }
            execFileSync('git', ['add', 'worker-file.txt'], { cwd: realWt });
          },
          () => events.some((e) => !e.degraded && e.scopes.includes('worktree')),
          { label: 'worktree gitdir event' },
        );
        await waitForQuiet(() => events.length + repoInvalidations.length + wtInvalidations.length);

        assert.ok(events.every((e) => e.scopes.every((s) => s === 'worktree')));
        assert.equal(repoInvalidations.length, 0);
        assert.ok(
          wtInvalidations.some((item) => item.worktreePath === realWt && item.reason === 'change'),
        );

        // Removing worktree from targets marks hasActiveWorktreeWatch false and emits teardown
        wtInvalidations.length = 0;
        sub.updateTargets({ worktreePaths: [] });
        assert.equal(hub.hasActiveWorktreeWatch(wtDir), false);
        assert.equal(hub.hasActiveWatch(mainRepo), true);
        await waitFor(
          () =>
            wtInvalidations.some(
              (item) => item.worktreePath === realWt && item.reason === 'teardown',
            ),
          { label: 'worktree teardown invalidation' },
        );
      } finally {
        sub.unsubscribe();
      }
    });

    it('short-circuits steady-state updateTargets with zero sync fs calls, updates conversationId in place, and respects pending promotions and degraded recovery', async () => {
      const root = trackDir(makeTempDir());
      const repo = path.join(root, 'repo');
      const wt = path.join(root, 'wt');
      fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
      const dataDir = trackDir(makeTempDir());
      const reviewDir = path.join(dataDir, 'reviews', 'repo-key', 'main');
      const brainDir = trackDir(makeTempDir());
      const swarmDir = path.join(brainDir, '.system_generated', 'swarm');

      const events = [];
      const hub = trackHub(
        createChangeHub({ debounceMs: 40, mutationDebounceMs: 10, idleGraceMs: 50 }),
      );

      // Start with reviewDir, swarmDir, and wt missing on disk -> hasPendingPromotion must be true
      const sub = hub.subscribe(
        {
          repoRoot: repo,
          conversationId: 'conv-1',
          dataDir,
          reviewDir,
          brainDir,
          worktreePaths: [wt],
        },
        (ev) => events.push(ev),
      );
      assert.equal(sub.hasPendingPromotion(), true);

      // Create missing directories and promote via updateTargets with identical path strings
      fs.mkdirSync(wt, { recursive: true });
      fs.mkdirSync(reviewDir, { recursive: true });
      fs.mkdirSync(swarmDir, { recursive: true });
      sub.updateTargets({
        repoRoot: repo,
        conversationId: 'conv-1',
        dataDir,
        reviewDir,
        brainDir,
        worktreePaths: [wt],
      });
      assert.equal(sub.hasPendingPromotion(), false);

      // Spy on fs.realpathSync, fs.statSync, and fs.readFileSync during steady-state no-op updates
      const origRealpathSync = fs.realpathSync;
      const origStatSync = fs.statSync;
      const origReadFileSync = fs.readFileSync;
      let realpathCalls = 0;
      let statCalls = 0;
      let readFileCalls = 0;

      fs.realpathSync = function spiedRealpathSync(...args) {
        realpathCalls += 1;
        return origRealpathSync.apply(this, args);
      };
      fs.statSync = function spiedStatSync(...args) {
        statCalls += 1;
        return origStatSync.apply(this, args);
      };
      fs.readFileSync = function spiedReadFileSync(...args) {
        readFileCalls += 1;
        return origReadFileSync.apply(this, args);
      };

      try {
        // 1) Identical watch-affecting fields -> zero sync fs calls
        sub.updateTargets({
          repoRoot: repo,
          conversationId: 'conv-1',
          dataDir,
          reviewDir,
          brainDir,
          worktreePaths: [wt],
        });
        assert.equal(realpathCalls, 0);
        assert.equal(statCalls, 0);
        assert.equal(readFileCalls, 0);

        // 2) conversationId-only change -> zero sync fs calls, updates conversationId in place
        sub.updateTargets({ conversationId: 'conv-2' });
        assert.equal(realpathCalls, 0);
        assert.equal(statCalls, 0);
        assert.equal(readFileCalls, 0);

        // 3) Changing a watch-affecting field (worktreePaths) triggers rebuild
        sub.updateTargets({ worktreePaths: [] });
        assert.ok(realpathCalls + statCalls > 0, 'expected rebuild when worktreePaths changes');
        assert.equal(sub.hasPendingPromotion(), false);
      } finally {
        fs.realpathSync = origRealpathSync;
        fs.statSync = origStatSync;
        fs.readFileSync = origReadFileSync;
      }

      // Verify conversationId updated in place routes context mutations to the new id
      await waitForQuiet(() => events.length);
      events.length = 0;
      hub.notifyMutation({ scope: 'context', conversationId: 'conv-1' });
      await delay(40);
      assert.equal(events.length, 0);

      hub.notifyMutation({ scope: 'context', conversationId: 'conv-2' });
      await waitFor(() => events.some((e) => e.scopes.includes('context')), {
        label: 'context mutation routed to updated conversationId',
      });

      sub.unsubscribe();

      // 4) Degraded subscriber must NOT short-circuit updateTargets so recovery can run
      const degradedRepo = trackDir(makeTempDir());
      fs.mkdirSync(path.join(degradedRepo, '.git', 'refs', 'heads'), { recursive: true });
      const origWatch = fs.watch;
      fs.watch = function failingWatch(target, options, listener) {
        if (options?.recursive) {
          const err = new Error('simulated ENOSPC');
          err.code = 'ENOSPC';
          throw err;
        }
        return origWatch.call(fs, target, options, listener);
      };

      let degradedSub;
      try {
        degradedSub = hub.subscribe({ repoRoot: degradedRepo }, () => {});
        assert.equal(hub.getStats().degraded, true);
        assert.equal(degradedSub.hasPendingPromotion(), false);

        realpathCalls = 0;
        statCalls = 0;
        fs.realpathSync = function spiedRealpathSync(...args) {
          realpathCalls += 1;
          return origRealpathSync.apply(this, args);
        };
        fs.statSync = function spiedStatSync(...args) {
          statCalls += 1;
          return origStatSync.apply(this, args);
        };
        degradedSub.updateTargets({ repoRoot: degradedRepo });
        assert.ok(
          realpathCalls + statCalls > 0,
          'degraded subscriber must not short-circuit updateTargets',
        );
      } finally {
        fs.watch = origWatch;
        fs.realpathSync = origRealpathSync;
        fs.statSync = origStatSync;
        degradedSub?.unsubscribe();
      }
    });

    it('detects turns.json written in an existing stateDir with state scope', async () => {
      const dataDir = trackDir(makeTempDir());
      const stateDir = path.join(dataDir, 'state', 'repo-hash', 'main-abc123');
      fs.mkdirSync(stateDir, { recursive: true });

      const events = [];
      const hub = trackHub(createChangeHub({ debounceMs: 40, idleGraceMs: 50 }));
      const sub = hub.subscribe({ dataDir, stateDir }, (ev) => events.push(ev));
      assert.equal(sub.hasPendingPromotion(), false);

      await waitForQuiet(() => events.length);
      events.length = 0;
      await writeAndWait(
        (attempt) =>
          fs.writeFileSync(
            path.join(stateDir, 'turns.json'),
            JSON.stringify({ turns: [], attempt }),
          ),
        () => events.some((e) => e.scopes.includes('state') && !e.degraded),
        { label: 'stateDir turns.json state event' },
      );
      assert.ok(events[0].scopes.includes('state'));
      assert.equal(events[0].degraded, false);

      sub.unsubscribe();
    });

    it('sets hasPendingPromotion when stateDir is missing, emits state event on create, and promotes on updateTargets', async () => {
      const dataDir = trackDir(makeTempDir());
      const stateDir = path.join(dataDir, 'state', 'repo-hash', 'feat-new');

      const events = [];
      const hub = trackHub(createChangeHub({ debounceMs: 40, idleGraceMs: 50 }));
      const sub = hub.subscribe({ dataDir, stateDir }, (ev) => events.push(ev));
      assert.equal(sub.hasPendingPromotion(), true);

      await waitForQuiet(() => events.length);
      events.length = 0;

      // Creating stateDir triggers ancestor watcher state event
      fs.mkdirSync(stateDir, { recursive: true });
      await writeAndWait(
        (attempt) =>
          fs.writeFileSync(
            path.join(stateDir, 'turns.json'),
            JSON.stringify({ version: 1, attempt }),
          ),
        () => events.some((e) => e.scopes.includes('state') && !e.degraded),
        { label: 'ancestor state event when stateDir is created' },
      );

      // Promote watch to exact stateDir
      sub.updateTargets({ stateDir });
      assert.equal(sub.hasPendingPromotion(), false);

      await waitForQuiet(() => events.length);
      events.length = 0;
      await writeAndWait(
        (attempt) =>
          fs.writeFileSync(
            path.join(stateDir, 'turns.json'),
            JSON.stringify({ version: 1, n: 2, attempt }),
          ),
        () => events.some((e) => e.scopes.includes('state') && !e.degraded),
        { label: 'promoted stateDir turns.json state event' },
      );

      sub.unsubscribe();
    });

    it('updates watched targets when stateDir changes rather than short-circuiting in sameWatchTargets', async () => {
      const dataDir = trackDir(makeTempDir());
      const stateDirA = path.join(dataDir, 'state', 'repo-hash', 'main-111111');
      const stateDirB = path.join(dataDir, 'state', 'repo-hash', 'feat-222222');
      fs.mkdirSync(stateDirA, { recursive: true });
      fs.mkdirSync(stateDirB, { recursive: true });

      const events = [];
      const hub = trackHub(createChangeHub({ debounceMs: 40, idleGraceMs: 50 }));
      const sub = hub.subscribe({ dataDir, stateDir: stateDirA }, (ev) => events.push(ev));
      assert.equal(sub.hasPendingPromotion(), false);

      // Switch branch stateDir
      sub.updateTargets({ stateDir: stateDirB });
      assert.equal(sub.hasPendingPromotion(), false);

      await waitForQuiet(() => events.length);
      events.length = 0;

      // Old stateDirA must no longer trigger state events
      fs.writeFileSync(path.join(stateDirA, 'turns.json'), JSON.stringify({ branch: 'main' }));
      await delay(250);
      assert.equal(events.length, 0);

      // New stateDirB must trigger state events
      await writeAndWait(
        (attempt) =>
          fs.writeFileSync(
            path.join(stateDirB, 'turns.json'),
            JSON.stringify({ branch: 'feat', attempt }),
          ),
        () => events.some((e) => e.scopes.includes('state') && !e.degraded),
        { label: 'switched stateDirB turns.json state event' },
      );

      sub.unsubscribe();
    });
  });
});
