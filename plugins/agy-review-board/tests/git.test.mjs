import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EMPTY_TREE_SHA,
  MAX_IMAGE_BLOB_BYTES,
  isVanishedError,
  probeWorkingTreeFile,
  readFileBlob,
  assertSafeRef,
  runGit,
  runGitBuffer,
  isUnbornHead,
  detectGitRoots,
  resolveCommitOrNull,
  resolveBaseRef,
  listCommits,
  resolveCommitShas,
  getBranchDiffSummary,
  getFilePatch,
  getFilePatchesBatch,
  listVerifiedWorktrees,
  getWorktreeChanges,
  normalizeNoIndexPatchHeader,
  getSnapshotDiffSummary,
  getSnapshotFilePatch,
  getSnapshotFilePatchesBatch,
  readSnapshotFileBlob,
} from '../sidecars/review/lib/git.mjs';
import {
  captureRepoState,
  createTurnStore,
  MAX_TURN_BLOB_BYTES,
} from '../sidecars/review/lib/turns.mjs';

function gitSync(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(dir, branch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', branch]);
  gitSync(dir, ['config', 'user.name', 'Test User']);
  gitSync(dir, ['config', 'user.email', 'test@example.com']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
}

function commitFile(dir, relPath, content, message, dateIso) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  gitSync(dir, ['add', '--', relPath]);
  const env = { ...process.env };
  if (dateIso) {
    env.GIT_AUTHOR_DATE = dateIso;
    env.GIT_COMMITTER_DATE = dateIso;
  }
  execFileSync('git', ['commit', '-m', message], { cwd: dir, encoding: 'utf8', env });
  return gitSync(dir, ['rev-parse', 'HEAD']);
}

describe('git.mjs', () => {
  let tmpRoot;
  let mainRepo;
  let mainBaseSha;
  let featCommit1;
  let featCommit2;
  let featCommit3;
  let unbornRepo;
  let singleBranchRepo;
  let singleC1;
  let singleC2;
  let nonGitDir;
  let wtPath;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-git-test-'));

    // 1. Main repo with main branch + feature branch covering A/M/R/D/binary
    mainRepo = path.join(tmpRoot, 'main-repo');
    initRepo(mainRepo, 'main');
    mainBaseSha = commitFile(
      mainRepo,
      'keep.txt',
      'line1\nline2\nline3\n',
      'initial main commit',
      '2026-01-01T10:00:00Z',
    );
    commitFile(
      mainRepo,
      'to-delete.txt',
      'bye line 1\nbye line 2\n',
      'add to-delete',
      '2026-01-01T10:01:00Z',
    );
    commitFile(
      mainRepo,
      'old-name.txt',
      'rename me\nline two\nline three\n',
      'add old-name',
      '2026-01-01T10:02:00Z',
    );
    mainBaseSha = gitSync(mainRepo, ['rev-parse', 'HEAD']);

    gitSync(mainRepo, ['checkout', '-b', 'feat/review']);
    featCommit1 = commitFile(
      mainRepo,
      'added.txt',
      'hello\nworld\n',
      'feat: add file',
      '2026-01-01T11:00:00Z',
    );

    // Modify keep.txt and add binary file
    fs.writeFileSync(path.join(mainRepo, 'keep.txt'), 'line1\nline2-edited\nline3\nline4\n');
    const binBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    fs.writeFileSync(path.join(mainRepo, 'image.bin'), binBuf);
    gitSync(mainRepo, ['add', '--', 'keep.txt', 'image.bin']);
    execFileSync('git', ['commit', '-m', 'feat: modify keep and add binary'], {
      cwd: mainRepo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-01-01T11:01:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T11:01:00Z',
      },
    });
    featCommit2 = gitSync(mainRepo, ['rev-parse', 'HEAD']);

    // Rename old-name.txt -> new-name.txt and delete to-delete.txt
    gitSync(mainRepo, ['mv', 'old-name.txt', 'new-name.txt']);
    gitSync(mainRepo, ['rm', 'to-delete.txt']);
    execFileSync('git', ['commit', '-m', 'feat: rename and delete'], {
      cwd: mainRepo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-01-01T11:02:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T11:02:00Z',
      },
    });
    featCommit3 = gitSync(mainRepo, ['rev-parse', 'HEAD']);

    // 2. Unborn repo (no commits yet)
    unbornRepo = path.join(tmpRoot, 'unborn-repo');
    initRepo(unbornRepo, 'main');

    // 3. Single-branch repo (only main, no remote)
    singleBranchRepo = path.join(tmpRoot, 'single-branch-repo');
    initRepo(singleBranchRepo, 'main');
    singleC1 = commitFile(
      singleBranchRepo,
      'first.txt',
      'alpha\nbeta\n',
      'single: first',
      '2026-01-02T10:00:00Z',
    );
    singleC2 = commitFile(
      singleBranchRepo,
      'second.txt',
      'gamma\n',
      'single: second',
      '2026-01-02T10:01:00Z',
    );

    // 4. Non-git directory
    nonGitDir = path.join(tmpRoot, 'not-a-repo');
    fs.mkdirSync(nonGitDir, { recursive: true });

    // 5. Worktree path
    wtPath = path.join(tmpRoot, 'wt-worker-1');
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('exports the canonical EMPTY_TREE_SHA constant', () => {
    assert.equal(EMPTY_TREE_SHA, '4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });

  describe('assertSafeRef', () => {
    it('rejects non-string, empty, leading -, NUL, whitespace, and control chars with INVALID_REF', () => {
      for (const bad of [
        null,
        undefined,
        123,
        '',
        '-n',
        '--exec=whoami',
        'main\0bad',
        'main branch',
        'main\t1',
        'main\nHEAD',
        'main\x7f',
        '^HEAD',
        '^main',
      ]) {
        assert.throws(
          () => assertSafeRef(bad, 'baseRef'),
          (err) => err && err.code === 'INVALID_REF',
          `expected INVALID_REF for ${JSON.stringify(bad)}`,
        );
      }
    });

    it('accepts valid git rev expressions', () => {
      assert.doesNotThrow(() => assertSafeRef('origin/main'));
      assert.doesNotThrow(() => assertSafeRef('HEAD~1'));
      assert.doesNotThrow(() => assertSafeRef('main^'));
      assert.doesNotThrow(() => assertSafeRef(featCommit1));
    });
  });

  describe('runGit', () => {
    it('returns stdout and stderr on success', async () => {
      const res = await runGit(mainRepo, ['rev-parse', '--abbrev-ref', 'HEAD']);
      assert.equal(res.stdout.trim(), 'feat/review');
      assert.equal(typeof res.stderr, 'string');
    });

    it('rejects with structured error containing exit code and stderr on failure', async () => {
      await assert.rejects(
        () => runGit(mainRepo, ['rev-parse', '--verify', 'does-not-exist-ref']),
        (err) => {
          assert.ok(err instanceof Error);
          assert.ok(err.code !== undefined && err.code !== 0);
          assert.equal(typeof err.stderr, 'string');
          assert.ok(err.stderr.length > 0);
          return true;
        },
      );
    });
  });

  describe('detectGitRoots', () => {
    it('deduplicates nested paths, skips non-git dirs, and handles unborn HEAD', async () => {
      const nestedDir = path.join(mainRepo, 'nested-sub');
      fs.mkdirSync(nestedDir, { recursive: true });

      const roots = await detectGitRoots([
        mainRepo,
        nestedDir,
        nonGitDir,
        path.join(tmpRoot, 'missing-dir'),
        unbornRepo,
      ]);

      assert.equal(roots.length, 2);
      const realMain = fs.realpathSync(mainRepo);
      const realUnborn = fs.realpathSync(unbornRepo);

      const mainEntry = roots.find((r) => r.repoRoot === realMain);
      assert.ok(mainEntry);
      assert.equal(mainEntry.name, path.basename(realMain));
      assert.equal(mainEntry.branch, 'feat/review');
      assert.equal(mainEntry.headSha, featCommit3);

      const unbornEntry = roots.find((r) => r.repoRoot === realUnborn);
      assert.ok(unbornEntry);
      assert.equal(unbornEntry.branch, 'main');
      assert.equal(unbornEntry.headSha, null);
    });

    it('returns stable branch "HEAD" when HEAD is detached, even across new commits', async () => {
      const detachedRepo = path.join(tmpRoot, 'detached-repo');
      initRepo(detachedRepo, 'main');
      const c1 = commitFile(detachedRepo, 'a.txt', 'one\n', 'first');
      gitSync(detachedRepo, ['checkout', '--detach', c1]);

      const [r1] = await detectGitRoots([detachedRepo]);
      assert.equal(r1.branch, 'HEAD');
      assert.equal(r1.headSha, c1);

      const c2 = commitFile(detachedRepo, 'b.txt', 'two\n', 'second');
      const [r2] = await detectGitRoots([detachedRepo]);
      assert.equal(r2.branch, 'HEAD');
      assert.equal(r2.headSha, c2);
    });
  });

  describe('resolveBaseRef', () => {
    it('enforces strict priority: overrideBaseRef > recordedBaseSha > fork-point > merge-base > empty-tree', async () => {
      // 1. override wins over recorded and fork-point, while still exposing autoBase and grouped refs
      const byOverride = await resolveBaseRef(mainRepo, {
        overrideBaseRef: featCommit1,
        recordedBaseSha: featCommit2,
      });
      assert.equal(byOverride.source, 'override');
      assert.equal(byOverride.baseRef, featCommit1);
      assert.equal(byOverride.baseSha, featCommit1);
      assert.ok(Array.isArray(byOverride.availableRefs));
      assert.ok(byOverride.availableRefs.includes('main'));
      assert.ok(Array.isArray(byOverride.localRefs));
      assert.ok(byOverride.localRefs.includes('main'));
      assert.ok(Array.isArray(byOverride.remoteRefs));
      assert.deepEqual(byOverride.autoBase, {
        baseRef: featCommit2,
        baseSha: featCommit2,
        source: 'recorded',
      });

      // 2. recorded wins over fork-point when it is an ancestor of HEAD
      const byRecorded = await resolveBaseRef(mainRepo, {
        recordedBaseSha: featCommit1,
      });
      assert.equal(byRecorded.source, 'recorded');
      assert.equal(byRecorded.baseRef, featCommit1);
      assert.equal(byRecorded.baseSha, featCommit1);
      assert.deepEqual(byRecorded.autoBase, {
        baseRef: featCommit1,
        baseSha: featCommit1,
        source: 'recorded',
      });

      // 3. fork-point resolves branch creation point on locally created feature branch
      const byForkPoint = await resolveBaseRef(mainRepo, {});
      assert.equal(byForkPoint.source, 'fork-point');
      assert.equal(byForkPoint.baseRef, 'main');
      assert.equal(byForkPoint.baseSha, mainBaseSha);
      assert.deepEqual(byForkPoint.autoBase, {
        baseRef: 'main',
        baseSha: mainBaseSha,
        source: 'fork-point',
      });

      // 4. empty-tree fallback on single-branch repo (only main, no remote)
      const bySingle = await resolveBaseRef(singleBranchRepo, {});
      assert.equal(bySingle.source, 'empty-tree');
      assert.equal(bySingle.baseSha, EMPTY_TREE_SHA);

      // 5. empty-tree fallback on unborn repo
      const byUnborn = await resolveBaseRef(unbornRepo, {});
      assert.equal(byUnborn.source, 'empty-tree');
      assert.equal(byUnborn.baseSha, EMPTY_TREE_SHA);
    });

    it('detects stacked branch fork-point, updates on rebase onto parent, and ignores intra-branch rebase', async () => {
      const repo = path.join(tmpRoot, 'forkpoint-repo');
      initRepo(repo);
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: base');

      // Stacked parent branch feat-a ahead of main
      gitSync(repo, ['checkout', '-b', 'feat-a']);
      const featAC1 = commitFile(repo, 'a.txt', 'a1\n', 'feat-a: first');

      // Child branch feat-b created from HEAD (feat-a)
      gitSync(repo, ['checkout', '-b', 'feat-b']);
      const featBC1 = commitFile(repo, 'b.txt', 'b1\n', 'feat-b: first');
      commitFile(repo, 'b.txt', 'b2\n', 'feat-b: second');

      const stacked = await resolveBaseRef(repo, {});
      assert.equal(stacked.source, 'fork-point');
      assert.equal(stacked.baseRef, 'feat-a');
      assert.equal(stacked.baseSha, featAC1);
      assert.notEqual(stacked.baseSha, mainC1);

      // Intra-branch rebase onto featBC1 (simulating `git rebase -i HEAD~1` reword/edit)
      gitSync(repo, ['rebase', '--onto', featBC1, featBC1]);
      const afterIntraRebase = await resolveBaseRef(repo, {});
      assert.equal(afterIntraRebase.source, 'fork-point');
      assert.equal(afterIntraRebase.baseSha, featAC1);

      // Advance feat-a and rebase feat-b onto updated feat-a -> fork-point moves to featAC2
      gitSync(repo, ['checkout', 'feat-a']);
      const featAC2 = commitFile(repo, 'a.txt', 'a2\n', 'feat-a: second');
      gitSync(repo, ['checkout', 'feat-b']);
      gitSync(repo, ['rebase', 'feat-a']);

      const afterParentRebase = await resolveBaseRef(repo, {});
      assert.equal(afterParentRebase.source, 'fork-point');
      assert.equal(afterParentRebase.baseRef, 'feat-a');
      assert.equal(afterParentRebase.baseSha, featAC2);
    });

    it('skips stale non-ancestor recordedBaseSha and advances past merged default branch', async () => {
      const repo = path.join(tmpRoot, 'stale-recorded-repo');
      initRepo(repo);
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: c1');

      // Create an unrelated side commit (simulating pre-rebase commit still in object store)
      gitSync(repo, ['checkout', '-b', 'pre-rebase-tip']);
      const staleSha = commitFile(repo, 'stale.txt', 'old\n', 'stale pre-rebase');

      // Create feat from main at mainC1
      gitSync(repo, ['checkout', 'main']);
      gitSync(repo, ['checkout', '-b', 'feat/clean']);
      commitFile(repo, 'feat.txt', 'work\n', 'feat: work');

      // staleSha is not an ancestor of feat/clean -> recordedBaseSha must be skipped in favor of fork-point
      const resolved = await resolveBaseRef(repo, { recordedBaseSha: staleSha });
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseRef, 'main');
      assert.equal(resolved.baseSha, mainC1);

      // Advance main and merge main into feat/clean -> Auto advances to mainC2 (merge-base)
      gitSync(repo, ['checkout', 'main']);
      const mainC2 = commitFile(repo, 'main-only.txt', 'upstream\n', 'main: c2');
      gitSync(repo, ['checkout', 'feat/clean']);
      gitSync(repo, ['merge', '--no-edit', 'main']);

      const afterMerge = await resolveBaseRef(repo, {});
      assert.equal(afterMerge.source, 'merge-base');
      assert.equal(afterMerge.baseRef, 'main');
      assert.equal(afterMerge.baseSha, mainC2);
    });

    it('falls back to merge-base when branch reflog is missing or created from self-tracking remote', async () => {
      const origin = path.join(tmpRoot, 'origin-bare');
      fs.mkdirSync(origin, { recursive: true });
      gitSync(origin, ['init', '--bare', '-b', 'main']);

      const seed = path.join(tmpRoot, 'seed-repo');
      initRepo(seed);
      const mainC1 = commitFile(seed, 'base.txt', 'v1\n', 'main: c1');
      gitSync(seed, ['remote', 'add', 'origin', origin]);
      gitSync(seed, ['push', '-u', 'origin', 'main']);
      gitSync(seed, ['checkout', '-b', 'feat/remote-existing']);
      commitFile(seed, 'feat.txt', 'remote work\n', 'feat: remote commit');
      gitSync(seed, ['push', '-u', 'origin', 'feat/remote-existing']);

      const cloneDir = path.join(tmpRoot, 'clone-repo');
      fs.mkdirSync(cloneDir, { recursive: true });
      gitSync(cloneDir, ['clone', origin, '.']);
      gitSync(cloneDir, ['checkout', 'feat/remote-existing']);

      const resolved = await resolveBaseRef(cloneDir, {});
      assert.equal(resolved.source, 'merge-base');
      assert.equal(resolved.baseSha, mainC1);
      assert.ok(resolved.localRefs.includes('feat/remote-existing'));
      assert.ok(resolved.remoteRefs.includes('origin/main'));

      // Also verify reflog-less branch falls back to merge-base
      const noLogRepo = path.join(tmpRoot, 'noreflog-repo');
      initRepo(noLogRepo);
      const noLogMain = commitFile(noLogRepo, 'a.txt', '1\n', 'main: init');
      gitSync(noLogRepo, ['checkout', '-b', 'feat/no-reflog']);
      commitFile(noLogRepo, 'b.txt', '2\n', 'feat: commit');
      fs.rmSync(path.join(noLogRepo, '.git', 'logs', 'refs', 'heads', 'feat', 'no-reflog'), {
        force: true,
      });

      const byFallback = await resolveBaseRef(noLogRepo, {});
      assert.equal(byFallback.source, 'merge-base');
      assert.equal(byFallback.baseRef, 'main');
      assert.equal(byFallback.baseSha, noLogMain);
    });

    it('rejects refs starting with -', async () => {
      await assert.rejects(() => resolveBaseRef(mainRepo, { overrideBaseRef: '--exec=whoami' }));
      await assert.rejects(() => resolveBaseRef(mainRepo, { recordedBaseSha: '-n' }));
    });

    it('resolveCommitOrNull rejects leading ^ refs', async () => {
      assert.equal(await resolveCommitOrNull(mainRepo, '^HEAD'), null);
    });

    it('rethrows AbortError on aborted signal without unhandled rejections', async () => {
      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const abortedController = new AbortController();
        abortedController.abort();

        await assert.rejects(
          () => resolveBaseRef(mainRepo, { signal: abortedController.signal }),
          (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
        );
        await assert.rejects(
          () =>
            resolveBaseRef(mainRepo, {
              overrideBaseRef: 'main',
              signal: abortedController.signal,
            }),
          (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
        );

        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('ignores non-origin remote HEAD symrefs while preserving local branch named origin', async () => {
      const upstreamBare = path.join(tmpRoot, 'upstream-bare');
      fs.mkdirSync(upstreamBare, { recursive: true });
      gitSync(upstreamBare, ['init', '--bare', '-b', 'main']);

      const repo = path.join(tmpRoot, 'upstream-symref-repo');
      initRepo(repo, 'main');
      const mainC1 = commitFile(repo, 'a.txt', 'v1\n', 'main: c1');
      gitSync(repo, ['remote', 'add', 'upstream', upstreamBare]);
      gitSync(repo, ['push', '-u', 'upstream', 'main']);
      gitSync(repo, ['remote', 'set-head', 'upstream', 'main']);

      // Local branch literally named 'origin'
      gitSync(repo, ['checkout', '-b', 'origin']);
      const originBranchC1 = commitFile(repo, 'o.txt', 'origin local\n', 'origin: c1');

      // Child branch created from local 'origin' branch
      gitSync(repo, ['checkout', '-b', 'feat/from-local-origin']);
      commitFile(repo, 'f.txt', 'feat\n', 'feat: c1');

      const resolved = await resolveBaseRef(repo, {});
      assert.equal(resolved.remoteRefs.includes('upstream'), false);
      assert.equal(resolved.availableRefs.includes('upstream'), false);
      assert.equal(resolved.localRefs.includes('origin'), true);
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseRef, 'origin');
      assert.equal(resolved.baseSha, originBranchC1);
      assert.notEqual(resolved.baseSha, mainC1);

      // Also verify findBranchPointingAt ignores 'upstream' symref when pointing at mainC1
      gitSync(repo, ['checkout', '-b', 'feat/from-main', mainC1]);
      commitFile(repo, 'm.txt', 'm\n', 'm: c1');
      gitSync(repo, ['branch', '-D', 'main']);
      const fromMainSha = await resolveBaseRef(repo, {});
      assert.notEqual(fromMainSha.baseRef, 'upstream');
    });

    it('retains original fork-point on intra-branch rebase of a pushed branch', async () => {
      const origin = path.join(tmpRoot, 'pushed-rebase-origin');
      fs.mkdirSync(origin, { recursive: true });
      gitSync(origin, ['init', '--bare', '-b', 'main']);

      const repo = path.join(tmpRoot, 'pushed-rebase-repo');
      initRepo(repo, 'main');
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: c1');
      gitSync(repo, ['remote', 'add', 'origin', origin]);
      gitSync(repo, ['push', '-u', 'origin', 'main']);

      gitSync(repo, ['checkout', '-b', 'feat-pushed']);
      const firstCommit = commitFile(repo, 'f1.txt', 'one\n', 'feat: first');
      commitFile(repo, 'f2.txt', 'two\n', 'feat: second');
      gitSync(repo, ['push', '-u', 'origin', 'feat-pushed']);

      // Intra-branch rebase onto firstCommit (origin/feat-pushed still contains firstCommit)
      gitSync(repo, ['rebase', '--force-rebase', '--onto', firstCommit, firstCommit]);

      const resolved = await resolveBaseRef(repo, {});
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseRef, 'main');
      assert.equal(resolved.baseSha, mainC1);
      assert.notEqual(resolved.baseSha, firstCommit);
    });

    it('retains rewritten parent commit after intra-branch rebase on stacked branch', async () => {
      const repo = path.join(tmpRoot, 'stacked-amend-rebase-repo');
      initRepo(repo, 'main');
      commitFile(repo, 'base.txt', 'v1\n', 'main: c1');

      gitSync(repo, ['checkout', '-b', 'parent']);
      const parentV1 = commitFile(repo, 'p.txt', 'p1\n', 'parent: v1');

      gitSync(repo, ['checkout', '-b', 'child']);
      const childC1 = commitFile(repo, 'c1.txt', 'c1\n', 'child: c1');
      commitFile(repo, 'c2.txt', 'c2\n', 'child: c2');

      // Amend parent so original createdSha (parentV1) is no longer an ancestor after child rebase
      gitSync(repo, ['checkout', 'parent']);
      fs.writeFileSync(path.join(repo, 'p.txt'), 'p1-amended\n');
      gitSync(repo, ['add', 'p.txt']);
      gitSync(repo, ['commit', '--amend', '--no-edit']);
      const parentV2 = gitSync(repo, ['rev-parse', 'HEAD']);
      assert.notEqual(parentV2, parentV1);

      // Rebase child onto amended parent
      gitSync(repo, ['checkout', 'child']);
      gitSync(repo, ['rebase', '--onto', parentV2, parentV1]);
      const childC1Rebased = gitSync(repo, ['rev-parse', 'HEAD~1']);

      // Now do an intra-branch rebase onto childC1Rebased
      gitSync(repo, ['rebase', '--force-rebase', '--onto', childC1Rebased, childC1Rebased]);

      const resolved = await resolveBaseRef(repo, {});
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseRef, 'parent');
      assert.equal(resolved.baseSha, parentV2);
      assert.notEqual(resolved.baseSha, childC1);
      assert.notEqual(resolved.baseSha, childC1Rebased);
    });

    it('updates fork-point on git pull --rebase finish reflog entry', async () => {
      const origin = path.join(tmpRoot, 'pull-rebase-origin');
      fs.mkdirSync(origin, { recursive: true });
      gitSync(origin, ['init', '--bare', '-b', 'main']);

      const repo = path.join(tmpRoot, 'pull-rebase-repo');
      initRepo(repo, 'main');
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: c1');
      gitSync(repo, ['remote', 'add', 'origin', origin]);
      gitSync(repo, ['push', '-u', 'origin', 'main']);

      gitSync(repo, ['checkout', '-b', 'feat-pull']);
      commitFile(repo, 'feat.txt', 'f1\n', 'feat: c1');

      // Advance origin/main via a second clone
      const other = path.join(tmpRoot, 'pull-rebase-other');
      fs.mkdirSync(other, { recursive: true });
      gitSync(other, ['clone', origin, '.']);
      gitSync(other, ['config', 'user.name', 'Test User']);
      gitSync(other, ['config', 'user.email', 'test@example.com']);
      gitSync(other, ['config', 'commit.gpgsign', 'false']);
      const mainC2 = commitFile(other, 'upstream.txt', 'u2\n', 'main: c2');
      gitSync(other, ['push', 'origin', 'main']);

      // Pull --rebase onto origin/main
      gitSync(repo, ['pull', '--rebase', 'origin', 'main']);

      const resolved = await resolveBaseRef(repo, {});
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseSha, mainC2);
      assert.notEqual(resolved.baseSha, mainC1);
    });

    it('updates fork-point on git checkout -B <branch> <newBase>', async () => {
      const repo = path.join(tmpRoot, 'checkout-reset-repo');
      initRepo(repo, 'main');
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: c1');

      gitSync(repo, ['checkout', '-b', 'feat-reset']);
      commitFile(repo, 'old.txt', 'old\n', 'feat: old');

      gitSync(repo, ['checkout', 'main']);
      const mainC2 = commitFile(repo, 'base.txt', 'v2\n', 'main: c2');

      gitSync(repo, ['checkout', '-B', 'feat-reset', 'main']);
      commitFile(repo, 'new.txt', 'new\n', 'feat: new');

      const resolved = await resolveBaseRef(repo, {});
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseRef, 'main');
      assert.equal(resolved.baseSha, mainC2);
      assert.notEqual(resolved.baseSha, mainC1);
    });

    it('resolves fork-point for local branch fix created from origin/team/fix', async () => {
      const origin = path.join(tmpRoot, 'team-fix-origin');
      fs.mkdirSync(origin, { recursive: true });
      gitSync(origin, ['init', '--bare', '-b', 'main']);

      const seed = path.join(tmpRoot, 'team-fix-seed');
      initRepo(seed, 'main');
      commitFile(seed, 'base.txt', 'v1\n', 'main: c1');
      gitSync(seed, ['remote', 'add', 'origin', origin]);
      gitSync(seed, ['push', '-u', 'origin', 'main']);
      gitSync(seed, ['checkout', '-b', 'team/fix']);
      const teamFixC1 = commitFile(seed, 'team.txt', 't1\n', 'team/fix: c1');
      gitSync(seed, ['push', '-u', 'origin', 'team/fix']);

      const repo = path.join(tmpRoot, 'team-fix-repo');
      fs.mkdirSync(repo, { recursive: true });
      gitSync(repo, ['clone', origin, '.']);
      gitSync(repo, ['config', 'user.name', 'Test User']);
      gitSync(repo, ['config', 'user.email', 'test@example.com']);
      gitSync(repo, ['config', 'commit.gpgsign', 'false']);
      gitSync(repo, ['checkout', '-b', 'fix', 'origin/team/fix']);
      commitFile(repo, 'fix.txt', 'f1\n', 'fix: c1');

      const resolved = await resolveBaseRef(repo, {});
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseRef, 'origin/team/fix');
      assert.equal(resolved.baseSha, teamFixC1);
    });

    it('uses explicit opts.headSha consistently in merge-base calculations', async () => {
      const repo = path.join(tmpRoot, 'explicit-headsha-repo');
      initRepo(repo, 'main');
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: c1');

      gitSync(repo, ['checkout', '-b', 'feat-headsha']);
      const featC1 = commitFile(repo, 'f1.txt', 'f1\n', 'feat: c1');

      // Advance main and merge into feat-headsha so HEAD has merge-base mainC2,
      // while featC1 still has merge-base mainC1.
      gitSync(repo, ['checkout', 'main']);
      const mainC2 = commitFile(repo, 'main2.txt', 'm2\n', 'main: c2');
      gitSync(repo, ['checkout', 'feat-headsha']);
      gitSync(repo, ['merge', '--no-edit', 'main']);

      // Remove branch reflog so merge-base path is exercised directly
      fs.rmSync(path.join(repo, '.git', 'logs', 'refs', 'heads', 'feat-headsha'), {
        force: true,
      });

      const atFeatC1 = await resolveBaseRef(repo, { headSha: featC1 });
      assert.equal(atFeatC1.source, 'merge-base');
      assert.equal(atFeatC1.baseSha, mainC1);
      assert.notEqual(atFeatC1.baseSha, mainC2);
    });

    it('deduplicates repeated intra-branch rebases and preserves first-match reflog order', async () => {
      const repo = path.join(tmpRoot, 'repeated-rebase-repo');
      initRepo(repo, 'main');
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: c1', '2026-01-01T00:00:00Z');

      gitSync(repo, ['checkout', '-b', 'feat-parent']);
      const parentC1 = commitFile(repo, 'p.txt', 'p1\n', 'parent: c1', '2026-01-01T00:01:00Z');

      gitSync(repo, ['checkout', '-b', 'feat-child']);
      const childC1 = commitFile(repo, 'c1.txt', 'c1\n', 'child: c1', '2026-01-01T00:02:00Z');
      commitFile(repo, 'c2.txt', 'c2\n', 'child: c2', '2026-01-01T00:03:00Z');

      // Advance parent and rebase child onto updated parentC2
      gitSync(repo, ['checkout', 'feat-parent']);
      const parentC2 = commitFile(repo, 'p.txt', 'p2\n', 'parent: c2', '2026-01-01T00:04:00Z');
      gitSync(repo, ['checkout', 'feat-child']);
      gitSync(repo, ['rebase', 'feat-parent']);
      const childC1Rebased = gitSync(repo, ['rev-parse', 'HEAD~1']);

      // Perform multiple repeated intra-branch rebases onto the same onto SHA (distinct committer dates so reflog records each)
      for (let i = 0; i < 6; i++) {
        execFileSync(
          'git',
          ['rebase', '--force-rebase', '--onto', childC1Rebased, childC1Rebased],
          {
            cwd: repo,
            encoding: 'utf8',
            env: {
              ...process.env,
              GIT_COMMITTER_DATE: `2026-01-01T00:1${i}:00Z`,
            },
          },
        );
      }

      const reflog = gitSync(repo, ['reflog', 'show', '--format=%gs', 'refs/heads/feat-child']);
      const finishLines = reflog.split(/\r?\n/).filter((l) => /rebase.*\(finish\):.*onto/.test(l));
      assert.ok(
        finishLines.length >= 7,
        `expected >= 7 rebase finish entries, got ${finishLines.length}`,
      );

      const resolved = await resolveBaseRef(repo, {});
      assert.equal(resolved.source, 'fork-point');
      assert.equal(resolved.baseRef, 'feat-parent');
      assert.equal(resolved.baseSha, parentC2);
      assert.notEqual(resolved.baseSha, mainC1);
      assert.notEqual(resolved.baseSha, parentC1);
      assert.notEqual(resolved.baseSha, childC1);
      assert.notEqual(resolved.baseSha, childC1Rebased);
    });

    it('resolves stacked branches created from HEAD and updates when default branch merges in', async () => {
      const repo = path.join(tmpRoot, 'stacked-head-repo');
      initRepo(repo, 'main');
      const mainC1 = commitFile(repo, 'base.txt', 'v1\n', 'main: c1');

      gitSync(repo, ['checkout', '-b', 'stack/parent']);
      const parentC1 = commitFile(repo, 'parent.txt', 'p1\n', 'parent: c1');

      // Created from HEAD (not an explicit branch argument)
      gitSync(repo, ['checkout', '-b', 'stack/child']);
      commitFile(repo, 'child.txt', 'c1\n', 'child: c1');

      const stacked = await resolveBaseRef(repo, {});
      assert.equal(stacked.source, 'fork-point');
      assert.equal(stacked.baseRef, 'stack/parent');
      assert.equal(stacked.baseSha, parentC1);
      assert.notEqual(stacked.baseSha, mainC1);

      // Advance main past parentC1 by merging stack/parent into main, then merge main into stack/child
      gitSync(repo, ['checkout', 'main']);
      gitSync(repo, ['merge', '--no-edit', 'stack/parent']);
      const mainC2 = commitFile(repo, 'main-extra.txt', 'm2\n', 'main: c2');
      gitSync(repo, ['checkout', 'stack/child']);
      gitSync(repo, ['merge', '--no-edit', 'main']);

      const afterMerge = await resolveBaseRef(repo, {});
      assert.equal(afterMerge.source, 'merge-base');
      assert.equal(afterMerge.baseRef, 'main');
      assert.equal(afterMerge.baseSha, mainC2);
    });

    it('resolves non-main remote origin/HEAD default branch via ref snapshot', async () => {
      const origin = path.join(tmpRoot, 'origin-develop-bare');
      fs.mkdirSync(origin, { recursive: true });
      gitSync(origin, ['init', '--bare', '-b', 'develop']);

      const seed = path.join(tmpRoot, 'origin-develop-seed');
      initRepo(seed, 'develop');
      const devC1 = commitFile(seed, 'base.txt', 'v1\n', 'develop: c1');
      gitSync(seed, ['remote', 'add', 'origin', origin]);
      gitSync(seed, ['push', '-u', 'origin', 'develop']);
      gitSync(seed, ['checkout', '-b', 'feat/from-dev']);
      commitFile(seed, 'feat.txt', 'f1\n', 'feat: c1');
      gitSync(seed, ['push', '-u', 'origin', 'feat/from-dev']);

      const cloneDir = path.join(tmpRoot, 'origin-develop-clone');
      fs.mkdirSync(cloneDir, { recursive: true });
      gitSync(cloneDir, ['clone', origin, '.']);
      gitSync(cloneDir, ['checkout', 'feat/from-dev']);

      const resolved = await resolveBaseRef(cloneDir, {});
      assert.equal(resolved.source, 'merge-base');
      assert.equal(resolved.baseRef, 'origin/develop');
      assert.equal(resolved.baseSha, devC1);
      assert.equal(resolved.remoteRefs.includes('origin/develop'), true);
      assert.equal(resolved.remoteRefs.includes('origin/HEAD'), false);
      assert.equal(resolved.remoteRefs.includes('origin'), false);
    });

    it('honors includeAvailableRefs: false across override, recorded, fork-point, and merge-base paths', async () => {
      const byOverride = await resolveBaseRef(mainRepo, {
        overrideBaseRef: featCommit1,
        includeAvailableRefs: false,
      });
      assert.equal(byOverride.source, 'override');
      assert.equal(byOverride.baseSha, featCommit1);
      assert.equal(byOverride.autoBase, undefined);
      assert.deepEqual(byOverride.availableRefs, []);
      assert.deepEqual(byOverride.localRefs, []);
      assert.deepEqual(byOverride.remoteRefs, []);

      const byRecorded = await resolveBaseRef(mainRepo, {
        recordedBaseSha: featCommit1,
        includeAvailableRefs: false,
      });
      assert.equal(byRecorded.source, 'recorded');
      assert.equal(byRecorded.baseSha, featCommit1);
      assert.deepEqual(byRecorded.availableRefs, []);
      assert.deepEqual(byRecorded.localRefs, []);
      assert.deepEqual(byRecorded.remoteRefs, []);

      const byForkPoint = await resolveBaseRef(mainRepo, {
        includeAvailableRefs: false,
      });
      assert.equal(byForkPoint.source, 'fork-point');
      assert.equal(byForkPoint.baseRef, 'main');
      assert.equal(byForkPoint.baseSha, mainBaseSha);
      assert.deepEqual(byForkPoint.availableRefs, []);
      assert.deepEqual(byForkPoint.localRefs, []);
      assert.deepEqual(byForkPoint.remoteRefs, []);

      const noLogRepo = path.join(tmpRoot, 'include-refs-false-merge-base');
      initRepo(noLogRepo, 'main');
      const mainC1 = commitFile(noLogRepo, 'a.txt', '1\n', 'main: c1');
      gitSync(noLogRepo, ['checkout', '-b', 'feat/no-refs']);
      commitFile(noLogRepo, 'b.txt', '2\n', 'feat: c1');
      fs.rmSync(path.join(noLogRepo, '.git', 'logs', 'refs', 'heads', 'feat', 'no-refs'), {
        force: true,
      });

      const byMergeBase = await resolveBaseRef(noLogRepo, {
        includeAvailableRefs: false,
      });
      assert.equal(byMergeBase.source, 'merge-base');
      assert.equal(byMergeBase.baseRef, 'main');
      assert.equal(byMergeBase.baseSha, mainC1);
      assert.deepEqual(byMergeBase.availableRefs, []);
      assert.deepEqual(byMergeBase.localRefs, []);
      assert.deepEqual(byMergeBase.remoteRefs, []);
    });
  });

  describe('listCommits', () => {
    it('returns commits in strict oldest-first chronological order with touched files', async () => {
      const commits = await listCommits(mainRepo, mainBaseSha, 'HEAD');
      assert.deepEqual(
        commits.map((c) => c.sha),
        [featCommit1, featCommit2, featCommit3],
      );
      assert.equal(commits[0].shortSha, featCommit1.slice(0, 7));
      assert.equal(commits[0].subject, 'feat: add file');
      assert.equal(commits[0].author, 'Test User');
      assert.ok(commits[0].committedAt.includes('2026-01-01'));
      assert.deepEqual(commits[0].files, ['added.txt']);
      assert.ok(commits[1].files.includes('keep.txt'));
      assert.ok(commits[1].files.includes('image.bin'));
    });

    it('walks all commits when baseSha is EMPTY_TREE_SHA or null without failing', async () => {
      const c1 = await listCommits(singleBranchRepo, EMPTY_TREE_SHA, 'HEAD');
      assert.deepEqual(
        c1.map((c) => c.sha),
        [singleC1, singleC2],
      );

      const c2 = await listCommits(singleBranchRepo, null, 'HEAD');
      assert.deepEqual(
        c2.map((c) => c.sha),
        [singleC1, singleC2],
      );
    });

    it('returns [] cleanly on an unborn-HEAD repo', async () => {
      const commits = await listCommits(unbornRepo, EMPTY_TREE_SHA, 'HEAD');
      assert.deepEqual(commits, []);
    });
  });

  describe('resolveCommitShas', () => {
    it('expands 7-char SHAs to 40-char SHAs, deduplicates, omits unknown, and rejects flag-like inputs', async () => {
      const short1 = featCommit1.slice(0, 7);
      const short2 = featCommit2.slice(0, 9);
      const resolved = await resolveCommitShas(mainRepo, [
        short1,
        short1,
        short2,
        'deadbeefdead',
        '--help',
        'not-hex!',
        '',
      ]);
      assert.equal(resolved.get(short1), featCommit1);
      assert.equal(resolved.get(short2), featCommit2);
      assert.equal(resolved.has('deadbeefdead'), false);
      assert.equal(resolved.has('--help'), false);
      assert.equal(resolved.has('not-hex!'), false);
      assert.equal(resolved.size, 2);
    });
  });

  describe('getBranchDiffSummary & getFilePatch', () => {
    it('summarizes added, modified, renamed, deleted, and binary files and returns patches', async () => {
      const summary = await getBranchDiffSummary(mainRepo, mainBaseSha, 'HEAD', {
        includeUncommitted: false,
      });
      const byPath = new Map(summary.files.map((f) => [f.path, f]));

      assert.equal(byPath.get('added.txt').status, 'A');
      assert.equal(byPath.get('added.txt').additions, 2);
      assert.equal(byPath.get('added.txt').deletions, 0);
      assert.equal(byPath.get('added.txt').isBinary, false);
      assert.equal(byPath.get('added.txt').hasUncommitted, false);
      assert.match(byPath.get('added.txt').contentHash, /^[0-9a-f]+$/);

      assert.equal(byPath.get('keep.txt').status, 'M');
      assert.equal(byPath.get('keep.txt').additions, 2);
      assert.equal(byPath.get('keep.txt').deletions, 1);

      assert.equal(byPath.get('new-name.txt').status, 'R');
      assert.equal(byPath.get('new-name.txt').oldPath, 'old-name.txt');

      assert.equal(byPath.get('to-delete.txt').status, 'D');
      assert.equal(byPath.get('to-delete.txt').deletions, 2);

      assert.equal(byPath.get('image.bin').status, 'A');
      assert.equal(byPath.get('image.bin').isBinary, true);

      assert.equal(summary.totalAdditions, 4);
      assert.equal(summary.totalDeletions, 3);

      const addedPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'added.txt');
      assert.equal(addedPatch.isBinary, false);
      assert.equal(addedPatch.truncated, false);
      assert.ok(addedPatch.patch.includes('+hello'));

      const modPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'keep.txt');
      assert.ok(modPatch.patch.includes('-line2'));
      assert.ok(modPatch.patch.includes('+line2-edited'));

      const delPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'to-delete.txt');
      assert.ok(delPatch.patch.includes('-bye line 1'));

      const renPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'new-name.txt');
      assert.ok(renPatch.patch.length > 0);

      const binPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'image.bin');
      assert.equal(binPatch.isBinary, true);
    });

    it('includes uncommitted & untracked files, updates contentHash on edit, and enforces maxPatchBytes', async () => {
      const untrackedRel = 'untracked-note.txt';
      const untrackedAbs = path.join(mainRepo, untrackedRel);
      const keepAbs = path.join(mainRepo, 'keep.txt');
      const origKeep = fs.readFileSync(keepAbs, 'utf8');

      try {
        fs.writeFileSync(untrackedAbs, 'untracked line 1\nuntracked line 2\n');
        fs.writeFileSync(keepAbs, `${origKeep}extra working edit\n`);

        const s1 = await getBranchDiffSummary(mainRepo, mainBaseSha, 'HEAD', {
          includeUncommitted: true,
        });
        const fKeep1 = s1.files.find((f) => f.path === 'keep.txt');
        const fUntracked1 = s1.files.find((f) => f.path === untrackedRel);

        assert.ok(fKeep1);
        assert.equal(fKeep1.hasUncommitted, true);
        assert.ok(fUntracked1);
        assert.equal(fUntracked1.hasUncommitted, true);
        assert.equal(fUntracked1.additions, 2);

        const untrackedPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', untrackedRel, {
          includeUncommitted: true,
        });
        assert.equal(untrackedPatch.isBinary, false);
        assert.ok(untrackedPatch.patch.includes('+untracked line 1'));

        // Edit both files and verify contentHash changes
        fs.writeFileSync(untrackedAbs, 'untracked line 1\nuntracked line 2 changed\n');
        fs.writeFileSync(keepAbs, `${origKeep}different working edit\n`);

        const s2 = await getBranchDiffSummary(mainRepo, mainBaseSha, 'HEAD', {
          includeUncommitted: true,
        });
        const fKeep2 = s2.files.find((f) => f.path === 'keep.txt');
        const fUntracked2 = s2.files.find((f) => f.path === untrackedRel);

        assert.notEqual(fKeep1.contentHash, fKeep2.contentHash);
        assert.notEqual(fUntracked1.contentHash, fUntracked2.contentHash);

        // Enforce maxPatchBytes truncation
        const bigPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'keep.txt', {
          includeUncommitted: true,
          maxPatchBytes: 40,
        });
        assert.equal(bigPatch.truncated, true);
        assert.ok(Buffer.byteLength(bigPatch.patch, 'utf8') <= 40);
      } finally {
        fs.writeFileSync(keepAbs, origKeep);
        fs.rmSync(untrackedAbs, { force: true });
      }
    });

    it('handles EMPTY_TREE_SHA on single-branch repos and unborn-HEAD repos cleanly', async () => {
      const singleSummary = await getBranchDiffSummary(singleBranchRepo, EMPTY_TREE_SHA, 'HEAD');
      assert.equal(singleSummary.files.length, 2);
      const firstPatch = await getFilePatch(singleBranchRepo, EMPTY_TREE_SHA, 'HEAD', 'first.txt');
      assert.ok(firstPatch.patch.includes('+alpha'));

      // Unborn repo with no uncommitted files
      const emptyUnborn = await getBranchDiffSummary(unbornRepo, EMPTY_TREE_SHA, 'HEAD', {
        includeUncommitted: false,
      });
      assert.deepEqual(emptyUnborn.files, []);

      // Unborn repo with staged + untracked files
      const stagedAbs = path.join(unbornRepo, 'staged.txt');
      const untrackedAbs = path.join(unbornRepo, 'draft.txt');
      try {
        fs.writeFileSync(stagedAbs, 'staged content\n');
        gitSync(unbornRepo, ['add', '--', 'staged.txt']);
        fs.writeFileSync(untrackedAbs, 'draft content\n');

        const unbornSummary = await getBranchDiffSummary(unbornRepo, EMPTY_TREE_SHA, 'HEAD', {
          includeUncommitted: true,
        });
        const byPath = new Map(unbornSummary.files.map((f) => [f.path, f]));
        assert.ok(byPath.has('staged.txt'));
        assert.ok(byPath.has('draft.txt'));
        assert.equal(byPath.get('staged.txt').hasUncommitted, true);
        assert.equal(byPath.get('draft.txt').hasUncommitted, true);

        const stagedPatch = await getFilePatch(unbornRepo, EMPTY_TREE_SHA, 'HEAD', 'staged.txt', {
          includeUncommitted: true,
        });
        assert.ok(stagedPatch.patch.includes('+staged content'));

        const draftPatch = await getFilePatch(unbornRepo, EMPTY_TREE_SHA, 'HEAD', 'draft.txt', {
          includeUncommitted: true,
        });
        assert.ok(draftPatch.patch.includes('+draft content'));
      } finally {
        execFileSync('git', ['rm', '--cached', '-f', '--', 'staged.txt'], { cwd: unbornRepo });
        fs.rmSync(stagedAbs, { force: true });
        fs.rmSync(untrackedAbs, { force: true });
      }
    });
  });

  describe('listVerifiedWorktrees & getWorktreeChanges', () => {
    it('lists worktrees, inspects live changes with contentHash/worktreePath, and returns vanished:true after removal', async () => {
      gitSync(mainRepo, ['worktree', 'add', '-b', 'worker/wt-1', wtPath, mainBaseSha]);
      const realWt = fs.realpathSync(wtPath);

      const worktrees = await listVerifiedWorktrees(mainRepo);
      const wtEntry = worktrees.find((w) => w.path === realWt);
      assert.ok(wtEntry);
      assert.equal(wtEntry.head, mainBaseSha);
      assert.equal(wtEntry.branch, 'worker/wt-1');
      assert.equal(wtEntry.bare, false);

      const wtC1 = commitFile(
        wtPath,
        'worker-a.txt',
        'from worker commit\n',
        'worker: commit 1',
        '2026-01-03T10:00:00Z',
      );
      const wtC2 = commitFile(
        wtPath,
        'worker-b.txt',
        'second worker commit\n',
        'worker: commit 2',
        '2026-01-03T10:01:00Z',
      );
      fs.writeFileSync(path.join(wtPath, 'worker-untracked.txt'), 'wip\n');

      const changes = await getWorktreeChanges(wtPath, mainBaseSha, 'api-worker');
      assert.equal(changes.vanished, false);
      assert.equal(changes.headSha, wtC2);
      assert.deepEqual(changes.commits, [
        { sha: wtC1, subject: 'worker: commit 1' },
        { sha: wtC2, subject: 'worker: commit 2' },
      ]);
      assert.equal(changes.files.length, 3);
      for (const f of changes.files) {
        assert.equal(f.worktreePath, realWt);
        assert.equal(f.workerName, 'api-worker');
        assert.match(f.contentHash, /^[0-9a-f]+$/);
      }

      // Remove worktree and confirm race-tolerant vanished response
      gitSync(mainRepo, ['worktree', 'remove', '--force', wtPath]);
      const afterRemove = await getWorktreeChanges(wtPath, mainBaseSha, 'api-worker');
      assert.deepEqual(afterRemove, {
        vanished: true,
        headSha: null,
        commits: [],
        files: [],
      });
    });

    it('handles unborn HEAD worktrees cleanly in getWorktreeChanges', async () => {
      const unbornWt = path.join(tmpRoot, 'wt-unborn');
      gitSync(mainRepo, ['worktree', 'add', '--orphan', '-b', 'worker/unborn', unbornWt]);
      const realUnborn = fs.realpathSync(unbornWt);
      try {
        fs.writeFileSync(path.join(realUnborn, 'unborn-file.txt'), 'hello unborn\n');

        const changes = await getWorktreeChanges(realUnborn, mainBaseSha, 'orphan-worker');
        assert.equal(changes.vanished, false);
        assert.equal(changes.headSha, null);
        assert.deepEqual(changes.commits, []);
        const fileEntry = changes.files.find((f) => f.path === 'unborn-file.txt');
        assert.ok(fileEntry, 'expected unborn-file.txt in files list');
        assert.equal(fileEntry.worktreePath, realUnborn);
        assert.equal(fileEntry.workerName, 'orphan-worker');
      } finally {
        gitSync(mainRepo, ['worktree', 'remove', '--force', unbornWt]);
      }
    });
  });

  describe('edge-case pathspecs, untracked headers, and newline filenames', () => {
    it('preserves literal "++ count;" lines inside untracked no-index patch hunks', async () => {
      const rel = 'counter.js';
      const abs = path.join(mainRepo, rel);
      try {
        fs.writeFileSync(abs, 'let count = 0;\n++ count;\n');
        const res = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', rel, {
          includeUncommitted: true,
        });
        assert.ok(res.patch.includes('+++ count;'), `expected "+++ count;" in:\n${res.patch}`);
        const plusHeaderCount = res.patch.split('\n').filter((l) => l === `+++ b/${rel}`).length;
        assert.equal(plusHeaderCount, 1);
      } finally {
        fs.rmSync(abs, { force: true });
      }
    });

    it('uses --literal-pathspecs for glob-like names, :foo.txt untracked files, and bracketed renames', async () => {
      const specRepo = path.join(tmpRoot, 'pathspec-repo');
      initRepo(specRepo, 'main');
      const base = commitFile(specRepo, 'init.txt', 'base\n', 'init');
      commitFile(specRepo, '[id].tsx', 'export const id = 1;\n', 'add [id].tsx');
      commitFile(specRepo, 'i.tsx', 'export const i = 2;\n', 'add i.tsx');

      const idPatch = await getFilePatch(specRepo, base, 'HEAD', '[id].tsx');
      const diffHeaders = idPatch.patch.split('\n').filter((l) => l.startsWith('diff --git '));
      assert.equal(diffHeaders.length, 1);
      assert.ok(diffHeaders[0].includes('[id].tsx'));

      // Untracked pathspec-magic name :foo.txt
      const colonRel = ':foo.txt';
      fs.writeFileSync(path.join(specRepo, colonRel), 'colon content\n');
      const colonPatch = await getFilePatch(specRepo, base, 'HEAD', colonRel, {
        includeUncommitted: true,
      });
      assert.ok(colonPatch.patch.includes('+colon content'));

      // Bracketed rename [old].tsx -> [new].tsx
      const renameRepo = path.join(tmpRoot, 'rename-bracket-repo');
      initRepo(renameRepo, 'main');
      const renBase = commitFile(
        renameRepo,
        '[old].tsx',
        'line 1\nline 2\nline 3\n',
        'add [old].tsx',
      );
      gitSync(renameRepo, ['mv', '[old].tsx', '[new].tsx']);
      execFileSync('git', ['commit', '-m', 'rename bracketed file'], {
        cwd: renameRepo,
        encoding: 'utf8',
      });

      const renPatch = await getFilePatch(renameRepo, renBase, 'HEAD', '[new].tsx', {
        oldPath: '[old].tsx',
      });
      assert.ok(renPatch.patch.includes('rename from [old].tsx'));
      assert.ok(renPatch.patch.includes('rename to [new].tsx'));
    });

    it('reports accurate numstat counts for committed filenames containing a literal newline', async () => {
      const nlRepo = path.join(tmpRoot, 'newline-repo');
      initRepo(nlRepo, 'main');
      const base = commitFile(nlRepo, 'init.txt', 'base\n', 'init');
      commitFile(nlRepo, 'a\nb.txt', 'line 1\nline 2\n', 'add newline filename');

      const summary = await getBranchDiffSummary(nlRepo, base, 'HEAD', {
        includeUncommitted: false,
      });
      const entry = summary.files.find((f) => f.path === 'a\nb.txt');
      assert.ok(entry, 'expected file with newline in summary');
      assert.equal(entry.additions, 2);
      assert.equal(entry.deletions, 0);
    });
  });

  describe('Task 2 performance hardening', () => {
    it('supports includeNumstat: false and skipContentHash: true without poisoning the hash cache', async () => {
      const untrackedRel = 'fast-poll-untracked.txt';
      const untrackedAbs = path.join(mainRepo, untrackedRel);
      const keepAbs = path.join(mainRepo, 'keep.txt');
      const origKeep = fs.readFileSync(keepAbs, 'utf8');

      try {
        fs.writeFileSync(untrackedAbs, 'alpha\nbeta\ngamma\n');
        fs.writeFileSync(keepAbs, `${origKeep}dirty-line-1\n`);

        const lean1 = await getBranchDiffSummary(mainRepo, mainBaseSha, 'HEAD', {
          includeUncommitted: true,
          includeNumstat: false,
          skipContentHash: true,
        });
        const leanByPath1 = new Map(lean1.files.map((f) => [f.path, f]));
        assert.equal(leanByPath1.get('added.txt').status, 'A');
        assert.equal(leanByPath1.get('added.txt').additions, 0);
        assert.equal(leanByPath1.get('added.txt').deletions, 0);
        assert.equal(leanByPath1.get('new-name.txt').status, 'R');
        assert.equal(leanByPath1.get('new-name.txt').oldPath, 'old-name.txt');
        assert.equal(leanByPath1.get('keep.txt').hasUncommitted, true);
        assert.equal(leanByPath1.get(untrackedRel).status, 'U');
        assert.equal(leanByPath1.get(untrackedRel).additions, 0);
        assert.equal(lean1.totalAdditions, 0);
        assert.equal(lean1.totalDeletions, 0);

        // Mutate both dirty and untracked files and verify lean contentHash changes
        fs.writeFileSync(untrackedAbs, 'alpha\nbeta\ngamma\ndelta-line\n');
        fs.writeFileSync(keepAbs, `${origKeep}dirty-line-1-updated\n`);

        const lean2 = await getBranchDiffSummary(mainRepo, mainBaseSha, 'HEAD', {
          includeUncommitted: true,
          includeNumstat: false,
          skipContentHash: true,
        });
        const leanByPath2 = new Map(lean2.files.map((f) => [f.path, f]));
        assert.notEqual(
          leanByPath1.get('keep.txt').contentHash,
          leanByPath2.get('keep.txt').contentHash,
        );
        assert.notEqual(
          leanByPath1.get(untrackedRel).contentHash,
          leanByPath2.get(untrackedRel).contentHash,
        );

        // Full call immediately afterward must NOT be poisoned by skipContentHash: true
        const full = await getBranchDiffSummary(mainRepo, mainBaseSha, 'HEAD', {
          includeUncommitted: true,
          includeNumstat: true,
          skipContentHash: false,
        });
        const fullByPath = new Map(full.files.map((f) => [f.path, f]));
        assert.equal(fullByPath.get('added.txt').additions, 2);
        assert.equal(fullByPath.get('image.bin').isBinary, true);
        assert.equal(fullByPath.get(untrackedRel).additions, 4);
        assert.equal(fullByPath.get(untrackedRel).isBinary, false);
        assert.match(fullByPath.get(untrackedRel).contentHash, /^[0-9a-f]{16}$/);
        assert.notEqual(
          leanByPath2.get(untrackedRel).contentHash,
          fullByPath.get(untrackedRel).contentHash,
        );
      } finally {
        fs.writeFileSync(keepAbs, origKeep);
        fs.rmSync(untrackedAbs, { force: true });
      }
    });

    it('resolveBaseRef skips availableRefs when includeAvailableRefs is false and accepts headSha/branch', async () => {
      const fullRes = await resolveBaseRef(mainRepo, {});
      const leanRes = await resolveBaseRef(mainRepo, {
        includeAvailableRefs: false,
        headSha: featCommit3,
        branch: 'feat/review',
      });
      assert.equal(leanRes.baseSha, fullRes.baseSha);
      assert.equal(leanRes.baseRef, fullRes.baseRef);
      assert.equal(leanRes.source, fullRes.source);
      assert.deepEqual(leanRes.availableRefs, []);
    });

    it('resolveCommitShas batches short/full SHAs, omits non-commit objects, and caches repeat lookups', async () => {
      const blobSha = gitSync(mainRepo, ['rev-parse', 'HEAD:added.txt']);
      const treeSha = gitSync(mainRepo, ['rev-parse', 'HEAD^{tree}']);
      const short1 = featCommit1.slice(0, 7);
      const short2 = featCommit2.slice(0, 10);

      const inputs = [
        short1,
        short2,
        featCommit3,
        blobSha,
        treeSha,
        'deadbeefdead',
        'HEAD',
        'not a sha',
        `${short1}\n${short2}`,
      ];

      const first = await resolveCommitShas(mainRepo, inputs);
      assert.equal(first.get(short1), featCommit1);
      assert.equal(first.get(short2), featCommit2);
      assert.equal(first.get(featCommit3), featCommit3);
      assert.equal(first.has(blobSha), false);
      assert.equal(first.has(treeSha), false);
      assert.equal(first.has('deadbeefdead'), false);
      assert.equal(first.has('HEAD'), false);
      assert.equal(first.has('not a sha'), false);
      assert.equal(first.size, 3);

      // Repeat call (cache hit) returns identical results
      const second = await resolveCommitShas(mainRepo, inputs);
      assert.deepEqual([...second.entries()], [...first.entries()]);
    });

    it('isUnbornHead distinguishes unborn repos, normal repos, and non-git directories', async () => {
      assert.equal(await isUnbornHead(unbornRepo), true);
      assert.equal(await isUnbornHead(mainRepo), false);
      assert.equal(await isUnbornHead(nonGitDir), false);
      assert.equal(await isUnbornHead(path.join(tmpRoot, 'does-not-exist')), false);
    });

    it('runGit rejects promptly when passed an aborted AbortSignal', async () => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () => runGit(mainRepo, ['rev-parse', 'HEAD'], { signal: controller.signal }),
        (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
      );
    });

    it('listCommits caps EMPTY_TREE_SHA history with maxCommits and ignores opts.headSha when headRef !== HEAD', async () => {
      const capped = await listCommits(singleBranchRepo, EMPTY_TREE_SHA, 'HEAD', {
        maxCommits: 1,
      });
      assert.equal(capped.length, 1);
      assert.equal(capped[0].sha, singleC2);

      // Non-HEAD headRef must NOT substitute opts.headSha
      const commits = await listCommits(mainRepo, mainBaseSha, featCommit1, {
        headSha: featCommit3,
      });
      assert.deepEqual(
        commits.map((c) => c.sha),
        [featCommit1],
      );

      const summary = await getBranchDiffSummary(mainRepo, mainBaseSha, featCommit1, {
        includeUncommitted: false,
        headSha: featCommit3,
      });
      assert.deepEqual(
        summary.files.map((f) => f.path),
        ['added.txt'],
      );
    });

    it('getFilePatch routes exact opts.status and truncates inside --no-index headers within maxPatchBytes', async () => {
      const untrackedRel = 'status-routed-untracked.txt';
      const untrackedAbs = path.join(mainRepo, untrackedRel);
      try {
        fs.writeFileSync(untrackedAbs, 'hello from untracked\nsecond line\n');

        const untrackedPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', untrackedRel, {
          includeUncommitted: true,
          status: 'U',
        });
        assert.ok(untrackedPatch.patch.includes(`diff --git a/${untrackedRel} b/${untrackedRel}`));
        assert.ok(untrackedPatch.patch.includes(`+++ b/${untrackedRel}`));
        assert.ok(untrackedPatch.patch.includes('+hello from untracked'));

        // Truncate inside the --no-index header
        const tinyPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', untrackedRel, {
          includeUncommitted: true,
          status: 'U',
          maxPatchBytes: 18,
        });
        assert.equal(tinyPatch.truncated, true);
        assert.ok(Buffer.byteLength(tinyPatch.patch, 'utf8') <= 18);

        // Explicit tracked status 'A' and 'M' return tracked diff patches
        const addedPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'added.txt', {
          includeUncommitted: true,
          status: 'A',
        });
        assert.ok(addedPatch.patch.includes('+hello'));

        const modPatch = await getFilePatch(mainRepo, mainBaseSha, 'HEAD', 'keep.txt', {
          includeUncommitted: true,
          status: 'M',
        });
        assert.ok(modPatch.patch.includes('+line2-edited'));
      } finally {
        fs.rmSync(untrackedAbs, { force: true });
      }
    });
  });

  describe('Task 1 batch diff streaming and LRU caches', () => {
    it('getFilePatchesBatch returns matching patches for mixed tracked, renamed, glob-like, binary, truncated, and untracked files', async () => {
      const batchRepo = path.join(tmpRoot, 'batch-repo');
      initRepo(batchRepo, 'main');
      const base = commitFile(batchRepo, 'keep.txt', 'alpha\nbeta\ngamma\n', 'base keep');
      commitFile(batchRepo, 'gone.txt', 'delete me 1\ndelete me 2\n', 'base gone');
      commitFile(
        batchRepo,
        'old-name.txt',
        'rename line 1\nrename line 2\nrename line 3\n',
        'base rename',
      );
      const baseSha = gitSync(batchRepo, ['rev-parse', 'HEAD']);

      gitSync(batchRepo, ['checkout', '-b', 'feat/batch']);
      fs.writeFileSync(path.join(batchRepo, 'keep.txt'), 'alpha\nbeta-mod\ngamma\n');
      fs.writeFileSync(path.join(batchRepo, 'added.txt'), 'new 1\nnew 2\n');
      fs.writeFileSync(path.join(batchRepo, '[id].tsx'), 'export const id = 42;\n');
      fs.writeFileSync(
        path.join(batchRepo, 'pic.bin'),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
      );
      gitSync(batchRepo, ['add', '--', 'keep.txt', 'added.txt', '[id].tsx', 'pic.bin']);
      gitSync(batchRepo, ['rm', 'gone.txt']);
      gitSync(batchRepo, ['mv', 'old-name.txt', 'new-name.txt']);
      execFileSync('git', ['commit', '-m', 'batch changes'], { cwd: batchRepo, encoding: 'utf8' });

      const untrackedRel = 'draft-untracked.txt';
      fs.writeFileSync(path.join(batchRepo, untrackedRel), 'draft line 1\ndraft line 2\n');

      const items = [
        { key: 'mod', filePath: 'keep.txt', status: 'M' },
        { key: 'add', filePath: 'added.txt', status: 'A' },
        { key: 'del', filePath: 'gone.txt', status: 'D' },
        { key: 'ren', filePath: 'new-name.txt', oldPath: 'old-name.txt', status: 'R' },
        { key: 'glob', filePath: '[id].tsx', status: 'A' },
        { key: 'bin', filePath: 'pic.bin', status: 'A' },
        { key: 'untracked', filePath: untrackedRel, status: 'U' },
      ];

      const batch = await getFilePatchesBatch(batchRepo, baseSha, 'HEAD', items, {
        includeUncommitted: true,
      });

      assert.equal(Object.keys(batch).length, items.length);
      assert.equal(batch.mod.path, 'keep.txt');
      assert.ok(batch.mod.patch.includes('-beta'));
      assert.ok(batch.mod.patch.includes('+beta-mod'));
      assert.equal(batch.mod.isBinary, false);

      assert.equal(batch.add.path, 'added.txt');
      assert.ok(batch.add.patch.includes('+new 1'));

      assert.equal(batch.del.path, 'gone.txt');
      assert.ok(batch.del.patch.includes('-delete me 1'));

      assert.equal(batch.ren.path, 'new-name.txt');
      assert.ok(batch.ren.patch.includes('rename from old-name.txt'));
      assert.ok(batch.ren.patch.includes('rename to new-name.txt'));

      assert.equal(batch.glob.path, '[id].tsx');
      assert.equal(
        batch.glob.patch.split('\n').filter((l) => l.startsWith('diff --git ')).length,
        1,
      );
      assert.ok(batch.glob.patch.includes('+export const id = 42;'));

      assert.equal(batch.bin.path, 'pic.bin');
      assert.equal(batch.bin.isBinary, true);

      assert.equal(batch.untracked.path, untrackedRel);
      assert.equal(batch.untracked.isBinary, false);
      assert.ok(batch.untracked.patch.includes(`diff --git a/${untrackedRel} b/${untrackedRel}`));
      assert.ok(batch.untracked.patch.includes('--- /dev/null'));
      assert.ok(batch.untracked.patch.includes(`+++ b/${untrackedRel}`));
      assert.ok(batch.untracked.patch.includes('@@ -0,0 +1,2 @@'));
      assert.ok(batch.untracked.patch.includes('+draft line 1'));

      // Verify maxPatchBytes truncation in batch mode
      const truncated = await getFilePatchesBatch(
        batchRepo,
        baseSha,
        'HEAD',
        [
          { key: 'mod', filePath: 'keep.txt', status: 'M' },
          { key: 'untracked', filePath: untrackedRel, status: 'U' },
        ],
        { includeUncommitted: true, maxPatchBytes: 40 },
      );
      assert.equal(truncated.mod.truncated, true);
      assert.ok(Buffer.byteLength(truncated.mod.patch, 'utf8') <= 40);
      assert.equal(truncated.untracked.truncated, true);
      assert.ok(Buffer.byteLength(truncated.untracked.patch, 'utf8') <= 40);

      // Verify binary untracked file detection
      const binUntracked = 'untracked.bin';
      fs.writeFileSync(path.join(batchRepo, binUntracked), Buffer.from([0x01, 0x02, 0x00, 0x03]));
      const binBatch = await getFilePatchesBatch(
        batchRepo,
        baseSha,
        'HEAD',
        [{ key: 'ub', filePath: binUntracked, status: 'U' }],
        { includeUncommitted: true },
      );
      assert.equal(binBatch.ub.isBinary, true);

      // Also verify unborn HEAD repo works with getFilePatchesBatch
      const unbornBatchRepo = path.join(tmpRoot, 'unborn-batch-repo');
      initRepo(unbornBatchRepo, 'main');
      fs.writeFileSync(path.join(unbornBatchRepo, 'staged.txt'), 'staged line\n');
      gitSync(unbornBatchRepo, ['add', '--', 'staged.txt']);
      fs.writeFileSync(path.join(unbornBatchRepo, 'fresh.txt'), 'fresh line\n');
      const unbornBatch = await getFilePatchesBatch(
        unbornBatchRepo,
        EMPTY_TREE_SHA,
        'HEAD',
        [
          { key: 's', filePath: 'staged.txt', status: 'A' },
          { key: 'u', filePath: 'fresh.txt', status: 'U' },
        ],
        { includeUncommitted: true },
      );
      assert.ok(unbornBatch.s.patch.includes('+staged line'));
      assert.ok(unbornBatch.u.patch.includes('+fresh line'));
      void base;
    });

    it('getFilePatch caches by opts.cacheKey and invalidates when cacheKey changes', async () => {
      const cacheRepo = path.join(tmpRoot, 'patch-cache-repo');
      initRepo(cacheRepo, 'main');
      const base = commitFile(cacheRepo, 'file.txt', 'v1\n', 'v1');
      fs.writeFileSync(path.join(cacheRepo, 'file.txt'), 'v2\n');

      const p1 = await getFilePatch(cacheRepo, base, 'HEAD', 'file.txt', {
        includeUncommitted: true,
        status: 'M',
        cacheKey: 'ck-1',
      });
      assert.ok(p1.patch.includes('+v2'));

      // Mutate file on disk without changing cacheKey -> must serve cached v2 patch
      fs.writeFileSync(path.join(cacheRepo, 'file.txt'), 'v3\n');
      const p1Cached = await getFilePatch(cacheRepo, base, 'HEAD', 'file.txt', {
        includeUncommitted: true,
        status: 'M',
        cacheKey: 'ck-1',
      });
      assert.equal(p1Cached.patch, p1.patch);
      assert.ok(p1Cached.patch.includes('+v2'));

      // Change cacheKey -> must invalidate and return v3 patch
      const p2 = await getFilePatch(cacheRepo, base, 'HEAD', 'file.txt', {
        includeUncommitted: true,
        status: 'M',
        cacheKey: 'ck-2',
      });
      assert.ok(p2.patch.includes('+v3'));
      assert.notEqual(p2.patch, p1.patch);
    });

    it('listCommits caches immutable results by resolved headSha and distinct maxCommits while ignoring headSha for non-HEAD headRef', async () => {
      const full1 = await listCommits(singleBranchRepo, EMPTY_TREE_SHA, 'HEAD', {
        headSha: singleC2,
        maxCommits: 1,
      });
      const full2 = await listCommits(singleBranchRepo, EMPTY_TREE_SHA, 'HEAD', {
        headSha: singleC2,
        maxCommits: 2,
      });
      assert.equal(full1.length, 1);
      assert.equal(full1[0].sha, singleC2);
      assert.equal(full2.length, 2);

      // Mutate returned array/entry and verify cached entry is unaffected
      full1[0].files.push('mutated.txt');
      full1.pop();
      const full1Again = await listCommits(singleBranchRepo, EMPTY_TREE_SHA, 'HEAD', {
        headSha: singleC2,
        maxCommits: 1,
      });
      assert.equal(full1Again.length, 1);
      assert.equal(full1Again[0].files.includes('mutated.txt'), false);

      // Non-HEAD headRef ignores opts.headSha and does not collide with mainRepo HEAD entry
      const nonHead = await listCommits(mainRepo, mainBaseSha, featCommit1, {
        headSha: featCommit3,
      });
      assert.deepEqual(
        nonHead.map((c) => c.sha),
        [featCommit1],
      );
      const headFull = await listCommits(mainRepo, mainBaseSha, 'HEAD', {
        headSha: featCommit3,
      });
      assert.deepEqual(
        headFull.map((c) => c.sha),
        [featCommit1, featCommit2, featCommit3],
      );
    });

    it('getFilePatchesBatch rejects with AbortError when passed an aborted AbortSignal', async () => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () =>
          getFilePatchesBatch(
            mainRepo,
            mainBaseSha,
            'HEAD',
            [{ key: 'mod', filePath: 'keep.txt', status: 'M' }],
            { signal: controller.signal },
          ),
        (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
      );
    });

    it('concatenates consecutive diff sections for regular-to-symlink typechange under shared maxPatchBytes', async () => {
      const tcRepo = path.join(tmpRoot, 'typechange-repo');
      initRepo(tcRepo, 'main');
      const base = commitFile(tcRepo, 'entry', 'original file content\n', 'add regular file');
      const entryPath = path.join(tcRepo, 'entry');
      fs.unlinkSync(entryPath);
      fs.symlinkSync('target.txt', entryPath);
      gitSync(tcRepo, ['add', 'entry']);
      execFileSync('git', ['commit', '-m', 'replace regular file with symlink'], {
        cwd: tcRepo,
        encoding: 'utf8',
      });

      const batch = await getFilePatchesBatch(
        tcRepo,
        base,
        'HEAD',
        [{ key: 'tc', filePath: 'entry', status: 'T' }],
        { includeUncommitted: false },
      );
      assert.ok(
        batch.tc.patch.includes('deleted file mode 100644'),
        `expected deleted regular file section in:\n${batch.tc.patch}`,
      );
      assert.ok(
        batch.tc.patch.includes('new file mode 120000'),
        `expected new symlink section in:\n${batch.tc.patch}`,
      );
      assert.ok(batch.tc.patch.includes('-original file content'));
      assert.ok(batch.tc.patch.includes('+target.txt'));
    });

    it('matches batch diff headers even when diff.noprefix=true or diff.mnemonicPrefix=true', async () => {
      for (const [cfgKey, cfgVal] of [
        ['diff.noprefix', 'true'],
        ['diff.mnemonicPrefix', 'true'],
      ]) {
        const cfgRepo = path.join(tmpRoot, `cfg-${cfgKey.replace('.', '-')}`);
        initRepo(cfgRepo, 'main');
        gitSync(cfgRepo, ['config', cfgKey, cfgVal]);
        const base = commitFile(cfgRepo, 'hello.txt', 'before\n', 'init');
        fs.writeFileSync(path.join(cfgRepo, 'hello.txt'), 'after\n');
        gitSync(cfgRepo, ['add', 'hello.txt']);
        execFileSync('git', ['commit', '-m', 'edit'], { cwd: cfgRepo, encoding: 'utf8' });

        const batch = await getFilePatchesBatch(
          cfgRepo,
          base,
          'HEAD',
          [{ key: 'h', filePath: 'hello.txt', status: 'M' }],
          { includeUncommitted: false },
        );
        assert.equal(batch.h.path, 'hello.txt');
        assert.ok(batch.h.patch.includes('diff --git a/hello.txt b/hello.txt'));
        assert.ok(batch.h.patch.includes('-before'));
        assert.ok(batch.h.patch.includes('+after'));
      }
    });

    it('rejects getFilePatchesBatch on invalid baseSha without partial caching', async () => {
      const badSha = '0'.repeat(40);
      await assert.rejects(
        () =>
          getFilePatchesBatch(
            mainRepo,
            badSha,
            'HEAD',
            [{ key: 'mod', filePath: 'keep.txt', status: 'M', cacheKey: 'bad-base-ck' }],
            { includeUncommitted: false },
          ),
        (err) => err instanceof Error && err.code !== 0,
      );
    });

    it('returns empty patch without cache poisoning when untracked file is deleted before diff (ENOENT)', async () => {
      const enoentRepo = path.join(tmpRoot, 'enoent-untracked-repo');
      initRepo(enoentRepo, 'main');
      const base = commitFile(enoentRepo, 'init.txt', 'base\n', 'init');
      const rel = 'ephemeral.txt';
      const abs = path.join(enoentRepo, rel);

      const missing = await getFilePatchesBatch(
        enoentRepo,
        base,
        'HEAD',
        [{ key: 'u', filePath: rel, status: 'U', cacheKey: 'eph-ck' }],
        { includeUncommitted: true },
      );
      assert.deepEqual(missing.u, {
        path: rel,
        patch: '',
        isBinary: false,
        truncated: false,
      });

      // Recreate with the SAME cacheKey -> must NOT return stale cached empty patch
      fs.writeFileSync(abs, 'recreated line\n');
      const recreated = await getFilePatchesBatch(
        enoentRepo,
        base,
        'HEAD',
        [{ key: 'u', filePath: rel, status: 'U', cacheKey: 'eph-ck' }],
        { includeUncommitted: true },
      );
      assert.ok(
        recreated.u.patch.includes('+recreated line'),
        `expected recreated patch, got:\n${recreated.u.patch}`,
      );
    });

    it('pins listCommits git log to opts.headSha after HEAD advances', async () => {
      const pinRepo = path.join(tmpRoot, 'pin-headsha-repo');
      initRepo(pinRepo, 'main');
      const base = commitFile(pinRepo, 'base.txt', 'b\n', 'base');
      const c1 = commitFile(pinRepo, 'c1.txt', '1\n', 'commit 1');
      commitFile(pinRepo, 'c2.txt', '2\n', 'commit 2');

      const commits = await listCommits(pinRepo, base, 'HEAD', { headSha: c1 });
      assert.deepEqual(
        commits.map((c) => c.sha),
        [c1],
      );
    });
  });

  describe('large untracked binary probe', () => {
    it('reports isBinary: true for an untracked binary file larger than 4 MB', async () => {
      const largeRepo = path.join(tmpRoot, 'large-untracked-bin-repo');
      initRepo(largeRepo, 'main');
      const base = commitFile(largeRepo, 'init.txt', 'hello\n', 'init');
      const rel = 'large-binary.png';
      const abs = path.join(largeRepo, rel);
      const size = 4 * 1024 * 1024 + 64;
      const buf = Buffer.alloc(size, 0x41);
      // Put PNG signature + NUL byte inside the header
      buf[0] = 0x89;
      buf[1] = 0x50;
      buf[2] = 0x4e;
      buf[3] = 0x47;
      buf[4] = 0x00;
      buf[5] = 0xff;
      fs.writeFileSync(abs, buf);

      const summary = await getBranchDiffSummary(largeRepo, base, 'HEAD', {
        includeUncommitted: true,
      });
      const entry = summary.files.find((f) => f.path === rel);
      assert.ok(entry, 'expected untracked file in diff summary');
      assert.equal(entry.status, 'U');
      assert.equal(entry.isBinary, true);
    });
  });

  describe('isVanishedError & MAX_IMAGE_BLOB_BYTES', () => {
    it('exports MAX_IMAGE_BLOB_BYTES as 10 MiB and isVanishedError as a function', () => {
      assert.equal(MAX_IMAGE_BLOB_BYTES, 10 * 1024 * 1024);
      assert.equal(typeof isVanishedError, 'function');
      assert.equal(isVanishedError(null, path.join(tmpRoot, 'does-not-exist-xyz')), true);
      assert.equal(isVanishedError({ code: 'ENOENT' }, mainRepo), true);
      assert.equal(isVanishedError({ stderr: 'fatal: not a git repository' }, mainRepo), true);
      assert.equal(isVanishedError({ code: 1, stderr: 'other error' }, mainRepo), false);
    });
  });

  describe('readFileBlob', () => {
    const oldPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0xfe, 0x00, 0x10]);
    const newPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0xfd, 0xfc, 0x00, 0x20, 0x30]);
    const wtPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x00, 0x03, 0xfb, 0xfa, 0x00, 0x40, 0x50, 0x60,
    ]);
    let blobRepo;
    let blobBase;
    let blobHead;

    before(() => {
      blobRepo = path.join(tmpRoot, 'blob-repo');
      initRepo(blobRepo, 'main');
      // Base commit with binary png, file to delete, file to rename, and committed symlink
      fs.writeFileSync(path.join(blobRepo, 'pic.png'), oldPng);
      fs.writeFileSync(path.join(blobRepo, 'del.png'), oldPng);
      fs.writeFileSync(path.join(blobRepo, 'old-pic.png'), oldPng);
      fs.writeFileSync(path.join(blobRepo, '-icon test.png'), oldPng);
      fs.symlinkSync('pic.png', path.join(blobRepo, 'link.png'));
      gitSync(blobRepo, [
        'add',
        '--',
        'pic.png',
        'del.png',
        'old-pic.png',
        '-icon test.png',
        'link.png',
      ]);
      execFileSync('git', ['commit', '-m', 'base'], { cwd: blobRepo, encoding: 'utf8' });
      blobBase = gitSync(blobRepo, ['rev-parse', 'HEAD']);

      // Head commit modifies pic.png, adds added.png, deletes del.png, renames old-pic.png -> new-pic.png
      fs.writeFileSync(path.join(blobRepo, 'pic.png'), newPng);
      fs.writeFileSync(path.join(blobRepo, 'added.png'), newPng);
      gitSync(blobRepo, ['rm', '--', 'del.png']);
      gitSync(blobRepo, ['mv', '--', 'old-pic.png', 'new-pic.png']);
      fs.writeFileSync(path.join(blobRepo, '-icon test.png'), newPng);
      gitSync(blobRepo, ['add', '--', 'pic.png', 'added.png', '-icon test.png']);
      execFileSync('git', ['commit', '-m', 'head'], { cwd: blobRepo, encoding: 'utf8' });
      blobHead = gitSync(blobRepo, ['rev-parse', 'HEAD']);

      // Uncommitted working-tree modification and working-tree symlink
      fs.writeFileSync(path.join(blobRepo, 'pic.png'), wtPng);
      fs.symlinkSync('pic.png', path.join(blobRepo, 'wt-link.png'));
    });

    it('reads byte-identical Buffers for old (baseSha) and new (committed vs working tree)', async () => {
      const oldRes = await readFileBlob(blobRepo, blobBase, 'HEAD', 'pic.png', {
        side: 'old',
        status: 'M',
      });
      assert.equal(oldRes.status, 'ok');
      assert.equal(oldRes.byteLength, oldPng.length);
      assert.ok(Buffer.isBuffer(oldRes.buffer));
      assert.ok(oldRes.buffer.equals(oldPng));

      const newCommitted = await readFileBlob(blobRepo, blobBase, blobHead, 'pic.png', {
        side: 'new',
        status: 'M',
        includeUncommitted: false,
      });
      assert.equal(newCommitted.status, 'ok');
      assert.equal(newCommitted.byteLength, newPng.length);
      assert.ok(newCommitted.buffer.equals(newPng));

      const newWt = await readFileBlob(blobRepo, blobBase, 'HEAD', 'pic.png', {
        side: 'new',
        status: 'M',
        includeUncommitted: true,
      });
      assert.equal(newWt.status, 'ok');
      assert.equal(newWt.byteLength, wtPng.length);
      assert.ok(newWt.buffer.equals(wtPng));
    });

    it('handles status A/U/D/R/C, EMPTY_TREE_SHA, null baseSha, unborn HEAD, and tricky paths', async () => {
      // A / U -> old missing
      assert.deepEqual(
        await readFileBlob(blobRepo, blobBase, 'HEAD', 'added.png', { side: 'old', status: 'A' }),
        { status: 'missing' },
      );
      assert.deepEqual(
        await readFileBlob(blobRepo, blobBase, 'HEAD', 'added.png', { side: 'old', status: 'U' }),
        { status: 'missing' },
      );

      // D -> new missing
      assert.deepEqual(
        await readFileBlob(blobRepo, blobBase, 'HEAD', 'del.png', { side: 'new', status: 'D' }),
        { status: 'missing' },
      );

      // R / C with oldPath -> old reads oldPath at baseSha
      for (const st of ['R', 'C']) {
        const renamedOld = await readFileBlob(blobRepo, blobBase, 'HEAD', 'new-pic.png', {
          side: 'old',
          oldPath: 'old-pic.png',
          status: st,
        });
        assert.equal(renamedOld.status, 'ok');
        assert.ok(renamedOld.buffer.equals(oldPng));
      }

      // EMPTY_TREE_SHA or null baseSha -> old missing
      assert.deepEqual(
        await readFileBlob(blobRepo, EMPTY_TREE_SHA, 'HEAD', 'pic.png', {
          side: 'old',
          status: 'M',
        }),
        { status: 'missing' },
      );
      assert.deepEqual(
        await readFileBlob(blobRepo, null, 'HEAD', 'pic.png', { side: 'old', status: 'M' }),
        { status: 'missing' },
      );

      // Unborn HEAD with includeUncommitted: false -> new missing
      assert.deepEqual(
        await readFileBlob(unbornRepo, EMPTY_TREE_SHA, 'HEAD', 'anything.png', {
          side: 'new',
          status: 'A',
          includeUncommitted: false,
        }),
        { status: 'missing' },
      );

      // Paths containing spaces and leading '-'
      const dashOld = await readFileBlob(blobRepo, blobBase, 'HEAD', '-icon test.png', {
        side: 'old',
        status: 'M',
      });
      assert.equal(dashOld.status, 'ok');
      assert.ok(dashOld.buffer.equals(oldPng));

      const dashNew = await readFileBlob(blobRepo, blobBase, 'HEAD', '-icon test.png', {
        side: 'new',
        status: 'M',
        includeUncommitted: false,
      });
      assert.equal(dashNew.status, 'ok');
      assert.ok(dashNew.buffer.equals(newPng));
    });

    it('enforces maxBytes pre-read on both committed and working-tree files', async () => {
      const committedTooLarge = await readFileBlob(blobRepo, blobBase, 'HEAD', 'pic.png', {
        side: 'old',
        status: 'M',
        maxBytes: 4,
      });
      assert.deepEqual(committedTooLarge, {
        status: 'too_large',
        byteLength: oldPng.length,
        maxBytes: 4,
      });

      const wtTooLarge = await readFileBlob(blobRepo, blobBase, 'HEAD', 'pic.png', {
        side: 'new',
        status: 'M',
        includeUncommitted: true,
        maxBytes: 4,
      });
      assert.deepEqual(wtTooLarge, {
        status: 'too_large',
        byteLength: wtPng.length,
        maxBytes: 4,
      });
    });

    it('rejects committed and working-tree symlinks with non_regular', async () => {
      const committedLink = await readFileBlob(blobRepo, blobBase, 'HEAD', 'link.png', {
        side: 'old',
        status: 'M',
      });
      assert.deepEqual(committedLink, { status: 'non_regular' });

      const wtLink = await readFileBlob(blobRepo, blobBase, 'HEAD', 'wt-link.png', {
        side: 'new',
        status: 'U',
        includeUncommitted: true,
      });
      assert.deepEqual(wtLink, { status: 'non_regular' });
    });

    it('falls back headRef to HEAD when includeUncommitted is false and headRef is empty or null', async () => {
      for (const emptyRef of ['', null]) {
        const res = await readFileBlob(blobRepo, blobBase, emptyRef, 'pic.png', {
          side: 'new',
          status: 'M',
          includeUncommitted: false,
        });
        assert.equal(res.status, 'ok');
        assert.ok(res.buffer.equals(newPng));
      }
    });

    it('reads oldPath on side=old whenever oldPath is non-empty regardless of status', async () => {
      for (const st of [undefined, 'M']) {
        const opts = { side: 'old', oldPath: 'old-pic.png' };
        if (st !== undefined) opts.status = st;
        const res = await readFileBlob(blobRepo, blobBase, 'HEAD', 'new-pic.png', opts);
        assert.equal(res.status, 'ok');
        assert.ok(res.buffer.equals(oldPng));
      }
    });

    it('returns non_regular for trailing-slash directory paths instead of reading a child', async () => {
      const dirRepo = path.join(tmpRoot, 'dir-blob-repo');
      initRepo(dirRepo, 'main');
      const base = commitFile(
        dirRepo,
        'assets/dir.png/child.txt',
        'child content\n',
        'add dir child',
      );
      const res = await readFileBlob(dirRepo, base, 'HEAD', 'assets/dir.png/', {
        side: 'new',
        includeUncommitted: false,
      });
      assert.deepEqual(res, { status: 'non_regular' });
    });

    it('returns missing for a nonexistent 40-char hex baseSha instead of throwing', async () => {
      const missingSha = '0'.repeat(40);
      const res = await readFileBlob(blobRepo, missingSha, 'HEAD', 'pic.png', {
        side: 'old',
        status: 'M',
      });
      assert.deepEqual(res, { status: 'missing' });
    });

    it('runGitBuffer rejects cleanly with AbortError when aborted synchronously after invocation', async () => {
      const controller = new AbortController();
      const promise = runGitBuffer(blobRepo, ['rev-parse', 'HEAD'], {
        signal: controller.signal,
      });
      controller.abort();
      await assert.rejects(
        () => promise,
        (err) => err && err.name === 'AbortError',
      );
    });
  });

  describe('probeWorkingTreeFile', () => {
    let probeRoot;

    before(() => {
      probeRoot = path.join(tmpRoot, 'probe-wt-files');
      fs.mkdirSync(path.join(probeRoot, 'subdir'), { recursive: true });

      fs.writeFileSync(path.join(probeRoot, 'small.txt'), 'hello world\n', 'utf8');
      fs.writeFileSync(path.join(probeRoot, 'large-text.txt'), 'a'.repeat(32 * 1024), 'utf8');

      const binEarly = Buffer.alloc(16 * 1024, 0x41);
      binEarly[100] = 0x00;
      fs.writeFileSync(path.join(probeRoot, 'binary-early.bin'), binEarly);

      const nulPastProbe = Buffer.alloc(16 * 1024, 0x42);
      nulPastProbe[8192] = 0x00;
      fs.writeFileSync(path.join(probeRoot, 'nul-past-8k.txt'), nulPastProbe);

      fs.writeFileSync(path.join(probeRoot, 'over-1mib.txt'), Buffer.alloc(1024 * 1024 + 17, 0x61));
      fs.writeFileSync(path.join(probeRoot, 'empty.txt'), Buffer.alloc(0));
      fs.symlinkSync('small.txt', path.join(probeRoot, 'link.txt'));
    });

    it('probes small and >8 KiB text files capped at 8,192 bytes while preserving full byteLength', async () => {
      const smallRes = await probeWorkingTreeFile(probeRoot, 'small.txt', {
        maxBytes: 1024 * 1024,
      });
      assert.equal(smallRes.status, 'ok');
      assert.equal(smallRes.byteLength, 12);
      assert.equal(smallRes.probeBuffer.toString('utf8'), 'hello world\n');

      const largeRes = await probeWorkingTreeFile(probeRoot, 'large-text.txt', {
        maxBytes: 1024 * 1024,
      });
      assert.equal(largeRes.status, 'ok');
      assert.equal(largeRes.byteLength, 32 * 1024);
      assert.equal(largeRes.probeBuffer.length, 8192);
      assert.equal(largeRes.probeBuffer.includes(0), false);
    });

    it('detects NUL bytes within first 8 KiB and ignores NUL bytes past 8 KiB', async () => {
      const binRes = await probeWorkingTreeFile(probeRoot, 'binary-early.bin', {
        maxBytes: 1024 * 1024,
      });
      assert.equal(binRes.status, 'ok');
      assert.equal(binRes.byteLength, 16 * 1024);
      assert.equal(binRes.probeBuffer.length, 8192);
      assert.equal(binRes.probeBuffer.includes(0), true);

      const pastRes = await probeWorkingTreeFile(probeRoot, 'nul-past-8k.txt', {
        maxBytes: 1024 * 1024,
      });
      assert.equal(pastRes.status, 'ok');
      assert.equal(pastRes.byteLength, 16 * 1024);
      assert.equal(pastRes.probeBuffer.length, 8192);
      assert.equal(pastRes.probeBuffer.includes(0), false);
    });

    it('returns too_large for files exceeding maxBytes without reading content', async () => {
      const res = await probeWorkingTreeFile(probeRoot, 'over-1mib.txt', {
        maxBytes: 1024 * 1024,
      });
      assert.deepEqual(res, {
        status: 'too_large',
        byteLength: 1024 * 1024 + 17,
        maxBytes: 1024 * 1024,
      });
    });

    it('returns non_regular for symlinks and directories, missing for absent paths, and ok for empty files', async () => {
      const linkRes = await probeWorkingTreeFile(probeRoot, 'link.txt', {
        maxBytes: 1024 * 1024,
      });
      assert.deepEqual(linkRes, { status: 'non_regular' });

      const dirRes = await probeWorkingTreeFile(probeRoot, 'subdir', {
        maxBytes: 1024 * 1024,
      });
      assert.deepEqual(dirRes, { status: 'non_regular' });

      const missingRes = await probeWorkingTreeFile(probeRoot, 'does-not-exist.txt', {
        maxBytes: 1024 * 1024,
      });
      assert.deepEqual(missingRes, { status: 'missing' });

      const notDirRes = await probeWorkingTreeFile(probeRoot, 'small.txt/child', {
        maxBytes: 1024 * 1024,
      });
      assert.deepEqual(notDirRes, { status: 'missing' });

      const emptyRes = await probeWorkingTreeFile(probeRoot, 'empty.txt', {
        maxBytes: 1024 * 1024,
      });
      assert.equal(emptyRes.status, 'ok');
      assert.equal(emptyRes.byteLength, 0);
      assert.equal(emptyRes.probeBuffer.length, 0);
    });

    it('rejects with AbortError when signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () =>
          probeWorkingTreeFile(probeRoot, 'small.txt', {
            maxBytes: 1024 * 1024,
            signal: controller.signal,
          }),
        (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
      );
    });
  });

  describe('snapshot diffing, numstats & image blob serving', () => {
    let snapRepo;
    let snapDataDir;
    let snapStore;
    let initialHead;
    let pngV1;
    let pngV2;

    before(() => {
      snapRepo = path.join(tmpRoot, 'snap-repo');
      snapDataDir = path.join(tmpRoot, 'snap-data');
      fs.mkdirSync(snapDataDir, { recursive: true });
      initRepo(snapRepo, 'main');
      initialHead = commitFile(snapRepo, 'code.txt', 'alpha\nbeta\ngamma\n', 'initial code');
      commitFile(snapRepo, 'del.txt', 'to be removed\nline 2\n', 'initial del');
      commitFile(snapRepo, 'clean.txt', 'stays untouched\n', 'initial clean');
      initialHead = gitSync(snapRepo, ['rev-parse', 'HEAD']);
      snapStore = createTurnStore(snapDataDir);

      // Minimal distinct PNG byte sequences
      pngV1 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01, 0x11, 0x22, 0x33,
      ]);
      pngV2 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x02, 0xaa, 0xbb, 0xcc,
      ]);
    });

    function listGitFiles(repoDir) {
      const gitDir = path.join(repoDir, '.git');
      const results = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const rel = path.relative(gitDir, full);
          if (entry.isDirectory()) walk(full);
          else results.push(rel);
        }
      };
      walk(gitDir);
      return results.sort();
    }

    function listSnapTmpDirs() {
      return fs
        .readdirSync(os.tmpdir())
        .filter((name) => name.startsWith('agy-snap-diff-'))
        .sort();
    }

    it('normalizeNoIndexPatchHeader normalizes diff --git, ---, +++, and Binary files headers', () => {
      const modPatch = [
        'diff --git a/tmp/old123 b/tmp/new456',
        'index 1111111..2222222 100644',
        '--- a/tmp/old123',
        '+++ b/tmp/new456',
        '@@ -1,2 +1,2 @@',
        '-old',
        '+new',
      ].join('\n');
      const normMod = normalizeNoIndexPatchHeader(modPatch, 'src/app.js');
      assert.ok(normMod.includes('diff --git a/src/app.js b/src/app.js'));
      assert.ok(normMod.includes('--- a/src/app.js'));
      assert.ok(normMod.includes('+++ b/src/app.js'));

      const addPatch = [
        'diff --git a/dev/null b/tmp/new456',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/tmp/new456',
        '@@ -0,0 +1 @@',
        '+hello',
      ].join('\n');
      const normAdd = normalizeNoIndexPatchHeader(addPatch, 'src/new.js');
      assert.ok(normAdd.includes('diff --git a/src/new.js b/src/new.js'));
      assert.ok(normAdd.includes('--- /dev/null'));
      assert.ok(normAdd.includes('+++ b/src/new.js'));

      const delPatch = [
        'diff --git a/tmp/old123 b/dev/null',
        'deleted file mode 100644',
        '--- a/tmp/old123',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-bye',
      ].join('\n');
      const normDel = normalizeNoIndexPatchHeader(delPatch, 'src/old.js');
      assert.ok(normDel.includes('diff --git a/src/old.js b/src/old.js'));
      assert.ok(normDel.includes('--- a/src/old.js'));
      assert.ok(normDel.includes('+++ /dev/null'));

      const binPatch = [
        'diff --git a/tmp/old123 b/tmp/new456',
        'index 1111111..2222222 100644',
        'Binary files /tmp/old123 and /tmp/new456 differ',
      ].join('\n');
      const normBin = normalizeNoIndexPatchHeader(binPatch, 'assets/sprite.png');
      assert.ok(normBin.includes('diff --git a/assets/sprite.png b/assets/sprite.png'));
      assert.ok(
        normBin.includes('Binary files a/assets/sprite.png and b/assets/sprite.png differ'),
      );
    });

    it('getSnapshotFilePatch handles overlay, commit, live, added, deleted, binary, oversized, and expired cases', async () => {
      const gitBefore = listGitFiles(snapRepo);
      const tmpBefore = listSnapTmpDirs();

      // (a) Overlay v1 -> overlay v2 (uncommitted edit)
      fs.writeFileSync(path.join(snapRepo, 'code.txt'), 'alpha\nbeta-v1\ngamma\n');
      const snap1 = (await captureRepoState(snapRepo, snapDataDir)).state;

      fs.writeFileSync(path.join(snapRepo, 'code.txt'), 'alpha\nbeta-v2\ngamma\ndelta\n');
      const snap2 = (await captureRepoState(snapRepo, snapDataDir)).state;

      const overlayPatch = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        snap1,
        snap2,
        'code.txt',
      );
      assert.equal(overlayPatch.path, 'code.txt');
      assert.equal(overlayPatch.isBinary, false);
      assert.equal(overlayPatch.truncated, false);
      assert.equal(overlayPatch.notice, undefined);
      assert.ok(overlayPatch.patch.includes('--- a/code.txt'));
      assert.ok(overlayPatch.patch.includes('+++ b/code.txt'));
      assert.ok(overlayPatch.patch.includes('-beta-v1'));
      assert.ok(overlayPatch.patch.includes('+beta-v2'));
      assert.ok(overlayPatch.patch.includes('+delta'));

      // (b) Committed headSha -> overlay blob
      const cleanSnap = { headSha: initialHead, overlays: {} };
      const commitToOverlay = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        cleanSnap,
        snap1,
        'code.txt',
      );
      assert.ok(commitToOverlay.patch.includes('-beta'));
      assert.ok(commitToOverlay.patch.includes('+beta-v1'));

      // (c) Overlay blob -> live working tree (afterState: null), bypassing patch LRU cache
      fs.writeFileSync(path.join(snapRepo, 'code.txt'), 'alpha\nbeta-live-1\ngamma\n');
      const livePatch1 = await getSnapshotFilePatch(snapRepo, snapDataDir, snap1, null, 'code.txt');
      assert.ok(livePatch1.patch.includes('+beta-live-1'));

      fs.writeFileSync(path.join(snapRepo, 'code.txt'), 'alpha\nbeta-live-2\ngamma\n');
      const livePatch2 = await getSnapshotFilePatch(snapRepo, snapDataDir, snap1, null, 'code.txt');
      assert.ok(livePatch2.patch.includes('+beta-live-2'));
      assert.ok(!livePatch2.patch.includes('+beta-live-1'));

      // (d) Added untracked file (--- /dev/null)
      fs.writeFileSync(path.join(snapRepo, 'added-new.txt'), 'brand new line\n');
      const snapWithAdd = (await captureRepoState(snapRepo, snapDataDir)).state;
      const addPatch = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        cleanSnap,
        snapWithAdd,
        'added-new.txt',
      );
      assert.ok(addPatch.patch.includes('--- /dev/null'));
      assert.ok(addPatch.patch.includes('+++ b/added-new.txt'));
      assert.ok(addPatch.patch.includes('+brand new line'));

      // (e) Deleted file (+++ /dev/null)
      fs.unlinkSync(path.join(snapRepo, 'del.txt'));
      const snapWithDel = (await captureRepoState(snapRepo, snapDataDir)).state;
      const delPatch = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        cleanSnap,
        snapWithDel,
        'del.txt',
      );
      assert.ok(delPatch.patch.includes('--- a/del.txt'));
      assert.ok(delPatch.patch.includes('+++ /dev/null'));
      assert.ok(delPatch.patch.includes('-to be removed'));

      // (f) Binary image diff (untracked v1 -> v2)
      fs.writeFileSync(path.join(snapRepo, 'sprite.png'), pngV1);
      const snapPng1 = (await captureRepoState(snapRepo, snapDataDir)).state;
      fs.writeFileSync(path.join(snapRepo, 'sprite.png'), pngV2);
      const snapPng2 = (await captureRepoState(snapRepo, snapDataDir)).state;
      const binPatch = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        snapPng1,
        snapPng2,
        'sprite.png',
      );
      assert.equal(binPatch.isBinary, true);
      assert.ok(binPatch.patch.includes('Binary files a/sprite.png and b/sprite.png differ'));

      // (g) Oversized & expired blob / pruned headSha
      const oversizedState = {
        headSha: initialHead,
        overlays: {
          'huge.bin': { kind: 'oversized', size: MAX_TURN_BLOB_BYTES + 100, isBinary: true },
        },
      };
      const oversizedRes = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        cleanSnap,
        oversizedState,
        'huge.bin',
      );
      assert.deepEqual(oversizedRes, {
        path: 'huge.bin',
        patch: '',
        isBinary: false,
        truncated: true,
        notice: 'oversized',
      });

      const missingBlobState = {
        headSha: initialHead,
        overlays: {
          'gone.txt': {
            kind: 'blob',
            sha256: 'a'.repeat(64),
            gitBlobSha: 'b'.repeat(40),
            size: 10,
            mode: '100644',
            isBinary: false,
          },
        },
      };
      const expiredBlobRes = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        cleanSnap,
        missingBlobState,
        'gone.txt',
      );
      assert.deepEqual(expiredBlobRes, {
        path: 'gone.txt',
        patch: '',
        isBinary: false,
        truncated: true,
        notice: 'expired',
      });

      const prunedHead = 'f'.repeat(40);
      const expiredHeadRes = await getSnapshotFilePatch(
        snapRepo,
        snapDataDir,
        { headSha: prunedHead, overlays: {} },
        cleanSnap,
        'clean.txt',
      );
      assert.deepEqual(expiredHeadRes, {
        path: 'clean.txt',
        patch: '',
        isBinary: false,
        truncated: true,
        notice: 'expired',
      });

      // Batch helper
      const batch = await getSnapshotFilePatchesBatch(snapRepo, snapDataDir, snap1, snap2, [
        { key: 'k-code', filePath: 'code.txt' },
        { key: 'k-clean', filePath: 'clean.txt' },
      ]);
      assert.ok(batch['k-code'].patch.includes('+beta-v2'));
      assert.equal(batch['k-clean'].patch, '');

      // Verify zero temp dir leftovers and zero .git/ writes
      assert.deepEqual(listSnapTmpDirs(), tmpBefore);
      assert.deepEqual(listGitFiles(snapRepo), gitBefore);

      // Restore working tree for subsequent tests
      gitSync(snapRepo, ['checkout', '--', '.']);
      for (const rel of ['added-new.txt', 'sprite.png']) {
        fs.rmSync(path.join(snapRepo, rel), { force: true });
      }
    });

    it('getSnapshotDiffSummary returns accurate numstats and per-file hasUncommitted', async () => {
      const gitBefore = listGitFiles(snapRepo);
      const cleanSnap = { headSha: initialHead, overlays: {} };

      fs.writeFileSync(path.join(snapRepo, 'code.txt'), 'alpha\nbeta-mod\ngamma\nextra\n');
      fs.writeFileSync(path.join(snapRepo, 'added.txt'), 'one\ntwo\nthree\n');
      const afterSnap = (await captureRepoState(snapRepo, snapDataDir)).state;

      // Historical "This turn": hasUncommitted must be false
      const histSummary = await getSnapshotDiffSummary(snapRepo, snapDataDir, cleanSnap, afterSnap);
      assert.equal(histSummary.expiredHead, false);
      const codeHist = histSummary.files.find((f) => f.path === 'code.txt');
      const addedHist = histSummary.files.find((f) => f.path === 'added.txt');
      assert.ok(codeHist);
      assert.equal(codeHist.additions, 2);
      assert.equal(codeHist.deletions, 1);
      assert.equal(codeHist.hasUncommitted, false);
      assert.ok(addedHist);
      assert.equal(addedHist.additions, 3);
      assert.equal(addedHist.deletions, 0);
      assert.equal(addedHist.hasUncommitted, false);
      assert.equal(histSummary.totalAdditions, 5);
      assert.equal(histSummary.totalDeletions, 1);

      // Live "Since Turn N -> now": hasUncommitted reflects live overlays
      const liveSummary = await getSnapshotDiffSummary(snapRepo, snapDataDir, cleanSnap, null);
      const codeLive = liveSummary.files.find((f) => f.path === 'code.txt');
      assert.ok(codeLive);
      assert.equal(codeLive.hasUncommitted, true);
      assert.equal(codeLive.additions, 2);
      assert.equal(codeLive.deletions, 1);

      assert.deepEqual(listGitFiles(snapRepo), gitBefore);

      // Restore working tree
      gitSync(snapRepo, ['checkout', '--', '.']);
      fs.rmSync(path.join(snapRepo, 'added.txt'), { force: true });
    });

    it('readSnapshotFileBlob serves overlay blob, overlay live, state:null, too_large, deleted, pruned blob, and pruned headSha', async () => {
      fs.writeFileSync(path.join(snapRepo, 'icon.png'), pngV1);
      const snap1 = (await captureRepoState(snapRepo, snapDataDir)).state;

      fs.writeFileSync(path.join(snapRepo, 'icon.png'), pngV2);
      const snap2 = (await captureRepoState(snapRepo, snapDataDir)).state;
      const liveSnap = (await captureRepoState(snapRepo, null, { writeBlobs: false })).state;

      // v1 from overlay 'blob'
      const v1Res = await readSnapshotFileBlob(snapRepo, snapDataDir, snap1, 'icon.png');
      assert.equal(v1Res.status, 'ok');
      assert.ok(v1Res.buffer.equals(pngV1));

      // v2 from overlay 'blob'
      const v2BlobRes = await readSnapshotFileBlob(snapRepo, snapDataDir, snap2, 'icon.png');
      assert.equal(v2BlobRes.status, 'ok');
      assert.ok(v2BlobRes.buffer.equals(pngV2));

      // v2 from overlay 'live'
      assert.equal(liveSnap.overlays['icon.png'].kind, 'live');
      const v2LiveOverlayRes = await readSnapshotFileBlob(
        snapRepo,
        snapDataDir,
        liveSnap,
        'icon.png',
      );
      assert.equal(v2LiveOverlayRes.status, 'ok');
      assert.ok(v2LiveOverlayRes.buffer.equals(pngV2));

      // v2 from state: null
      const nullStateRes = await readSnapshotFileBlob(snapRepo, snapDataDir, null, 'icon.png');
      assert.equal(nullStateRes.status, 'ok');
      assert.ok(nullStateRes.buffer.equals(pngV2));

      // too_large for { kind: 'oversized' }
      const bigState = {
        headSha: initialHead,
        overlays: {
          'big.png': { kind: 'oversized', size: MAX_TURN_BLOB_BYTES + 1, isBinary: true },
        },
      };
      const bigRes = await readSnapshotFileBlob(snapRepo, snapDataDir, bigState, 'big.png');
      assert.equal(bigRes.status, 'too_large');

      // missing for { kind: 'deleted' }
      const delState = {
        headSha: initialHead,
        overlays: { 'del.txt': { kind: 'deleted' } },
      };
      const delRes = await readSnapshotFileBlob(snapRepo, snapDataDir, delState, 'del.txt');
      assert.deepEqual(delRes, { status: 'missing' });

      // expired for pruned blob
      const prunedBlobState = {
        headSha: initialHead,
        overlays: {
          'icon.png': {
            kind: 'blob',
            sha256: 'c'.repeat(64),
            gitBlobSha: 'd'.repeat(40),
            size: 12,
            mode: '100644',
            isBinary: true,
          },
        },
      };
      const prunedBlobRes = await readSnapshotFileBlob(
        snapRepo,
        snapDataDir,
        prunedBlobState,
        'icon.png',
      );
      assert.deepEqual(prunedBlobRes, { status: 'expired' });

      // expired for pruned headSha
      const prunedHeadState = { headSha: 'e'.repeat(40), overlays: {} };
      const prunedHeadRes = await readSnapshotFileBlob(
        snapRepo,
        snapDataDir,
        prunedHeadState,
        'code.txt',
      );
      assert.deepEqual(prunedHeadRes, { status: 'expired' });

      // Clean up untracked icon.png
      fs.rmSync(path.join(snapRepo, 'icon.png'), { force: true });
      assert.ok(snapStore);
    });

    it('aborted getSnapshotDiffSummary rejects with AbortError and does not poison numstat cache', async () => {
      fs.writeFileSync(path.join(snapRepo, 'abort-test.txt'), 'line1\nline2\n', 'utf8');
      gitSync(snapRepo, ['add', 'abort-test.txt']);
      gitSync(snapRepo, ['commit', '-m', 'add abort-test.txt']);
      const beforeCap = await captureRepoState(snapRepo, snapDataDir);

      fs.writeFileSync(path.join(snapRepo, 'abort-test.txt'), 'line1\nline2-mod\nline3\n', 'utf8');
      gitSync(snapRepo, ['add', 'abort-test.txt']);
      gitSync(snapRepo, ['commit', '-m', 'modify abort-test.txt']);
      const afterCap = await captureRepoState(snapRepo, snapDataDir);

      const abortedCtrl = new AbortController();
      abortedCtrl.abort();
      await assert.rejects(
        () =>
          getSnapshotDiffSummary(snapRepo, snapDataDir, beforeCap.state, afterCap.state, {
            signal: abortedCtrl.signal,
          }),
        (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
      );

      const freshSummary = await getSnapshotDiffSummary(
        snapRepo,
        snapDataDir,
        beforeCap.state,
        afterCap.state,
      );
      const entry = freshSummary.files.find((f) => f.path === 'abort-test.txt');
      assert.ok(entry);
      assert.equal(entry.additions, 2);
      assert.equal(entry.deletions, 1);
    });

    it('getSnapshotDiffSummary in since mode bypasses numstat cache on live working-tree edits', async () => {
      const target = path.join(snapRepo, 'live-stat.txt');
      fs.writeFileSync(target, 'a\nb\n', 'utf8');
      gitSync(snapRepo, ['add', 'live-stat.txt']);
      gitSync(snapRepo, ['commit', '-m', 'add live-stat.txt']);
      const beforeCap = await captureRepoState(snapRepo, snapDataDir);

      // Edit once and compute live numstat
      fs.writeFileSync(target, 'a\nb\nc\n', 'utf8');
      const first = await getSnapshotDiffSummary(snapRepo, snapDataDir, beforeCap.state, null);
      const firstEntry = first.files.find((f) => f.path === 'live-stat.txt');
      assert.ok(firstEntry);
      assert.equal(firstEntry.additions, 1);
      assert.equal(firstEntry.deletions, 0);

      // Edit again in place (same git state if only cache were checked with LIVE key)
      fs.writeFileSync(target, 'a\nb\nc\nd\ne\n', 'utf8');
      const second = await getSnapshotDiffSummary(snapRepo, snapDataDir, beforeCap.state, null);
      const secondEntry = second.files.find((f) => f.path === 'live-stat.txt');
      assert.ok(secondEntry);
      assert.equal(secondEntry.additions, 3);
      assert.equal(secondEntry.deletions, 0);

      fs.rmSync(target, { force: true });
      gitSync(snapRepo, ['checkout', '--', 'live-stat.txt']);
    });

    it('deleted committed .svg in working tree reports isBinary: false, isImage: true, and nonzero deletions', async () => {
      const svgPath = path.join(snapRepo, 'deleted-icon.svg');
      fs.writeFileSync(
        svgPath,
        '<svg xmlns="http://www.w3.org/2000/svg">\n  <circle cx="5" cy="5" r="4"/>\n</svg>\n',
        'utf8',
      );
      gitSync(snapRepo, ['add', 'deleted-icon.svg']);
      gitSync(snapRepo, ['commit', '-m', 'add deleted-icon.svg']);
      const beforeCap = await captureRepoState(snapRepo, snapDataDir);

      fs.rmSync(svgPath);
      const afterCap = await captureRepoState(snapRepo, snapDataDir);
      const summary = await getSnapshotDiffSummary(
        snapRepo,
        snapDataDir,
        beforeCap.state,
        afterCap.state,
      );
      const entry = summary.files.find((f) => f.path === 'deleted-icon.svg');
      assert.ok(entry);
      assert.equal(entry.status, 'D');
      assert.equal(entry.isBinary, false);
      assert.equal(entry.isImage, true);
      assert.equal(entry.deletions, 3);
    });

    it('batches 30-file commit, overlay, and live snapshot diffs in O(1) git spawns with live cache reuse and invalidation', async () => {
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-spawn-wrap-'));
      const countFile = path.join(binDir, 'spawns.log');
      const benchTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-spawn-repo-'));
      try {
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const wrapperPath = path.join(binDir, 'git');
        fs.writeFileSync(
          wrapperPath,
          `#!/bin/sh\necho "$*" >> "${countFile}"\nexec "${realGit}" "$@"\n`,
          { mode: 0o755 },
        );

        const gitLibUrl = new URL('../sidecars/review/lib/git.mjs', import.meta.url).href;
        const turnsLibUrl = new URL('../sidecars/review/lib/turns.mjs', import.meta.url).href;

        const script = `
          import assert from 'node:assert/strict';
          import { execFileSync } from 'node:child_process';
          import fs from 'node:fs';
          import path from 'node:path';
          import { getSnapshotDiffSummary, getSnapshotFilePatch, getSnapshotFilePatchesBatch } from ${JSON.stringify(gitLibUrl)};
          import { captureRepoState } from ${JSON.stringify(turnsLibUrl)};

          const realGit = ${JSON.stringify(realGit)};
          const countFile = ${JSON.stringify(countFile)};
          const root = ${JSON.stringify(benchTmp)};
          const repo = path.join(root, 'repo');
          const dataDir = path.join(root, 'data');
          fs.mkdirSync(repo, { recursive: true });
          const git = (args) => execFileSync(realGit, args, { cwd: repo, encoding: 'utf8' });
          const resetCount = () => fs.writeFileSync(countFile, '', 'utf8');
          const countSpawns = () => {
            const raw = fs.readFileSync(countFile, 'utf8').trim();
            return raw ? raw.split('\\n').length : 0;
          };

          git(['init', '-b', 'main']);
          git(['config', 'user.name', 'Test']);
          git(['config', 'user.email', 'test@example.invalid']);

          const N = 30;
          for (let i = 0; i < N; i += 1) {
            fs.writeFileSync(path.join(repo, 'f-' + i + '.txt'), 'line1\\nline2\\n');
          }
          git(['add', '.']);
          git(['commit', '-m', 'base']);
          const baseSnap = (await captureRepoState(repo, dataDir)).state;

          for (let i = 0; i < N; i += 1) {
            fs.writeFileSync(path.join(repo, 'f-' + i + '.txt'), 'line1\\nline2-c\\nline3\\n');
          }
          git(['add', '.']);
          git(['commit', '-m', 'commit-30']);
          const commitSnap = (await captureRepoState(repo, dataDir)).state;

          const items = Array.from({ length: N }, (_, i) => ({
            key: 'f-' + i + '.txt',
            filePath: 'f-' + i + '.txt',
          }));

          // 1. Commit-to-commit summary <= 4 spawns
          resetCount();
          const cSum = await getSnapshotDiffSummary(repo, dataDir, baseSnap, commitSnap);
          const cSumSpawns = countSpawns();
          assert.equal(cSum.files.length, N);
          assert.equal(cSum.totalAdditions, N * 2);
          assert.equal(cSum.totalDeletions, N);
          assert.ok(cSumSpawns <= 4, 'expected <= 4 spawns for commit summary, got ' + cSumSpawns);

          // 2. Commit-to-commit batch patches <= 4 spawns
          resetCount();
          const cPatches = await getSnapshotFilePatchesBatch(repo, dataDir, baseSnap, commitSnap, items);
          const cPatchSpawns = countSpawns();
          assert.equal(Object.keys(cPatches).length, N);
          assert.ok(cPatches['f-0.txt'].patch.includes('+line2-c'));
          assert.ok(cPatchSpawns <= 4, 'expected <= 4 spawns for commit batch patches, got ' + cPatchSpawns);

          // 3. Overlay summary & batch patches <= 6 spawns each
          for (let i = 0; i < N; i += 1) {
            fs.writeFileSync(path.join(repo, 'f-' + i + '.txt'), 'line1\\nline2-c\\nline3\\noverlay\\n');
          }
          const overlaySnap = (await captureRepoState(repo, dataDir)).state;

          resetCount();
          const oSum = await getSnapshotDiffSummary(repo, dataDir, commitSnap, overlaySnap);
          const oSumSpawns = countSpawns();
          assert.equal(oSum.files.length, N);
          assert.equal(oSum.totalAdditions, N);
          assert.ok(oSumSpawns <= 6, 'expected <= 6 spawns for overlay summary, got ' + oSumSpawns);

          resetCount();
          const oPatches = await getSnapshotFilePatchesBatch(repo, dataDir, commitSnap, overlaySnap, items);
          const oPatchSpawns = countSpawns();
          assert.equal(Object.keys(oPatches).length, N);
          assert.ok(oPatches['f-0.txt'].patch.startsWith('diff --git a/f-0.txt b/f-0.txt'));
          assert.ok(oPatches['f-0.txt'].patch.includes('+overlay'));
          assert.ok(oPatchSpawns <= 6, 'expected <= 6 spawns for overlay batch patches, got ' + oPatchSpawns);

          // 4. Live since-mode summary cold (<= 6 spawns) & repeat (hits cache, <= 3 spawns)
          for (let i = 0; i < N; i += 1) {
            fs.writeFileSync(path.join(repo, 'f-' + i + '.txt'), 'line1\\nline2-c\\nline3\\nlive1\\n');
          }
          resetCount();
          const lSumCold = await getSnapshotDiffSummary(repo, dataDir, commitSnap, null);
          const lSumColdSpawns = countSpawns();
          assert.equal(lSumCold.files.length, N);
          assert.equal(lSumCold.totalAdditions, N);
          assert.ok(lSumColdSpawns <= 6, 'expected <= 6 spawns for live summary cold, got ' + lSumColdSpawns);

          resetCount();
          const lSumRepeat = await getSnapshotDiffSummary(repo, dataDir, commitSnap, null);
          const lSumRepeatSpawns = countSpawns();
          assert.equal(lSumRepeat.totalAdditions, N);
          assert.ok(lSumRepeatSpawns <= 3, 'expected <= 3 spawns on cached live summary repeat, got ' + lSumRepeatSpawns);

          // 5. Live since-mode batch patches cold (<= 6 spawns) & repeat (all cached, <= 1 spawn)
          resetCount();
          const lPatchCold = await getSnapshotFilePatchesBatch(repo, dataDir, commitSnap, null, items);
          const lPatchColdSpawns = countSpawns();
          assert.ok(lPatchCold['f-0.txt'].patch.includes('+live1'));
          assert.ok(lPatchColdSpawns <= 6, 'expected <= 6 spawns for live batch patches cold, got ' + lPatchColdSpawns);

          resetCount();
          const lPatchRepeat = await getSnapshotFilePatchesBatch(repo, dataDir, commitSnap, null, items);
          const lPatchRepeatSpawns = countSpawns();
          assert.ok(lPatchRepeat['f-0.txt'].patch.includes('+live1'));
          assert.ok(lPatchRepeatSpawns <= 1, 'expected <= 1 spawn on cached live batch patches repeat, got ' + lPatchRepeatSpawns);

          // 6. In-place live edit invalidates cache for edited file immediately
          fs.writeFileSync(path.join(repo, 'f-0.txt'), 'line1\\nline2-c\\nline3\\nlive1\\nlive2\\nlive3\\n');
          const lSumEdited = await getSnapshotDiffSummary(repo, dataDir, commitSnap, null);
          assert.equal(lSumEdited.files.find((f) => f.path === 'f-0.txt').additions, 3);
          assert.equal(lSumEdited.totalAdditions, N + 2);

          const lPatchEdited = await getSnapshotFilePatchesBatch(repo, dataDir, commitSnap, null, items);
          assert.ok(lPatchEdited['f-0.txt'].patch.includes('+live3'));

          const lSingleEdited = await getSnapshotFilePatch(repo, dataDir, commitSnap, null, 'f-0.txt');
          assert.ok(lSingleEdited.patch.includes('+live3'));
        `;

        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
          encoding: 'utf8',
        });
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
        fs.rmSync(benchTmp, { recursive: true, force: true });
      }
    });

    it('getSnapshotFilePatchesBatch handles mixed commit, overlay, added, deleted, binary, and aborted batches cleanly', async () => {
      const tmpBefore = listSnapTmpDirs();
      const gitBefore = listGitFiles(snapRepo);

      fs.writeFileSync(path.join(snapRepo, 'mix-commit.txt'), 'c1\n', 'utf8');
      fs.writeFileSync(path.join(snapRepo, 'mix-del.txt'), 'd1\nd2\n', 'utf8');
      gitSync(snapRepo, ['add', 'mix-commit.txt', 'mix-del.txt']);
      gitSync(snapRepo, ['commit', '-m', 'mix base']);
      const mixBefore = (await captureRepoState(snapRepo, snapDataDir)).state;

      fs.writeFileSync(path.join(snapRepo, 'mix-commit.txt'), 'c1\nc2\n', 'utf8');
      gitSync(snapRepo, ['add', 'mix-commit.txt']);
      gitSync(snapRepo, ['commit', '-m', 'mix commit edit']);

      fs.rmSync(path.join(snapRepo, 'mix-del.txt'));
      fs.writeFileSync(path.join(snapRepo, 'mix-add.txt'), 'added-line\n', 'utf8');
      fs.writeFileSync(path.join(snapRepo, 'mix-bin.png'), pngV1);
      const mixAfter = (await captureRepoState(snapRepo, snapDataDir)).state;

      const abortedCtrl = new AbortController();
      abortedCtrl.abort();
      await assert.rejects(
        () =>
          getSnapshotFilePatchesBatch(
            snapRepo,
            snapDataDir,
            mixBefore,
            mixAfter,
            [{ key: 'c', filePath: 'mix-commit.txt' }],
            { signal: abortedCtrl.signal },
          ),
        (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
      );

      const batch = await getSnapshotFilePatchesBatch(snapRepo, snapDataDir, mixBefore, mixAfter, [
        { key: 'commit', filePath: 'mix-commit.txt' },
        { key: 'del', filePath: 'mix-del.txt' },
        { key: 'add', filePath: 'mix-add.txt' },
        { key: 'bin', filePath: 'mix-bin.png' },
      ]);

      assert.ok(batch.commit.patch.includes('+c2'));
      assert.ok(batch.del.patch.includes('-d1'));
      assert.ok(batch.del.patch.includes('+++ /dev/null'));
      assert.ok(batch.add.patch.includes('+added-line'));
      assert.ok(batch.add.patch.includes('--- /dev/null'));
      assert.equal(batch.bin.isBinary, true);
      assert.equal(batch.add.patch.includes(os.tmpdir()), false);
      assert.deepEqual(listSnapTmpDirs(), tmpBefore);

      // Clean up working tree
      gitSync(snapRepo, ['checkout', '--', 'mix-del.txt']);
      fs.rmSync(path.join(snapRepo, 'mix-add.txt'), { force: true });
      fs.rmSync(path.join(snapRepo, 'mix-bin.png'), { force: true });
      assert.ok(gitBefore.length > 0);
    });

    it('getSnapshotDiffSummary and getSnapshotFilePatchesBatch preserve output and temp cleanup on abort', async () => {
      const tmpBefore = listSnapTmpDirs();

      fs.writeFileSync(path.join(snapRepo, 'stage-mod.txt'), 'a\nb\n', 'utf8');
      fs.writeFileSync(path.join(snapRepo, 'stage-del.txt'), 'gone1\ngone2\n', 'utf8');
      gitSync(snapRepo, ['add', 'stage-mod.txt', 'stage-del.txt']);
      gitSync(snapRepo, ['commit', '-m', 'stage helper base']);
      const beforeState = (await captureRepoState(snapRepo, snapDataDir)).state;

      fs.writeFileSync(path.join(snapRepo, 'stage-mod.txt'), 'a\nb-edited\nc\n', 'utf8');
      fs.rmSync(path.join(snapRepo, 'stage-del.txt'));
      fs.writeFileSync(path.join(snapRepo, 'stage-add.txt'), 'new1\nnew2\n', 'utf8');
      const afterState = (await captureRepoState(snapRepo, snapDataDir)).state;

      try {
        const abortedCtrl = new AbortController();
        abortedCtrl.abort();

        await assert.rejects(
          () =>
            getSnapshotDiffSummary(snapRepo, snapDataDir, beforeState, afterState, {
              signal: abortedCtrl.signal,
            }),
          (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
        );
        assert.deepEqual(listSnapTmpDirs(), tmpBefore);

        await assert.rejects(
          () =>
            getSnapshotFilePatchesBatch(
              snapRepo,
              snapDataDir,
              beforeState,
              afterState,
              [
                { key: 'mod', filePath: 'stage-mod.txt' },
                { key: 'del', filePath: 'stage-del.txt' },
                { key: 'add', filePath: 'stage-add.txt' },
              ],
              { signal: abortedCtrl.signal },
            ),
          (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
        );
        assert.deepEqual(listSnapTmpDirs(), tmpBefore);

        const summary = await getSnapshotDiffSummary(
          snapRepo,
          snapDataDir,
          beforeState,
          afterState,
        );
        const modEntry = summary.files.find((f) => f.path === 'stage-mod.txt');
        const delEntry = summary.files.find((f) => f.path === 'stage-del.txt');
        const addEntry = summary.files.find((f) => f.path === 'stage-add.txt');
        assert.deepEqual(
          { additions: modEntry?.additions, deletions: modEntry?.deletions },
          { additions: 2, deletions: 1 },
        );
        assert.deepEqual(
          { additions: delEntry?.additions, deletions: delEntry?.deletions },
          { additions: 0, deletions: 2 },
        );
        assert.deepEqual(
          { additions: addEntry?.additions, deletions: addEntry?.deletions },
          { additions: 2, deletions: 0 },
        );
        assert.deepEqual(listSnapTmpDirs(), tmpBefore);

        const patches = await getSnapshotFilePatchesBatch(
          snapRepo,
          snapDataDir,
          beforeState,
          afterState,
          [
            { key: 'mod', filePath: 'stage-mod.txt' },
            { key: 'del', filePath: 'stage-del.txt' },
            { key: 'add', filePath: 'stage-add.txt' },
          ],
        );
        assert.ok(patches.mod.patch.includes('+b-edited'));
        assert.ok(patches.del.patch.includes('+++ /dev/null'));
        assert.ok(patches.del.patch.includes('-gone1'));
        assert.ok(patches.add.patch.includes('--- /dev/null'));
        assert.ok(patches.add.patch.includes('+new1'));
        assert.deepEqual(listSnapTmpDirs(), tmpBefore);
      } finally {
        gitSync(snapRepo, ['checkout', '--', 'stage-mod.txt', 'stage-del.txt']);
        fs.rmSync(path.join(snapRepo, 'stage-add.txt'), { force: true });
      }
    });
  });

  describe('color.ui / color.diff suppression', () => {
    it('strips ANSI color escapes when color.ui=always and color.diff=always', async () => {
      const colorRepo = path.join(tmpRoot, 'color-always-repo');
      const colorDataDir = path.join(tmpRoot, 'color-always-data');
      initRepo(colorRepo, 'main');
      gitSync(colorRepo, ['config', 'color.ui', 'always']);
      gitSync(colorRepo, ['config', 'color.diff', 'always']);

      const baseSha = commitFile(colorRepo, 'tracked.txt', 'line1\nline2\n', 'base');
      const beforeCap = await captureRepoState(colorRepo, colorDataDir);

      // Modify tracked.txt (committed)
      fs.writeFileSync(path.join(colorRepo, 'tracked.txt'), 'line1\nline2-committed\n', 'utf8');
      gitSync(colorRepo, ['add', 'tracked.txt']);
      execFileSync('git', ['commit', '-m', 'modify tracked'], { cwd: colorRepo, encoding: 'utf8' });

      // Modify tracked.txt (uncommitted) and add untracked.txt
      fs.writeFileSync(path.join(colorRepo, 'tracked.txt'), 'line1\nline2-uncommitted\n', 'utf8');
      fs.writeFileSync(path.join(colorRepo, 'untracked.txt'), 'hello untracked\n', 'utf8');
      const afterCap = await captureRepoState(colorRepo, colorDataDir);

      const ansiRe = new RegExp(`${String.fromCharCode(0x1b)}\\[`);

      // 1. getFilePatch with includeUncommitted: true
      const single = await getFilePatch(colorRepo, baseSha, 'HEAD', 'tracked.txt', {
        includeUncommitted: true,
      });
      assert.equal(
        ansiRe.test(single.patch),
        false,
        `expected no ANSI escapes in:\n${single.patch}`,
      );
      assert.ok(
        single.patch.startsWith('diff --git a/tracked.txt b/tracked.txt'),
        `unexpected header in:\n${single.patch}`,
      );

      // 2. getFilePatchesBatch with diff.noprefix=true (proves runGitDiffBatch matched directly)
      gitSync(colorRepo, ['config', 'diff.noprefix', 'true']);
      try {
        const batch = await getFilePatchesBatch(
          colorRepo,
          baseSha,
          'HEAD',
          [{ key: 'tracked.txt', filePath: 'tracked.txt', status: 'M' }],
          { includeUncommitted: true },
        );
        assert.equal(
          ansiRe.test(batch['tracked.txt'].patch),
          false,
          `expected no ANSI escapes in batch patch:\n${batch['tracked.txt'].patch}`,
        );
        assert.ok(
          batch['tracked.txt'].patch.startsWith('diff --git a/tracked.txt b/tracked.txt'),
          `unexpected header in batch patch:\n${batch['tracked.txt'].patch}`,
        );
      } finally {
        gitSync(colorRepo, ['config', '--unset', 'diff.noprefix']);
      }

      // 3. getSnapshotFilePatch on untracked.txt
      const snapPatch = await getSnapshotFilePatch(
        colorRepo,
        colorDataDir,
        beforeCap.state,
        afterCap.state,
        'untracked.txt',
      );
      assert.equal(
        ansiRe.test(snapPatch.patch),
        false,
        `expected no ANSI escapes in snapshot patch:\n${snapPatch.patch}`,
      );
      assert.ok(
        snapPatch.patch.startsWith('diff --git a/untracked.txt b/untracked.txt'),
        `unexpected snapshot header in:\n${snapPatch.patch}`,
      );
      assert.ok(
        snapPatch.patch.includes('\n--- /dev/null\n'),
        `missing --- /dev/null in:\n${snapPatch.patch}`,
      );
      assert.ok(
        snapPatch.patch.includes('\n+++ b/untracked.txt\n'),
        `missing +++ b/untracked.txt in:\n${snapPatch.patch}`,
      );
      assert.equal(
        snapPatch.patch.includes('/tmp/'),
        false,
        `leaked /tmp/ in:\n${snapPatch.patch}`,
      );
      assert.equal(
        snapPatch.patch.includes(os.tmpdir()),
        false,
        `leaked os.tmpdir() in:\n${snapPatch.patch}`,
      );
    });
  });

  describe('spawnGitProcess & snapshot patch finalization', () => {
    it('runGitBuffer enforces ETIMEDOUT, AbortSignal SIGKILL cleanup, BLOB_TOO_LARGE, and 64 KiB stderr cap', async () => {
      // 1. ETIMEDOUT
      await assert.rejects(
        () =>
          runGitBuffer(
            mainRepo,
            ['-c', 'alias.hang=!node -e "setTimeout(() => {}, 1500)"', 'hang'],
            { timeoutMs: 80 },
          ),
        (err) =>
          err?.code === 'ETIMEDOUT' &&
          Array.isArray(err.args) &&
          err.message.includes('timed out after 80ms'),
      );

      // 2. AbortSignal SIGKILL cleanup mid-flight
      const ac = new AbortController();
      const started = Date.now();
      const abortPromise = runGitBuffer(
        mainRepo,
        ['-c', 'alias.hang=!node -e "setTimeout(() => {}, 1500)"', 'hang'],
        { timeoutMs: 5_000, signal: ac.signal },
      );
      setTimeout(() => ac.abort(), 50);
      await assert.rejects(
        () => abortPromise,
        (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
      );
      assert.ok(Date.now() - started < 3000, 'aborted git subprocess should terminate promptly');

      // 3. BLOB_TOO_LARGE
      await assert.rejects(
        () =>
          runGitBuffer(
            mainRepo,
            ['-c', 'alias.big=!node -e "process.stdout.write(\'a\'.repeat(1024))"', 'big'],
            { maxBytes: 128 },
          ),
        (err) => err?.code === 'BLOB_TOO_LARGE' && Array.isArray(err.args),
      );

      // 4. Stderr truncation at 64 KiB
      await assert.rejects(
        () =>
          runGitBuffer(
            mainRepo,
            [
              '-c',
              'alias.noisy=!node -e "process.stderr.write(\'e\'.repeat(80000)); process.exit(2)"',
              'noisy',
            ],
            { timeoutMs: 5000 },
          ),
        (err) =>
          err?.code === 2 &&
          err?.signal === null &&
          typeof err?.stderr === 'string' &&
          Buffer.byteLength(err.stderr, 'utf8') === 64 * 1024 &&
          Array.isArray(err.args),
      );
    });

    it('getSnapshotFilePatch caches finalized patches across both commit and overlay branches', async () => {
      const cacheRepo = path.join(tmpRoot, 'snap-cache-repo');
      const cacheDataDir = path.join(tmpRoot, 'snap-cache-data');
      initRepo(cacheRepo, 'main');
      commitFile(cacheRepo, 'alpha.txt', 'v1\n', 'c1');
      const beforeCap = await captureRepoState(cacheRepo, cacheDataDir);

      // Commit branch (tree-diff fast path)
      commitFile(cacheRepo, 'alpha.txt', 'v2-committed\n', 'c2');
      const commitCap = await captureRepoState(cacheRepo, cacheDataDir);

      const firstCommitPatch = await getSnapshotFilePatch(
        cacheRepo,
        cacheDataDir,
        beforeCap.state,
        commitCap.state,
        'alpha.txt',
      );
      assert.ok(firstCommitPatch.patch.includes('+v2-committed'));
      // Mutate returned object to verify cache stores a copy and serves cached hit
      firstCommitPatch.patch = 'mutated';
      const secondCommitPatch = await getSnapshotFilePatch(
        cacheRepo,
        cacheDataDir,
        beforeCap.state,
        commitCap.state,
        'alpha.txt',
      );
      assert.ok(secondCommitPatch.patch.includes('+v2-committed'));

      // Overlay branch (--no-index path)
      fs.writeFileSync(path.join(cacheRepo, 'alpha.txt'), 'v3-overlay\n', 'utf8');
      const overlayCap = await captureRepoState(cacheRepo, cacheDataDir);
      const firstOverlayPatch = await getSnapshotFilePatch(
        cacheRepo,
        cacheDataDir,
        commitCap.state,
        overlayCap.state,
        'alpha.txt',
      );
      assert.ok(firstOverlayPatch.patch.includes('+v3-overlay'));
      firstOverlayPatch.patch = 'mutated';
      const secondOverlayPatch = await getSnapshotFilePatch(
        cacheRepo,
        cacheDataDir,
        commitCap.state,
        overlayCap.state,
        'alpha.txt',
      );
      assert.ok(secondOverlayPatch.patch.includes('+v3-overlay'));
    });
  });
});
