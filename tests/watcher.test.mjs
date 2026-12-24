import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveGitDir,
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
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function waitFor(predicate, { timeoutMs = 2500, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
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
          debounceMs: 60,
          mutationDebounceMs: 10,
          idleGraceMs: 50,
        }),
      );
      const unsubInv = hub.onRepoInvalidated((repoRoot, reason) => {
        invalidations.push({ repoRoot, reason });
      });

      const sub = hub.subscribe({ repoRoot: repo }, (ev) => events.push(ev));
      assert.equal(hub.hasActiveWatch(repo), true);

      // Give FSEvents a moment to replay initial mkdirSync events, then clear
      await delay(200);
      events.length = 0;
      invalidations.length = 0;

      // Write to an ignored path first
      fs.writeFileSync(path.join(repo, 'node_modules', 'x.js'), 'ignored\n');
      await delay(160);
      assert.equal(events.length, 0);
      assert.equal(invalidations.length, 0);

      // Rapidly write to tracked source file twice -> should coalesce into 1 git event
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 2;\n');

      await waitFor(() => events.length >= 1, { label: 'coalesced git event' });
      await delay(120);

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

      await delay(100);
      fs.writeFileSync(path.join(reviewDir, 'round-1-result.json'), JSON.stringify({ ok: true }));

      await waitFor(() => events.length >= 1, { label: 'reviewDir state event' });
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

      await delay(100);
      fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n');
      await waitFor(() => events.some((e) => e.scopes.includes('git')), {
        label: 'git event after updateTargets',
      });

      // Now create reviewDir and .system_generated/swarm and promote via updateTargets
      fs.mkdirSync(reviewDir, { recursive: true });
      const swarmDir = path.join(brainDir, '.system_generated', 'swarm');
      fs.mkdirSync(swarmDir, { recursive: true });
      sub.updateTargets({ repoRoot: repo, reviewDir, brainDir });

      await delay(100);
      events.length = 0;
      fs.writeFileSync(path.join(reviewDir, 'round-2-result.json'), '{}');
      await waitFor(() => events.some((e) => e.scopes.includes('state')), {
        label: 'promoted reviewDir state event',
      });

      events.length = 0;
      fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), '{}\n');
      await waitFor(() => events.some((e) => e.scopes.includes('swarm')), {
        label: 'promoted swarm event',
      });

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
      await delay(200);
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
      await delay(200);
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
  });
});
