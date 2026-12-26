import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  clearGitRepoRootCache,
  resolveGitRepoRoot,
  resolveGitRepoRootAsync,
} from '../src/index.mjs';

function makeTempDir(prefix = 'plugin-utils-git-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

test('1. resolveGitRepoRootAsync matches resolveGitRepoRoot for main repo, linked worktree, nested subdir, and non-git dir', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('plugin-utils-wt-');
  t.after(() => {
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const mainRepo = join(root, 'main-repo');
  const wtDir = join(root, 'feat-wt');
  const nonGitDir = join(root, 'plain-dir');
  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(nonGitDir, { recursive: true });

  git(mainRepo, ['init']);
  writeFileSync(join(mainRepo, 'README.md'), '# hello\n', 'utf8');
  git(mainRepo, ['add', 'README.md']);
  git(mainRepo, ['commit', '-m', 'init']);
  git(mainRepo, ['worktree', 'add', wtDir, '-b', 'feat-wt']);

  const nestedDir = join(wtDir, 'src', 'deep');
  mkdirSync(nestedDir, { recursive: true });

  const expectedMain = realpathSync(mainRepo);
  for (const dir of [mainRepo, wtDir, nestedDir]) {
    assert.equal(resolveGitRepoRoot(dir), expectedMain);
    assert.equal(await resolveGitRepoRootAsync(dir), expectedMain);
  }

  assert.equal(resolveGitRepoRoot(nonGitDir), null);
  assert.equal(await resolveGitRepoRootAsync(nonGitDir), null);
});

test('2. resolveGitRepoRootAsync reuses cached entries within TTL and clearGitRepoRootCache resets cache', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('plugin-utils-cache-');
  t.after(() => {
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init']);

  let spawns = 0;
  const countingExecFile = (file, args, opts, cb) => {
    spawns += 1;
    return execFile(file, args, opts, cb);
  };

  const expected = realpathSync(repoDir);
  const first = await resolveGitRepoRootAsync(repoDir, { execFileImpl: countingExecFile });
  const second = await resolveGitRepoRootAsync(repoDir, { execFileImpl: countingExecFile });
  const third = await resolveGitRepoRootAsync(repoDir, { execFileImpl: countingExecFile });

  assert.equal(first, expected);
  assert.equal(second, expected);
  assert.equal(third, expected);
  assert.equal(spawns, 1);

  clearGitRepoRootCache();
  const afterClear = await resolveGitRepoRootAsync(repoDir, { execFileImpl: countingExecFile });
  assert.equal(afterClear, expected);
  assert.equal(spawns, 2);
});

test('3. resolveGitRepoRootAsync refreshes entries after TTL expiry', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('plugin-utils-ttl-');
  t.after(() => {
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const dir = join(root, 'project');
  mkdirSync(dir, { recursive: true });
  const realDir = realpathSync(dir);

  let clock = 1_000;
  let spawns = 0;
  const fakeExecFile = (_file, _args, _opts, cb) => {
    spawns += 1;
    queueMicrotask(() => cb(null, `${realDir}\n${join(realDir, '.git')}\n`, ''));
  };

  const r1 = await resolveGitRepoRootAsync(dir, {
    ttlMs: 5_000,
    now: () => clock,
    execFileImpl: fakeExecFile,
  });
  assert.equal(r1, realDir);
  assert.equal(spawns, 1);

  clock += 4_999;
  const r2 = await resolveGitRepoRootAsync(dir, {
    ttlMs: 5_000,
    now: () => clock,
    execFileImpl: fakeExecFile,
  });
  assert.equal(r2, realDir);
  assert.equal(spawns, 1);

  clock += 1;
  const r3 = await resolveGitRepoRootAsync(dir, {
    ttlMs: 5_000,
    now: () => clock,
    execFileImpl: fakeExecFile,
  });
  assert.equal(r3, realDir);
  assert.equal(spawns, 2);
});

test('4. resolveGitRepoRootAsync enforces bounded LRU eviction and refreshes recency on hits', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('plugin-utils-lru-');
  t.after(() => {
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const dirA = join(root, 'a');
  const dirB = join(root, 'b');
  const dirC = join(root, 'c');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(dirC, { recursive: true });

  const counts = new Map();
  const fakeExecFile = (_file, args, _opts, cb) => {
    const cwd = args[1];
    counts.set(cwd, (counts.get(cwd) ?? 0) + 1);
    queueMicrotask(() => cb(null, `${cwd}\n${join(cwd, '.git')}\n`, ''));
  };

  const opts = { maxEntries: 2, ttlMs: 30_000, execFileImpl: fakeExecFile };
  const realA = realpathSync(dirA);
  const realB = realpathSync(dirB);
  const realC = realpathSync(dirC);

  await resolveGitRepoRootAsync(dirA, opts);
  await resolveGitRepoRootAsync(dirB, opts);
  // Touch A so B becomes the least-recently-used entry.
  await resolveGitRepoRootAsync(dirA, opts);
  // Inserting C must evict B while keeping A.
  await resolveGitRepoRootAsync(dirC, opts);

  assert.equal(counts.get(realA), 1);
  assert.equal(counts.get(realB), 1);
  assert.equal(counts.get(realC), 1);

  // A is still cached (no new spawn), while B was evicted (new spawn).
  await resolveGitRepoRootAsync(dirA, opts);
  assert.equal(counts.get(realA), 1);

  await resolveGitRepoRootAsync(dirB, opts);
  assert.equal(counts.get(realB), 2);
});

test('5. resolveGitRepoRootAsync deduplicates concurrent in-flight lookups for the same directory', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('plugin-utils-inflight-');
  t.after(() => {
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const dir = join(root, 'concurrent-repo');
  mkdirSync(dir, { recursive: true });
  const realDir = realpathSync(dir);

  let spawns = 0;
  const delayedExecFile = (_file, _args, _opts, cb) => {
    spawns += 1;
    setTimeout(() => cb(null, `${realDir}\n${join(realDir, '.git')}\n`, ''), 25);
  };

  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      resolveGitRepoRootAsync(dir, { execFileImpl: delayedExecFile }),
    ),
  );

  assert.equal(spawns, 1);
  for (const res of results) {
    assert.equal(res, realDir);
  }
});

test('6. resolveGitRepoRootAsync does not cache transient process errors, but caches explicit non-git exits', async (t) => {
  clearGitRepoRootCache();
  const root = makeTempDir('plugin-utils-errors-');
  t.after(() => {
    clearGitRepoRootCache();
    rmSync(root, { recursive: true, force: true });
  });

  const transientDir = join(root, 'transient');
  const nonGitDir = join(root, 'non-git');
  mkdirSync(transientDir, { recursive: true });
  mkdirSync(nonGitDir, { recursive: true });
  const realTransient = realpathSync(transientDir);

  let transientAttempts = 0;
  const transientThenOkExecFile = (_file, _args, _opts, cb) => {
    transientAttempts += 1;
    if (transientAttempts === 1) {
      const err = new Error('spawn git EAGAIN');
      err.code = 'EAGAIN';
      queueMicrotask(() => cb(err, '', ''));
      return;
    }
    queueMicrotask(() => cb(null, `${realTransient}\n${join(realTransient, '.git')}\n`, ''));
  };

  // First call hits EAGAIN -> returns null without caching.
  const firstTransient = await resolveGitRepoRootAsync(transientDir, {
    execFileImpl: transientThenOkExecFile,
  });
  assert.equal(firstTransient, null);
  assert.equal(transientAttempts, 1);

  // Second call retries and succeeds, then caches.
  const secondTransient = await resolveGitRepoRootAsync(transientDir, {
    execFileImpl: transientThenOkExecFile,
  });
  assert.equal(secondTransient, realTransient);
  assert.equal(transientAttempts, 2);

  // Third call hits cache.
  const thirdTransient = await resolveGitRepoRootAsync(transientDir, {
    execFileImpl: transientThenOkExecFile,
  });
  assert.equal(thirdTransient, realTransient);
  assert.equal(transientAttempts, 2);

  // Non-git exit code 128 IS cached as null.
  let nonGitSpawns = 0;
  const nonGitExecFile = (_file, _args, _opts, cb) => {
    nonGitSpawns += 1;
    const err = new Error('Command failed');
    err.code = 128;
    err.killed = false;
    err.signal = null;
    queueMicrotask(() =>
      cb(err, '', 'fatal: not a git repository (or any of the parent directories): .git\n'),
    );
  };

  assert.equal(await resolveGitRepoRootAsync(nonGitDir, { execFileImpl: nonGitExecFile }), null);
  assert.equal(await resolveGitRepoRootAsync(nonGitDir, { execFileImpl: nonGitExecFile }), null);
  assert.equal(nonGitSpawns, 1);
});
