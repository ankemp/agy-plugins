import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { createTestSandbox, createGitRepoWithWorktree } from './helpers.mjs';
import {
  PROTECTED_BRANCHES,
  buildStatus,
  createRepoPathIndex,
  isRepoPathIndex,
  resolveParentRepo,
  inspectWorktree,
  removeWorktree,
  pruneRepoWorktrees,
  deleteLocalBranch,
} from '../src/core/git-worktree.mjs';

const execFile = promisify(execFileCb);

test('inspectWorktree detects clean, dirty, unpushed, missing, and non-git states', async () => {
  const sb = await createTestSandbox();
  try {
    const { repoPath, worktreePath, branch } = await createGitRepoWithWorktree(
      sb,
      'pulse',
      'env_clean',
      { withRemote: true },
    );
    const clean = await inspectWorktree(worktreePath, {
      worktreesDir: sb.worktreesDir,
      projectRepos: [{ fsPath: repoPath, defaultBranch: 'main' }],
    });
    assert.equal(clean.state, 'clean');
    assert.equal(clean.branch, branch);
    assert.equal(clean.isProtectedBranch, false);
    assert.equal(clean.isDetached, false);
    assert.equal(clean.hasUpstream, true);
    assert.equal(clean.inContainment, true);
    assert.equal(clean.defaultBranch, 'main');
    assert.equal(clean.parentRepoPath, await fs.realpath(repoPath));

    // Add untracked file -> dirty
    await fs.writeFile(path.join(worktreePath, 'untracked.txt'), 'hello');
    const dirty = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(dirty.state, 'dirty');
    assert.equal(dirty.untrackedCount, 1);

    // Commit it without pushing -> unpushed
    await execFile('git', ['-C', worktreePath, 'add', 'untracked.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'local commit']);
    const unpushed = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(unpushed.state, 'unpushed');
    assert.equal(unpushed.aheadCount, 1);

    // Local-only branch without upstream -> still detects unpushed commits via rev-list
    const { repoPath: noRemoteRepo, worktreePath: noRemoteWt } = await createGitRepoWithWorktree(
      sb,
      'localonly',
      'env_local',
      { withRemote: false },
    );
    await fs.writeFile(path.join(noRemoteWt, 'local.txt'), 'data');
    await execFile('git', ['-C', noRemoteWt, 'add', 'local.txt']);
    await execFile('git', ['-C', noRemoteWt, 'commit', '-m', 'unpushed local']);
    const noUpstream = await inspectWorktree(noRemoteWt, {
      worktreesDir: sb.worktreesDir,
      projectRepos: [{ fsPath: noRemoteRepo, defaultBranch: 'main' }],
    });
    assert.equal(noUpstream.hasUpstream, false);
    assert.equal(noUpstream.state, 'unpushed');
    assert.ok(noUpstream.aheadCount >= 1);

    // Detached HEAD -> isDetached: true, branch: null, isProtectedBranch: false
    await execFile('git', ['-C', worktreePath, 'checkout', '--detach', 'HEAD']);
    const detached = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(detached.isDetached, true);
    assert.equal(detached.branch, null);
    assert.equal(detached.isProtectedBranch, false);

    // Missing path -> missing (with parentRepo fallback from projectRepos)
    const missing = await inspectWorktree(path.join(sb.worktreesDir, 'pulse', 'gone'), {
      worktreesDir: sb.worktreesDir,
      projectRepos: [{ fsPath: repoPath, defaultBranch: 'main' }],
    });
    assert.equal(missing.state, 'missing');
    assert.equal(missing.exists, false);
    assert.equal(missing.parentRepoPath, await fs.realpath(repoPath));
    assert.equal(missing.defaultBranch, 'main');

    // Non-git dir -> non-git
    const nonGitDir = path.join(sb.worktreesDir, 'plain', 'env_nogit');
    await fs.mkdir(nonGitDir, { recursive: true });
    const nonGit = await inspectWorktree(nonGitDir, { worktreesDir: sb.worktreesDir });
    assert.equal(nonGit.state, 'non-git');
    assert.equal(nonGit.exists, true);

    // Relative gitdir in .git file still resolves parentRepoPath
    const relWt = path.join(sb.worktreesDir, 'pulse', 'env_rel');
    await fs.mkdir(relWt, { recursive: true });
    const relGitDir = path.relative(relWt, path.join(repoPath, '.git', 'worktrees', 'env_clean'));
    await fs.writeFile(path.join(relWt, '.git'), `gitdir: ${relGitDir}\n`, 'utf8');
    const resolvedRel = await resolveParentRepo(relWt, [
      { fsPath: repoPath, defaultBranch: 'main' },
    ]);
    assert.equal(resolvedRel.parentRepoPath, await fs.realpath(repoPath));
    assert.equal(resolvedRel.defaultBranch, 'main');
  } finally {
    await sb.cleanup();
  }
});

test('deleteLocalBranch protects main/master/defaultBranch and distinguishes -d UNMERGED_BRANCH vs -D', async () => {
  const sb = await createTestSandbox();
  try {
    assert.equal(PROTECTED_BRANCHES.has('main'), true);
    assert.equal(PROTECTED_BRANCHES.has('master'), true);

    const { repoPath, worktreePath, branch } = await createGitRepoWithWorktree(
      sb,
      'pulse',
      'env_unmerged',
      { withRemote: true },
    );
    await fs.writeFile(path.join(worktreePath, 'f.txt'), 'work');
    await execFile('git', ['-C', worktreePath, 'add', 'f.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'unmerged']);

    const rem = await removeWorktree(worktreePath, { parentRepoPath: repoPath, force: true });
    assert.equal(rem.removed, true);

    const prot = await deleteLocalBranch(repoPath, 'main', { force: true, defaultBranch: 'main' });
    assert.equal(prot.deleted, false);
    assert.equal(prot.errorCode, 'PROTECTED_BRANCH');

    const protMaster = await deleteLocalBranch(repoPath, 'master', {
      force: true,
      defaultBranch: 'main',
    });
    assert.equal(protMaster.deleted, false);
    assert.equal(protMaster.errorCode, 'PROTECTED_BRANCH');

    const protCustomDefault = await deleteLocalBranch(repoPath, 'develop', {
      force: true,
      defaultBranch: 'develop',
    });
    assert.equal(protCustomDefault.deleted, false);
    assert.equal(protCustomDefault.errorCode, 'PROTECTED_BRANCH');

    const safeDel = await deleteLocalBranch(repoPath, branch, {
      force: false,
      defaultBranch: 'main',
    });
    assert.equal(safeDel.deleted, false);
    assert.equal(safeDel.errorCode, 'UNMERGED_BRANCH');

    const forceDel = await deleteLocalBranch(repoPath, branch, {
      force: true,
      defaultBranch: 'main',
    });
    assert.equal(forceDel.deleted, true);

    const pruned = await pruneRepoWorktrees(repoPath);
    assert.equal(pruned.pruned, true);
  } finally {
    await sb.cleanup();
  }
});

test('resolveParentRepo handles bare parent repo and rejects non-worktree gitdir; detached HEAD with local commit is unpushed', async () => {
  const sb = await createTestSandbox();
  try {
    // Bare repo + linked worktree
    const bareRepo = path.join(sb.reposDir, 'bare-app.git');
    await fs.mkdir(bareRepo, { recursive: true });
    await execFile('git', ['init', '--bare', bareRepo]);
    const seed = path.join(sb.reposDir, 'seed');
    await fs.mkdir(seed, { recursive: true });
    await execFile('git', ['init', '-b', 'main', seed]);
    await execFile('git', ['-C', seed, 'config', 'user.email', 't@t.dev']);
    await execFile('git', ['-C', seed, 'config', 'user.name', 'Test']);
    await fs.writeFile(path.join(seed, 'a.txt'), 'a');
    await execFile('git', ['-C', seed, 'add', '.']);
    await execFile('git', ['-C', seed, 'commit', '-m', 'init']);
    await execFile('git', ['-C', seed, 'remote', 'add', 'origin', bareRepo]);
    await execFile('git', ['-C', seed, 'push', '-u', 'origin', 'main']);

    const bareWt = path.join(sb.worktreesDir, 'bare-app', 'wt1');
    await fs.mkdir(path.dirname(bareWt), { recursive: true });
    await execFile('git', ['-C', bareRepo, 'worktree', 'add', '-b', 'wt1', bareWt, 'main']);
    const bareRes = await resolveParentRepo(bareWt);
    assert.equal(bareRes.parentRepoPath, await fs.realpath(bareRepo));

    // Submodule-style non-worktree .git pointer must NOT resolve to parent
    const fakeSub = path.join(sb.worktreesDir, 'sub', 'mod1');
    const fakeModules = path.join(sb.reposDir, 'host', '.git', 'modules', 'mod1');
    await fs.mkdir(fakeSub, { recursive: true });
    await fs.mkdir(fakeModules, { recursive: true });
    await fs.writeFile(path.join(fakeSub, '.git'), `gitdir: ${fakeModules}\n`);
    const subRes = await resolveParentRepo(fakeSub);
    assert.equal(subRes.parentRepoPath, null);

    // Detached HEAD with local commit -> unpushed
    const { worktreePath } = await createGitRepoWithWorktree(sb, 'pulse', 'det_wt', {
      withRemote: true,
    });
    await execFile('git', ['-C', worktreePath, 'checkout', '--detach']);
    await fs.writeFile(path.join(worktreePath, 'd.txt'), 'detached commit');
    await execFile('git', ['-C', worktreePath, 'add', 'd.txt']);
    await execFile('git', ['-C', worktreePath, 'commit', '-m', 'detached local']);
    const detStatus = await inspectWorktree(worktreePath, { worktreesDir: sb.worktreesDir });
    assert.equal(detStatus.isDetached, true);
    assert.equal(detStatus.state, 'unpushed');
    assert.equal(detStatus.aheadCount, 1);
  } finally {
    await sb.cleanup();
  }
});

test('createRepoPathIndex preserves exact parity with raw projectRepos across symlinks, duplicates, unregistered, and missing worktrees', async () => {
  const sb = await createTestSandbox();
  try {
    const repoMain = await createGitRepoWithWorktree(sb, 'alpha', 'wt_alpha', {
      withRemote: true,
    });
    const repoNullFirst = await createGitRepoWithWorktree(sb, 'beta', 'wt_beta', {
      withRemote: true,
    });
    const repoUnreg = await createGitRepoWithWorktree(sb, 'unreg', 'wt_unreg', {
      withRemote: true,
    });

    // Symlink alias pointing to repoMain
    const repoMainLink = path.join(sb.reposDir, 'alpha-link');
    await fs.symlink(repoMain.repoPath, repoMainLink);

    // Second directory with the same basename ('alpha') in a different parent to test first-match basename precedence
    const altParentDir = path.join(sb.reposDir, 'alt');
    const altAlphaRepo = path.join(altParentDir, 'alpha');
    await fs.mkdir(altAlphaRepo, { recursive: true });

    // Nonexistent repo path to test missing-worktree basename match when repo is gone on disk
    const goneRepoPath = path.join(sb.reposDir, 'gone-repo');

    const rawProjectRepos = [
      // First entry is symlink with custom defaultBranch; second is realpath with different branch
      { fsPath: repoMainLink, defaultBranch: 'develop' },
      { fsPath: repoMain.repoPath, defaultBranch: 'main' },
      // First entry has explicit null defaultBranch; second has 'main' -> first-match null must win
      { fsPath: repoNullFirst.repoPath, defaultBranch: null },
      { fsPath: repoNullFirst.repoPath, defaultBranch: 'main' },
      // Duplicate basename 'alpha' (after repoMain.repoPath) -> repoMain.repoPath must win
      { fsPath: altAlphaRepo, defaultBranch: 'release' },
      // Nonexistent repo path -> realpath is null, defaultBranch still preserved on basename match
      { fsPath: goneRepoPath, defaultBranch: 'trunk' },
      // Null/invalid entries should be safely ignored
      { fsPath: null, defaultBranch: 'ignored' },
    ];

    const index = await createRepoPathIndex(rawProjectRepos);
    assert.equal(isRepoPathIndex(index), true);
    assert.equal(isRepoPathIndex(rawProjectRepos), false);
    assert.equal(Object.isFrozen(index), true);
    // Idempotent when passed an existing index
    assert.equal(await createRepoPathIndex(index), index);

    const testWorktreePaths = [
      repoMain.worktreePath,
      repoNullFirst.worktreePath,
      repoUnreg.worktreePath,
      path.join(sb.worktreesDir, 'alpha', 'missing_wt'),
      path.join(sb.worktreesDir, 'gone-repo', 'missing_gone'),
      path.join(sb.worktreesDir, 'unknown-repo', 'missing_unknown'),
    ];

    for (const wtPath of testWorktreePaths) {
      const rawResolved = await resolveParentRepo(wtPath, rawProjectRepos);
      const indexedResolved = await resolveParentRepo(wtPath, index);
      assert.deepEqual(indexedResolved, rawResolved, `resolveParentRepo mismatch for ${wtPath}`);

      const rawInspected = await inspectWorktree(wtPath, {
        worktreesDir: sb.worktreesDir,
        projectRepos: rawProjectRepos,
      });
      const indexedInspected = await inspectWorktree(wtPath, {
        worktreesDir: sb.worktreesDir,
        projectRepos: rawProjectRepos,
        repoPathIndex: index,
      });
      const directIndexInspected = await inspectWorktree(wtPath, {
        worktreesDir: sb.worktreesDir,
        projectRepos: index,
      });
      assert.deepEqual(indexedInspected, rawInspected, `inspectWorktree mismatch for ${wtPath}`);
      assert.deepEqual(
        directIndexInspected,
        rawInspected,
        `inspectWorktree direct index mismatch for ${wtPath}`,
      );
    }

    // Verify specific expected semantics
    assert.equal((await resolveParentRepo(repoMain.worktreePath, index)).defaultBranch, 'develop');
    assert.equal((await resolveParentRepo(repoNullFirst.worktreePath, index)).defaultBranch, null);
    assert.equal((await resolveParentRepo(repoUnreg.worktreePath, index)).defaultBranch, null);
    assert.deepEqual(
      await resolveParentRepo(path.join(sb.worktreesDir, 'alpha', 'missing_wt'), index),
      {
        parentRepoPath: await fs.realpath(repoMain.repoPath),
        defaultBranch: 'main',
      },
    );
    assert.deepEqual(
      await resolveParentRepo(path.join(sb.worktreesDir, 'gone-repo', 'missing_gone'), index),
      {
        parentRepoPath: null,
        defaultBranch: 'trunk',
      },
    );

    // Verify missing-worktree lookup with prebuilt index performs zero fs.realpath calls
    let realpathCalls = 0;
    const origRealpath = fs.realpath;
    fs.realpath = async function patchedRealpath(...args) {
      realpathCalls += 1;
      return origRealpath.apply(this, args);
    };
    try {
      await resolveParentRepo(path.join(sb.worktreesDir, 'alpha', 'missing_wt'), index);
      assert.equal(realpathCalls, 0);

      // Existing worktree lookup calls fs.realpath only once (for parentCandidate), not R times
      await resolveParentRepo(repoUnreg.worktreePath, index);
      assert.equal(realpathCalls, 1);
    } finally {
      fs.realpath = origRealpath;
    }
  } finally {
    await sb.cleanup();
  }
});

test('buildStatus constructs default WorktreeStatus shape and applies overrides', () => {
  assert.deepEqual(buildStatus('/tmp/wt', true, 'clean'), {
    path: '/tmp/wt',
    exists: true,
    inContainment: true,
    state: 'clean',
    branch: null,
    isDetached: false,
    isProtectedBranch: false,
    modifiedCount: 0,
    untrackedCount: 0,
    aheadCount: 0,
    behindCount: 0,
    hasUpstream: false,
    parentRepoPath: null,
    defaultBranch: null,
  });

  assert.deepEqual(
    buildStatus('https://example.invalid/repo', false, 'error', {
      exists: false,
      error: 'Invalid or non-file folderUri: https://example.invalid/repo',
      folderUri: 'https://example.invalid/repo',
    }),
    {
      path: 'https://example.invalid/repo',
      exists: false,
      inContainment: false,
      state: 'error',
      branch: null,
      isDetached: false,
      isProtectedBranch: false,
      modifiedCount: 0,
      untrackedCount: 0,
      aheadCount: 0,
      behindCount: 0,
      hasUpstream: false,
      parentRepoPath: null,
      defaultBranch: null,
      error: 'Invalid or non-file folderUri: https://example.invalid/repo',
      folderUri: 'https://example.invalid/repo',
    },
  );
});
