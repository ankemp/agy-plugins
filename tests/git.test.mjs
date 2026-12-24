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
  readFileBlob,
  assertSafeRef,
  runGit,
  runGitBuffer,
  isUnbornHead,
  detectGitRoots,
  resolveBaseRef,
  listCommits,
  resolveCommitShas,
  getBranchDiffSummary,
  getFilePatch,
  getFilePatchesBatch,
  listVerifiedWorktrees,
  getWorktreeChanges,
} from '../sidecars/review/lib/git.mjs';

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
    it('enforces strict priority: overrideBaseRef > recordedBaseSha > merge-base > empty-tree', async () => {
      // 1. override wins over recorded and merge-base
      const byOverride = await resolveBaseRef(mainRepo, {
        overrideBaseRef: featCommit1,
        recordedBaseSha: featCommit2,
      });
      assert.equal(byOverride.source, 'override');
      assert.equal(byOverride.baseRef, featCommit1);
      assert.equal(byOverride.baseSha, featCommit1);
      assert.ok(Array.isArray(byOverride.availableRefs));
      assert.ok(byOverride.availableRefs.includes('main'));

      // 2. recorded wins over merge-base
      const byRecorded = await resolveBaseRef(mainRepo, {
        recordedBaseSha: featCommit1,
      });
      assert.equal(byRecorded.source, 'recorded');
      assert.equal(byRecorded.baseRef, featCommit1);
      assert.equal(byRecorded.baseSha, featCommit1);

      // 3. merge-base with main when neither override nor recorded is provided
      const byMergeBase = await resolveBaseRef(mainRepo, {});
      assert.equal(byMergeBase.source, 'merge-base');
      assert.equal(byMergeBase.baseRef, 'main');
      assert.equal(byMergeBase.baseSha, mainBaseSha);

      // 4. empty-tree fallback on single-branch repo (only main, no remote)
      const bySingle = await resolveBaseRef(singleBranchRepo, {});
      assert.equal(bySingle.source, 'empty-tree');
      assert.equal(bySingle.baseSha, EMPTY_TREE_SHA);

      // 5. empty-tree fallback on unborn repo
      const byUnborn = await resolveBaseRef(unbornRepo, {});
      assert.equal(byUnborn.source, 'empty-tree');
      assert.equal(byUnborn.baseSha, EMPTY_TREE_SHA);
    });

    it('rejects refs starting with -', async () => {
      await assert.rejects(() =>
        resolveBaseRef(mainRepo, { overrideBaseRef: '--exec=whoami' }),
      );
      await assert.rejects(() =>
        resolveBaseRef(mainRepo, { recordedBaseSha: '-n' }),
      );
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
        const plusHeaderCount = res.patch
          .split('\n')
          .filter((l) => l === `+++ b/${rel}`).length;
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
      const diffHeaders = idPatch.patch
        .split('\n')
        .filter((l) => l.startsWith('diff --git '));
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
        assert.notEqual(leanByPath1.get('keep.txt').contentHash, leanByPath2.get('keep.txt').contentHash);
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
      commitFile(batchRepo, 'old-name.txt', 'rename line 1\nrename line 2\nrename line 3\n', 'base rename');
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
    const wtPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x03, 0xfb, 0xfa, 0x00, 0x40, 0x50, 0x60]);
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
      gitSync(blobRepo, ['add', '--', 'pic.png', 'del.png', 'old-pic.png', '-icon test.png', 'link.png']);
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
        await readFileBlob(blobRepo, EMPTY_TREE_SHA, 'HEAD', 'pic.png', { side: 'old', status: 'M' }),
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
      const base = commitFile(dirRepo, 'assets/dir.png/child.txt', 'child content\n', 'add dir child');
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
});
