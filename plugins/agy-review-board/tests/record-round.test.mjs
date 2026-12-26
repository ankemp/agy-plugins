import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(__dirname, '..', 'hooks', 'record-round.mjs');
const PLUGIN_DIR_NAME = path.basename(path.resolve(__dirname, '..'));

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initRepo(dir, { initialCommit = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.com');
  if (!initialCommit) {
    return null;
  }
  fs.writeFileSync(path.join(dir, 'a.txt'), 'v1\n', 'utf8');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-m', 'initial commit');
  return git(dir, 'rev-parse', 'HEAD');
}

function makeCommit(dir, fileName, content, message) {
  fs.writeFileSync(path.join(dir, fileName), content, 'utf8');
  git(dir, 'add', fileName);
  git(dir, 'commit', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function runHook(stdinText, envOverrides = {}) {
  return spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: stdinText,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...envOverrides,
    },
    timeout: 10_000,
  });
}

describe('hooks/record-round.mjs', () => {
  let tmpRoot;
  let appDataDir;
  let brainConvDir;
  let dataDir;
  let openRoundsPath;
  let resultPath;
  let repoDir;
  const convId = '11111111-2222-3333-4444-555555555555';

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-record-round-test-'));
    appDataDir = path.join(tmpRoot, 'appData');
    brainConvDir = path.join(appDataDir, 'brain', convId);
    dataDir = path.join(appDataDir, 'sidecar_data', PLUGIN_DIR_NAME, 'review', 'data');
    openRoundsPath = path.join(dataDir, 'open-rounds.json');
    resultPath = path.join(
      dataDir,
      'reviews',
      'deadbeef1234',
      'main-000000',
      'round-1-result.json',
    );
    repoDir = path.join(tmpRoot, 'repo');

    fs.mkdirSync(brainConvDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writeOpenRounds(obj) {
    const content = JSON.stringify(obj, null, 2);
    fs.writeFileSync(openRoundsPath, content, 'utf8');
    return content;
  }

  it('is a fast no-op on fullyIdle:false, USER_CANCELED, error, and non-matching conversationId', () => {
    const preSha = initRepo(repoDir);
    makeCommit(repoDir, 'a.txt', 'v2\n', 'fix 1');

    const rawOpenRounds = writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const cases = [
      {
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: false,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      },
      {
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'USER_CANCELED',
        error: '',
      },
      {
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: 'something failed',
      },
      {
        conversationId: 'other-subagent-conv-id',
        artifactDirectoryPath: path.join(appDataDir, 'brain', 'other-subagent-conv-id'),
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      },
    ];

    for (const payload of cases) {
      const proc = runHook(JSON.stringify(payload));
      assert.equal(proc.status, 0);
      assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
      assert.equal(fs.existsSync(resultPath), false);
    }

    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), rawOpenRounds);
  });

  it('writes awaiting_reply with empty reportedShas when preReviewSha equals HEAD', () => {
    const preSha = initRepo(repoDir);
    const rawOpenRounds = writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), true);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.deepEqual(result.reportedShas, []);
    assert.equal(result.postReviewSha, preSha);
    assert.equal(result.outcome, 'awaiting_reply');
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), rawOpenRounds);
  });

  it('atomically writes round-1-result.json with chronological SHAs while leaving open-rounds.json untouched', () => {
    const preSha = initRepo(repoDir);
    const sha1 = makeCommit(repoDir, 'a.txt', 'v2\n', 'fix one');
    const sha2 = makeCommit(repoDir, 'b.txt', 'new\n', 'fix two');

    const rawOpenRounds = writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });

    assert.equal(fs.existsSync(resultPath), true);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(result.roundId, 'round-1');
    assert.equal(result.conversationId, convId);
    assert.equal(result.repoRoot, repoDir);
    assert.equal(result.branch, 'main');
    assert.equal(result.preReviewSha, preSha);
    assert.equal(result.postReviewSha, sha2);
    assert.deepEqual(result.reportedShas, [sha1, sha2]);
    assert.equal(typeof result.recordedAt, 'string');
    assert.equal(Number.isNaN(Date.parse(result.recordedAt)), false);

    // No stray .tmp files left behind.
    const siblings = fs.readdirSync(path.dirname(resultPath));
    assert.deepEqual(siblings, ['round-1-result.json']);

    // Single-writer guarantee: open-rounds.json is untouched.
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), rawOpenRounds);
  });

  it('handles unborn-HEAD preReviewSha: null using rev-list --reverse HEAD', () => {
    initRepo(repoDir, { initialCommit: false });
    const firstSha = makeCommit(repoDir, 'first.txt', 'hello\n', 'first commit');
    const secondSha = makeCommit(repoDir, 'second.txt', 'world\n', 'second commit');

    const rawOpenRounds = writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: null,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), true);

    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(result.preReviewSha, null);
    assert.equal(result.postReviewSha, secondSha);
    assert.deepEqual(result.reportedShas, [firstSha, secondSha]);
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), rawOpenRounds);
  });

  it('derives plugin dir from PLUGIN_ROOT when provided and resolves appDataDir via sidecar_data fallback', () => {
    const customPluginName = 'custom-plugin-alias';
    const customDataDir = path.join(appDataDir, 'sidecar_data', customPluginName, 'review', 'data');
    const customOpenRounds = path.join(customDataDir, 'open-rounds.json');
    const customResultPath = path.join(customDataDir, 'reviews', 'h', 'b', 'round-1-result.json');
    fs.mkdirSync(customDataDir, { recursive: true });

    const preSha = initRepo(repoDir);
    const fixSha = makeCommit(repoDir, 'a.txt', 'v2\n', 'fix via custom plugin root');

    fs.writeFileSync(
      customOpenRounds,
      JSON.stringify({
        [convId]: {
          roundId: 'round-1',
          index: 1,
          repoRoot: repoDir,
          branch: 'main',
          repoHash: 'h',
          branchSlug: 'b',
          preReviewSha: preSha,
          resultPath: customResultPath,
          createdAt: '2026-12-23T00:00:00.000Z',
        },
      }),
      'utf8',
    );

    const altArtifactDir = path.join(appDataDir, 'custom-artifacts', convId);
    fs.mkdirSync(altArtifactDir, { recursive: true });

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: altArtifactDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
      { PLUGIN_ROOT: `/opt/plugins/${customPluginName}` },
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    const result = JSON.parse(fs.readFileSync(customResultPath, 'utf8'));
    assert.deepEqual(result.reportedShas, [fixSha]);
  });

  it('fails open with allow on malformed stdin and invalid repoRoot', () => {
    const badJsonProc = runHook('{not valid json');
    assert.equal(badJsonProc.status, 0);
    assert.deepEqual(JSON.parse(badJsonProc.stdout), { decision: 'allow' });

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: path.join(tmpRoot, 'does-not-exist'),
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: 'abc1234',
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const badRepoProc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );
    assert.equal(badRepoProc.status, 0);
    assert.deepEqual(JSON.parse(badRepoProc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), false);
  });

  it('does not clobber an existing round-1-result.json with non-empty reportedShas', () => {
    const preSha = initRepo(repoDir);
    const fixSha = makeCommit(repoDir, 'a.txt', 'v2\n', 'fix one');
    makeCommit(repoDir, 'b.txt', 'later\n', 'unrelated later commit');

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    const existingPayload = JSON.stringify({
      roundId: 'round-1',
      conversationId: convId,
      repoRoot: repoDir,
      branch: 'main',
      preReviewSha: preSha,
      postReviewSha: fixSha,
      reportedShas: [fixSha],
      recordedAt: '2026-12-23T00:01:00.000Z',
    });
    fs.writeFileSync(resultPath, existingPayload, 'utf8');

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.equal(fs.readFileSync(resultPath, 'utf8'), existingPayload);
  });

  it('updates an existing awaiting_reply result file once new commits land', () => {
    const preSha = initRepo(repoDir);
    const fixSha = makeCommit(repoDir, 'a.txt', 'v2\n', 'fix after reply');

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(
      resultPath,
      JSON.stringify({
        roundId: 'round-1',
        conversationId: convId,
        repoRoot: repoDir,
        branch: 'main',
        preReviewSha: preSha,
        postReviewSha: preSha,
        reportedShas: [],
        outcome: 'awaiting_reply',
        recordedAt: '2026-12-23T00:01:00.000Z',
      }),
      'utf8',
    );

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.deepEqual(result.reportedShas, [fixSha]);
    assert.equal(result.postReviewSha, fixSha);
  });

  it('writes nothing when the repo switched to a different branch or detached HEAD', () => {
    const preSha = initRepo(repoDir);
    git(repoDir, 'checkout', '-b', 'other-branch');
    makeCommit(repoDir, 'a.txt', 'other\n', 'commit on other branch');

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    let proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );
    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), false);

    // Detached HEAD should also bail out when openRound.branch !== 'HEAD'.
    git(repoDir, 'checkout', '--detach', 'HEAD');
    proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );
    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), false);
  });

  it('exits promptly (~2s) emitting allow when stdin remains open without EOF', async () => {
    const start = Date.now();
    const { code, stdout } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [HOOK_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('Hook hung waiting for stdin EOF'));
      }, 5000);
      child.on('close', (exitCode) => {
        clearTimeout(killTimer);
        resolve({ code: exitCode, stdout: out });
      });
      child.on('error', (err) => {
        clearTimeout(killTimer);
        reject(err);
      });
      // Intentionally leave child.stdin open without calling end().
    });
    const elapsedMs = Date.now() - start;
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), { decision: 'allow' });
    assert.ok(elapsedMs < 4500, `Expected prompt exit <4500ms, got ${elapsedMs}ms`);
  });

  it('rejects oversized stdin (>256 KiB) promptly and fails open with allow', () => {
    const preSha = initRepo(repoDir);
    makeCommit(repoDir, 'a.txt', 'v2\n', 'fix after oversized payload');

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const oversizedPayload = JSON.stringify({
      conversationId: convId,
      artifactDirectoryPath: brainConvDir,
      fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL',
      error: '',
      padding: 'x'.repeat(300 * 1024),
    });

    const start = Date.now();
    const proc = runHook(oversizedPayload);
    const elapsedMs = Date.now() - start;

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.ok(elapsedMs < 4500, `Expected prompt exit <4500ms, got ${elapsedMs}ms`);
    assert.equal(fs.existsSync(resultPath), false);
  });

  it('bails out without writing result when preReviewSha is null and unbornHead is false', () => {
    initRepo(repoDir);
    makeCommit(repoDir, 'a.txt', 'v2\n', 'commit on existing repo');

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: null,
        unbornHead: false,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), false);
  });

  it('exits cleanly without spawning git when openRound.repoRoot does not exist', () => {
    const fakeBinDir = path.join(tmpRoot, 'fake-bin');
    const markerPath = path.join(tmpRoot, 'git-spawned');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeGit = path.join(fakeBinDir, 'git');
    fs.writeFileSync(fakeGit, `#!/bin/sh\necho spawned > "${markerPath}"\nexit 1\n`, {
      mode: 0o755,
    });

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: path.join(tmpRoot, 'missing-repo'),
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: 'abc1234',
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const proc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
      { PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` },
    );

    assert.equal(proc.status, 0);
    assert.deepEqual(JSON.parse(proc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), false);
    assert.equal(fs.existsSync(markerPath), false);
  });

  it('skips rewriting awaiting_reply when status is awaiting_reply and 0 new commits exist, then records new commit', () => {
    const preSha = initRepo(repoDir);

    writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: repoDir,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: preSha,
        status: 'awaiting_reply',
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    const idleProc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(idleProc.status, 0);
    assert.deepEqual(JSON.parse(idleProc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), false);

    const fixSha = makeCommit(repoDir, 'a.txt', 'v2\n', 'follow-up fix');
    const commitProc = runHook(
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(commitProc.status, 0);
    assert.deepEqual(JSON.parse(commitProc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(resultPath), true);
    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.deepEqual(result.reportedShas, [fixSha]);
    assert.equal(result.postReviewSha, fixSha);
  });
});
