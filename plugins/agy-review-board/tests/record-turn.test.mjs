import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { sha256Prefix, tryRealpath } from '@agy/plugin-utils';
import { getBranchStateDir } from '../sidecars/review/lib/turns.mjs';

const __dirname = import.meta.dirname;
const PRE_HOOK_SCRIPT = path.resolve(__dirname, '..', 'hooks', 'record-turn-start.mjs');
const STOP_HOOK_SCRIPT = path.resolve(__dirname, '..', 'hooks', 'record-round.mjs');
const PLUGIN_DIR_NAME = path.basename(path.resolve(__dirname, '..'));

// Minimal valid 1x1 PNG buffers with distinct pixel/metadata bytes.
const PNG_V1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082',
  'hex',
);
const PNG_V2 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc00000040001fe2e96f13a0000000049454e44ae426082',
  'hex',
);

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

function listGitObjectFiles(repoDir) {
  const objectsDir = path.join(repoDir, '.git', 'objects');
  if (!fs.existsSync(objectsDir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(objectsDir, { withFileTypes: true })) {
    const full = path.join(objectsDir, entry.name);
    if (entry.isDirectory()) {
      for (const child of fs.readdirSync(full)) {
        files.push(`${entry.name}/${child}`);
      }
    } else {
      files.push(entry.name);
    }
  }
  return files.sort();
}

function runScript(scriptPath, stdinText, envOverrides = {}) {
  return spawnSync(process.execPath, [scriptPath], {
    input: stdinText,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...envOverrides,
    },
    timeout: 10_000,
  });
}

function loadTurnsJson(dataDir, repoRoot, branch) {
  const turnsPath = path.join(getBranchStateDir(dataDir, repoRoot, branch), 'turns.json');
  if (!fs.existsSync(turnsPath)) return null;
  return JSON.parse(fs.readFileSync(turnsPath, 'utf8'));
}

describe('hooks/record-turn-start.mjs & hooks/record-round.mjs turn capture', () => {
  let tmpRoot;
  let appDataDir;
  let brainConvDir;
  let dataDir;
  let openRoundsPath;
  let resultPath;
  let repoDir;
  const convId = 'conv-turn-test-1234';

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-record-turn-test-'));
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

  function pendingFilePath(id = convId) {
    return path.join(dataDir, 'pending', `${sha256Prefix(id, 16)}.json`);
  }

  function writeOpenRounds(obj) {
    const content = JSON.stringify(obj, null, 2);
    fs.writeFileSync(openRoundsPath, content, 'utf8');
    return content;
  }

  it('1. PreInvocation with invocationNum: 1 outputs {} and spawns zero git calls', () => {
    initRepo(repoDir);
    const fakeBinDir = path.join(tmpRoot, 'fake-bin');
    const markerPath = path.join(tmpRoot, 'git-called');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBinDir, 'git'),
      `#!/bin/sh\necho called > "${markerPath}"\nexit 1\n`,
      { mode: 0o755 },
    );

    const proc = runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 1,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'follow up invocation',
      }),
      { PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` },
    );

    assert.equal(proc.status, 0);
    assert.equal(proc.stdout, '{}\n');
    assert.equal(fs.existsSync(markerPath), false);
    assert.equal(fs.existsSync(pendingFilePath()), false);
  });

  it('2. PreInvocation (invocationNum: 0) writes pending file ignoring PLUGIN_DATA decoy and outputs {}', () => {
    const headSha = initRepo(repoDir);
    const decoyPluginData = path.join(tmpRoot, 'decoy-plugin-data');
    fs.mkdirSync(decoyPluginData, { recursive: true });

    const proc = runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'Update hero sprite and a.txt',
      }),
      { PLUGIN_DATA: decoyPluginData },
    );

    assert.equal(proc.status, 0);
    assert.equal(proc.stdout, '{}\n');
    assert.deepEqual(fs.readdirSync(decoyPluginData), []);

    const pendingPath = pendingFilePath();
    assert.equal(fs.existsSync(pendingPath), true);
    const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
    assert.equal(pending.version, 1);
    assert.equal(pending.conversationId, convId);
    assert.equal(pending.prompt, 'Update hero sprite and a.txt');
    assert.equal(typeof pending.startedAt, 'string');
    assert.equal(pending.repos.length, 1);
    assert.equal(pending.repos[0].repoRoot, tryRealpath(repoDir) ?? path.resolve(repoDir));
    assert.equal(pending.repos[0].branch, 'main');
    assert.equal(pending.repos[0].beforeState.headSha, headSha);
  });

  it('3. Stop (fullyIdle: true, NO_TOOL_CALL) records uncommitted edits + regenerated PNG, removes pending, leaves .git untouched', () => {
    initRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'sprite.png'), PNG_V1);
    const objectsBefore = listGitObjectFiles(repoDir);

    const preProc = runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'Regenerate sprite and tweak a.txt',
      }),
    );
    assert.equal(preProc.status, 0);
    assert.equal(preProc.stdout, '{}\n');
    assert.equal(fs.existsSync(pendingFilePath()), true);

    // Simulate agent making uncommitted edit + overwriting untracked PNG.
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v2\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'sprite.png'), PNG_V2);

    const stopProc = runScript(
      STOP_HOOK_SCRIPT,
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(stopProc.status, 0);
    assert.deepEqual(JSON.parse(stopProc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(pendingFilePath()), false);

    const realRepo = tryRealpath(repoDir) ?? path.resolve(repoDir);
    const turnsFile = loadTurnsJson(dataDir, realRepo, 'main');
    assert.ok(turnsFile);
    assert.equal(turnsFile.turns.length, 1);

    const turn = turnsFile.turns[0];
    assert.equal(turn.turnId, 'turn-1');
    assert.equal(turn.prompt, 'Regenerate sprite and tweak a.txt');
    assert.equal(turn.changedFileCount, 2);
    assert.equal(turn.hasImages, true);
    assert.equal(turn.terminationReason, 'NO_TOOL_CALL');
    assert.equal(turn.roundId, null);

    const paths = turn.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ['a.txt', 'sprite.png']);
    const spriteFile = turn.files.find((f) => f.path === 'sprite.png');
    assert.equal(spriteFile.isBinary, true);
    assert.equal(spriteFile.isImage, true);
    assert.equal(spriteFile.status, 'M');

    assert.deepEqual(listGitObjectFiles(repoDir), objectsBefore);
  });

  it('4. Stop with USER_CANCELED and fullyIdle: true records turn while leaving open round untouched', () => {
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

    runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'Partial edit before cancel',
      }),
    );

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'partial\n', 'utf8');

    const stopProc = runScript(
      STOP_HOOK_SCRIPT,
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        fullyIdle: true,
        terminationReason: 'USER_CANCELED',
        error: '',
      }),
    );

    assert.equal(stopProc.status, 0);
    assert.deepEqual(JSON.parse(stopProc.stdout), { decision: 'allow' });
    assert.equal(fs.existsSync(pendingFilePath()), false);
    assert.equal(fs.existsSync(resultPath), false);
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), rawOpenRounds);

    const realRepo = tryRealpath(repoDir) ?? path.resolve(repoDir);
    const turnsFile = loadTurnsJson(dataDir, realRepo, 'main');
    assert.ok(turnsFile);
    assert.equal(turnsFile.turns.length, 1);
    assert.equal(turnsFile.turns[0].terminationReason, 'USER_CANCELED');
    assert.equal(turnsFile.turns[0].roundId, null);
    assert.equal(turnsFile.turns[0].changedFileCount, 1);
  });

  it('5. Mid-turn branch switch records the turn under the new afterBranch', () => {
    initRepo(repoDir);
    runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'Create feat/new and add feature.txt',
      }),
    );

    git(repoDir, 'checkout', '-b', 'feat/new');
    fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'hello\n', 'utf8');

    const stopProc = runScript(
      STOP_HOOK_SCRIPT,
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );
    assert.equal(stopProc.status, 0);
    assert.deepEqual(JSON.parse(stopProc.stdout), { decision: 'allow' });

    const realRepo = tryRealpath(repoDir) ?? path.resolve(repoDir);
    assert.equal(loadTurnsJson(dataDir, realRepo, 'main'), null);

    const featTurns = loadTurnsJson(dataDir, realRepo, 'feat/new');
    assert.ok(featTurns);
    assert.equal(featTurns.turns.length, 1);
    assert.equal(featTurns.turns[0].changedFileCount, 1);
    assert.equal(featTurns.turns[0].files[0].path, 'feature.txt');
  });

  it('6. Stale pending turn from a crashed prior turn is cleanly replaced by next PreInvocation', () => {
    initRepo(repoDir);
    const pendingPath = pendingFilePath();
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        version: 1,
        conversationId: convId,
        prompt: 'stale prompt from crashed turn',
        startedAt: '2026-01-01T00:00:00.000Z',
        repos: [],
      }),
      'utf8',
    );

    const proc = runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'fresh prompt',
      }),
    );

    assert.equal(proc.status, 0);
    assert.equal(proc.stdout, '{}\n');

    const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
    assert.equal(pending.prompt, 'fresh prompt');
    assert.equal(pending.repos.length, 1);
  });

  it('7a. Completes open round on uncommitted edit (normal repo), stamps turn-1, and guards second turn idempotency', () => {
    const preSha = initRepo(repoDir);
    // Intentionally pass un-canonicalized path in open-rounds.json (e.g., symlink on macOS).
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

    // Turn 1: uncommitted edit addressing review.
    runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'Fix review comment without committing',
      }),
    );
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'fixed-uncommitted\n', 'utf8');

    const stop1 = runScript(
      STOP_HOOK_SCRIPT,
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );
    assert.equal(stop1.status, 0);
    assert.deepEqual(JSON.parse(stop1.stdout), { decision: 'allow' });
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), rawOpenRounds);

    const result1 = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(result1.outcome, 'completed');
    assert.deepEqual(result1.reportedShas, []);
    assert.equal(result1.changedFileCount, 1);
    assert.equal(result1.turnId, 'turn-1');
    const result1Raw = fs.readFileSync(resultPath, 'utf8');

    const realRepo = tryRealpath(repoDir) ?? path.resolve(repoDir);
    let turnsFile = loadTurnsJson(dataDir, realRepo, 'main');
    assert.equal(turnsFile.turns.length, 1);
    assert.equal(turnsFile.turns[0].turnId, 'turn-1');
    assert.equal(turnsFile.turns[0].roundId, 'round-1');

    // Turn 2 finishes BEFORE sidecar ingests round-1-result.json.
    runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'Subsequent unrelated edit',
      }),
    );
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'unrelated\n', 'utf8');

    const stop2 = runScript(
      STOP_HOOK_SCRIPT,
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );
    assert.equal(stop2.status, 0);
    assert.deepEqual(JSON.parse(stop2.stdout), { decision: 'allow' });

    // round-1-result.json must NOT be overwritten, and turn-2 must NOT inherit round-1.
    assert.equal(fs.readFileSync(resultPath, 'utf8'), result1Raw);
    turnsFile = loadTurnsJson(dataDir, realRepo, 'main');
    assert.equal(turnsFile.turns.length, 2);
    assert.equal(turnsFile.turns[1].turnId, 'turn-2');
    assert.equal(turnsFile.turns[1].roundId, null);
  });

  it('7b. Completes open round on uncommitted edit for unborn-HEAD repo (preReviewSha: null, unbornHead: true)', () => {
    initRepo(repoDir, { initialCommit: false });
    const symlinkRepoPath = path.join(tmpRoot, 'repo-symlink');
    fs.symlinkSync(repoDir, symlinkRepoPath);

    const rawOpenRounds = writeOpenRounds({
      [convId]: {
        roundId: 'round-1',
        index: 1,
        repoRoot: symlinkRepoPath,
        branch: 'main',
        repoHash: 'deadbeef1234',
        branchSlug: 'main-000000',
        preReviewSha: null,
        unbornHead: true,
        resultPath,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    });

    runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        lastUserInput: 'Fix review comment on unborn repo',
      }),
    );
    fs.writeFileSync(path.join(repoDir, 'first.txt'), 'uncommitted\n', 'utf8');

    const stopProc = runScript(
      STOP_HOOK_SCRIPT,
      JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainConvDir,
        workspacePaths: [repoDir],
        cwd: repoDir,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }),
    );

    assert.equal(stopProc.status, 0);
    assert.deepEqual(JSON.parse(stopProc.stdout), { decision: 'allow' });
    assert.equal(fs.readFileSync(openRoundsPath, 'utf8'), rawOpenRounds);
    assert.equal(fs.existsSync(resultPath), true);

    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(result.reportedShas, []);
    assert.equal(result.changedFileCount, 1);
    assert.equal(result.turnId, 'turn-1');

    const realRepo = tryRealpath(repoDir) ?? path.resolve(repoDir);
    const turnsFile = loadTurnsJson(dataDir, realRepo, 'main');
    assert.ok(turnsFile);
    assert.equal(turnsFile.turns[0].roundId, 'round-1');
  });

  it('8. Malformed stdin and missing artifactDirectoryPath fail open cleanly', () => {
    const preBad = runScript(PRE_HOOK_SCRIPT, '{not json');
    assert.equal(preBad.status, 0);
    assert.equal(preBad.stdout, '{}\n');

    const preMissing = runScript(
      PRE_HOOK_SCRIPT,
      JSON.stringify({
        invocationNum: 0,
        conversationId: convId,
        workspacePaths: [repoDir],
      }),
    );
    assert.equal(preMissing.status, 0);
    assert.equal(preMissing.stdout, '{}\n');

    const stopBad = runScript(STOP_HOOK_SCRIPT, '{not json');
    assert.equal(stopBad.status, 0);
    assert.deepEqual(JSON.parse(stopBad.stdout), { decision: 'allow' });

    const stopMissing = runScript(
      STOP_HOOK_SCRIPT,
      JSON.stringify({
        conversationId: convId,
        fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL',
      }),
    );
    assert.equal(stopMissing.status, 0);
    assert.deepEqual(JSON.parse(stopMissing.stdout), { decision: 'allow' });
  });
});
