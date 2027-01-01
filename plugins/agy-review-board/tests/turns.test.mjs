import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import {
  BINARY_PROBE_BYTES,
  BLOB_GC_COOLDOWN_MS,
  BLOB_GC_GRACE_MS,
  captureRepoState,
  computeGitBlobSha,
  createTurnStore,
  discoverHookGitRoots,
  EMPTY_TREE_SHA,
  getBranchStateDir,
  isImageFilePath,
  MAX_PENDING_AGE_MS,
  MAX_TURN_AGE_MS,
  MAX_TURN_BLOB_BYTES,
  MAX_TURNS_CACHE,
  MAX_TURNS_PER_BRANCH,
  overlayIdentity,
  parseStatusPorcelainZ,
  readLatestUserInputStepKey,
  reconcileSnapshotDiff,
  shouldPreservePendingTurn,
} from '../sidecars/review/lib/turns.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'agy-turns-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_OPTIONAL_LOCKS: '0',
    },
  });
}

function initRepo({ unborn = false } = {}) {
  const repoDir = makeTempDir('agy-turns-repo-');
  git(repoDir, ['init', '-b', 'main']);
  if (!unborn) {
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'hello\n');
    fs.writeFileSync(path.join(repoDir, 'keep.txt'), 'unchanged\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial']);
  }
  return repoDir;
}

function listGitObjects(repoDir) {
  const objectsDir = path.join(repoDir, '.git', 'objects');
  const results = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        results.push(path.relative(objectsDir, full));
      }
    }
  }
  walk(objectsDir);
  return results.sort();
}

function makeFakePng(seed = 1) {
  // Minimal PNG signature + seed byte so binary detection sees NUL bytes
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    Buffer.from(`IHDR-v${seed}`),
  ]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('turns.mjs constants & pure helpers', () => {
  it('exports expected constants', () => {
    assert.equal(EMPTY_TREE_SHA, '4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    assert.equal(MAX_TURN_BLOB_BYTES, 10 * 1024 * 1024);
    assert.equal(MAX_TURNS_PER_BRANCH, 100);
    assert.equal(MAX_TURNS_CACHE, 64);
    assert.equal(MAX_TURN_AGE_MS, 30 * 24 * 60 * 60 * 1000);
    assert.equal(BLOB_GC_GRACE_MS, 10 * 60 * 1000);
    assert.equal(BLOB_GC_COOLDOWN_MS, BLOB_GC_GRACE_MS);
    assert.equal(BINARY_PROBE_BYTES, 8192);
  });

  it('computeGitBlobSha matches git hash-object on text and binary buffers', () => {
    const repoDir = initRepo();
    const cases = [Buffer.from('hello world\n', 'utf8'), Buffer.from('', 'utf8'), makeFakePng(42)];

    for (let i = 0; i < cases.length; i += 1) {
      const buf = cases[i];
      const filePath = path.join(repoDir, `sample-${i}.bin`);
      fs.writeFileSync(filePath, buf);
      const expected = git(repoDir, ['hash-object', filePath]).trim();
      assert.equal(computeGitBlobSha(buf), expected);
    }
  });

  it('isImageFilePath matches supported image extensions case-insensitively', () => {
    for (const p of [
      'a.png',
      'dir/b.JPG',
      'c.jpeg',
      'd.webp',
      'e.gif',
      'f.avif',
      'g.bmp',
      'h.ico',
      'i.SVG',
    ]) {
      assert.equal(isImageFilePath(p), true, `expected ${p} to be image`);
    }
    for (const p of ['a.ts', 'b.txt', 'c.png.bak', 'README.md']) {
      assert.equal(isImageFilePath(p), false, `expected ${p} not to be image`);
    }
  });

  it('parseStatusPorcelainZ handles untracked, modified, and 2-token R/C rename pairs', () => {
    const stdout = [
      '?? new-file.txt',
      ' M mod.txt',
      'R  renamed-new.txt',
      'renamed-old.txt',
      'C  copied-new.txt',
      'copied-old.txt',
      '',
    ].join('\0');
    const parsed = parseStatusPorcelainZ(stdout);
    assert.deepEqual(parsed.untrackedPaths, ['new-file.txt']);
    assert.deepEqual(
      [...parsed.dirtyPaths].sort(),
      ['copied-new.txt', 'copied-old.txt', 'mod.txt', 'renamed-new.txt', 'renamed-old.txt'].sort(),
    );
  });
});

describe('captureRepoState', () => {
  it('stores dirty/untracked files once, handles oversized/deleted/symlink, copies zero clean files, and keeps .git untouched', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');

    // Tracked edit
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'edited\n');
    // Untracked small file
    const untrackedContent = Buffer.from('untracked data\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), untrackedContent);
    // Deleted tracked file
    fs.unlinkSync(path.join(repoDir, 'keep.txt'));
    // Symlink
    fs.symlinkSync('tracked.txt', path.join(repoDir, 'link.txt'));
    // Oversized file (> 10 MiB)
    const oversizedSize = MAX_TURN_BLOB_BYTES + 1024;
    fs.writeFileSync(path.join(repoDir, 'huge.bin'), Buffer.alloc(oversizedSize, 0x41));

    const objectsBefore = listGitObjects(repoDir);
    const captured = await captureRepoState(repoDir, dataDir);
    const objectsAfter = listGitObjects(repoDir);

    assert.deepEqual(objectsAfter, objectsBefore, '.git/objects must remain untouched');
    assert.equal(captured.branch, 'main');
    assert.ok(captured.state.headSha);

    const { overlays } = captured.state;
    // tracked.txt is stored as blob
    assert.equal(overlays['tracked.txt'].kind, 'blob');
    assert.equal(overlays['tracked.txt'].isBinary, false);
    assert.equal(
      overlays['tracked.txt'].sha256,
      createHash('sha256').update('edited\n').digest('hex'),
    );
    assert.equal(
      overlays['tracked.txt'].gitBlobSha,
      computeGitBlobSha(Buffer.from('edited\n', 'utf8')),
    );

    // untracked.txt is stored as blob
    const untrackedSha = createHash('sha256').update(untrackedContent).digest('hex');
    assert.equal(overlays['untracked.txt'].kind, 'blob');
    assert.equal(
      fs.existsSync(path.join(dataDir, 'blobs', untrackedSha.slice(0, 2), untrackedSha)),
      true,
    );

    // deleted file
    assert.deepEqual(overlays['keep.txt'], { kind: 'deleted' });

    // symlink
    assert.deepEqual(overlays['link.txt'], {
      kind: 'symlink',
      target: 'tracked.txt',
      gitBlobSha: computeGitBlobSha(Buffer.from('tracked.txt', 'utf8')),
    });

    // oversized
    assert.equal(overlays['huge.bin'].kind, 'oversized');
    assert.equal(overlays['huge.bin'].size, oversizedSize);

    // writeBlobs: false emits kind: 'live' without writing new blobs
    const dataDir2 = makeTempDir('agy-turns-data-live-');
    const liveCaptured = await captureRepoState(repoDir, dataDir2, { writeBlobs: false });
    assert.equal(liveCaptured.state.overlays['tracked.txt'].kind, 'live');
    assert.equal(fs.existsSync(path.join(dataDir2, 'blobs')), false);
  });
});

describe('reconcileSnapshotDiff', () => {
  it('reconciles edits, staged renames, untracked PNG v1->v2, deletions, mid-turn commits, and reverts', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');

    // 1. Uncommitted edit + delete
    const s0 = await captureRepoState(repoDir, dataDir);
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n');
    const s1 = await captureRepoState(repoDir, dataDir);
    const diff1 = await reconcileSnapshotDiff(repoDir, s0.state, s1.state);
    assert.equal(diff1.expiredHead, false);
    assert.deepEqual(
      diff1.files.map((f) => ({ path: f.path, status: f.status, isBinary: f.isBinary })),
      [{ path: 'tracked.txt', status: 'M', isBinary: false }],
    );

    // 2. Untracked PNG added & overwritten v1 -> v2
    fs.writeFileSync(path.join(repoDir, 'sprite.png'), makeFakePng(1));
    const s2 = await captureRepoState(repoDir, dataDir);
    fs.writeFileSync(path.join(repoDir, 'sprite.png'), makeFakePng(2));
    const s3 = await captureRepoState(repoDir, dataDir);
    const diffPngAdd = await reconcileSnapshotDiff(repoDir, s1.state, s2.state);
    assert.equal(diffPngAdd.files.length, 1);
    assert.equal(diffPngAdd.files[0].path, 'sprite.png');
    assert.equal(diffPngAdd.files[0].status, 'A');
    assert.equal(diffPngAdd.files[0].isBinary, true);
    assert.equal(diffPngAdd.files[0].isImage, true);

    const diffPngOverwrite = await reconcileSnapshotDiff(repoDir, s2.state, s3.state);
    assert.equal(diffPngOverwrite.files.length, 1);
    assert.equal(diffPngOverwrite.files[0].path, 'sprite.png');
    assert.equal(diffPngOverwrite.files[0].status, 'M');
    assert.equal(diffPngOverwrite.files[0].isBinary, true);
    assert.equal(diffPngOverwrite.files[0].isImage, true);
    assert.notEqual(diffPngOverwrite.files[0].contentHash, diffPngAdd.files[0].contentHash);

    // 3. Mid-turn git commit of previously dirty file -> ZERO phantom diff!
    git(repoDir, ['add', 'tracked.txt']);
    git(repoDir, ['commit', '-m', 'commit tracked']);
    const s4 = await captureRepoState(repoDir, dataDir);
    const diffCommit = await reconcileSnapshotDiff(repoDir, s3.state, s4.state);
    assert.equal(diffCommit.expiredHead, false);
    assert.deepEqual(diffCommit.files, []);

    // 4. Staged rename (git mv)
    git(repoDir, ['mv', 'keep.txt', 'renamed.txt']);
    const s5 = await captureRepoState(repoDir, dataDir);
    const diffRename = await reconcileSnapshotDiff(repoDir, s4.state, s5.state);
    assert.equal(diffRename.expiredHead, false);
    assert.deepEqual(
      diffRename.files.map((f) => ({ path: f.path, status: f.status })),
      [
        { path: 'keep.txt', status: 'D' },
        { path: 'renamed.txt', status: 'A' },
      ],
    );

    // 5. Revert back to s4 -> 0 changes
    git(repoDir, ['reset', '--hard', s4.state.headSha]);
    const s6 = await captureRepoState(repoDir, dataDir);
    const diffRevert = await reconcileSnapshotDiff(repoDir, s4.state, s6.state);
    assert.deepEqual(diffRevert.files, []);
  });

  it('captures newly committed files on unborn HEAD -> initial commit via EMPTY_TREE_SHA', async () => {
    const repoDir = initRepo({ unborn: true });
    const dataDir = makeTempDir('agy-turns-data-');

    const before = await captureRepoState(repoDir, dataDir);
    assert.equal(before.state.headSha, null);

    fs.writeFileSync(path.join(repoDir, 'first.ts'), 'export const x = 1;\n');
    git(repoDir, ['add', 'first.ts']);
    git(repoDir, ['commit', '-m', 'initial commit']);

    const after = await captureRepoState(repoDir, dataDir);
    assert.ok(after.state.headSha);

    const diff = await reconcileSnapshotDiff(repoDir, before.state, after.state);
    assert.equal(diff.expiredHead, false);
    assert.deepEqual(
      diff.files.map((f) => ({ path: f.path, status: f.status })),
      [{ path: 'first.ts', status: 'A' }],
    );
  });

  it('returns expiredHead: true for a pruned non-null beforeState.headSha without exploding tracked files', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');

    const after = await captureRepoState(repoDir, dataDir);
    const expiredBefore = {
      headSha: '0'.repeat(40),
      overlays: {},
    };

    const diff = await reconcileSnapshotDiff(repoDir, expiredBefore, after.state);
    assert.equal(diff.expiredHead, true);
    assert.deepEqual(diff.files, []);
  });

  it('tracks symlink identity across mid-turn commits, target edits, and file-to-symlink swaps', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');

    // Commit initial symlink pointing to v1
    fs.symlinkSync('v1', path.join(repoDir, 'link.txt'));
    git(repoDir, ['add', 'link.txt']);
    git(repoDir, ['commit', '-m', 'add symlink']);

    const s0 = await captureRepoState(repoDir, dataDir);

    // Modify symlink target v1 -> v2
    fs.unlinkSync(path.join(repoDir, 'link.txt'));
    fs.symlinkSync('v2', path.join(repoDir, 'link.txt'));
    const s1 = await captureRepoState(repoDir, dataDir);

    const diffTargetChange = await reconcileSnapshotDiff(repoDir, s0.state, s1.state);
    assert.deepEqual(
      diffTargetChange.files.map((f) => ({ path: f.path, status: f.status })),
      [{ path: 'link.txt', status: 'M' }],
    );

    // Mid-turn commit of modified symlink -> ZERO phantom diff
    git(repoDir, ['add', 'link.txt']);
    git(repoDir, ['commit', '-m', 'update symlink to v2']);
    const s2 = await captureRepoState(repoDir, dataDir);
    const diffMidCommit = await reconcileSnapshotDiff(repoDir, s1.state, s2.state);
    assert.deepEqual(diffMidCommit.files, []);

    // Replacing a regular file containing "v2" with a symlink targeting "v2" -> 'M'
    fs.writeFileSync(path.join(repoDir, 'same-bytes.txt'), 'v2');
    git(repoDir, ['add', 'same-bytes.txt']);
    git(repoDir, ['commit', '-m', 'add regular file with v2']);
    const s3 = await captureRepoState(repoDir, dataDir);

    fs.unlinkSync(path.join(repoDir, 'same-bytes.txt'));
    fs.symlinkSync('v2', path.join(repoDir, 'same-bytes.txt'));
    const s4 = await captureRepoState(repoDir, dataDir);

    const diffFileToSymlink = await reconcileSnapshotDiff(repoDir, s3.state, s4.state);
    assert.deepEqual(
      diffFileToSymlink.files.map((f) => ({ path: f.path, status: f.status })),
      [{ path: 'same-bytes.txt', status: 'M' }],
    );

    // Direct overlayIdentity contract check
    const v2Sha = computeGitBlobSha(Buffer.from('v2', 'utf8'));
    assert.equal(overlayIdentity({ kind: 'symlink', target: 'v2' }), `symlink:${v2Sha}`);
    assert.equal(overlayIdentity({ kind: 'symlink', gitBlobSha: v2Sha }), `symlink:${v2Sha}`);
    assert.notEqual(
      overlayIdentity({ kind: 'symlink', target: 'v2' }),
      overlayIdentity({ kind: 'git', gitBlobSha: v2Sha }),
    );
  });

  it('uses --literal-pathspecs in lsTreeMap so pathspec magic candidates do not break sibling files', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'before\n');
    git(repoDir, ['add', 'a.txt']);
    git(repoDir, ['commit', '-m', 'add a.txt']);

    const s0 = await captureRepoState(repoDir, dataDir);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'after\n');
    const s1 = await captureRepoState(repoDir, dataDir);

    // Inject a pathspec-magic candidate key into beforeState overlays
    const poisonedBefore = {
      headSha: s0.state.headSha,
      overlays: {
        ...s0.state.overlays,
        ':(icase)weird.txt': { kind: 'deleted' },
      },
    };

    const diff = await reconcileSnapshotDiff(repoDir, poisonedBefore, s1.state);
    const aEntry = diff.files.find((f) => f.path === 'a.txt');
    assert.ok(aEntry, 'expected a.txt in diff');
    assert.equal(aEntry.status, 'M');
  });

  it('records tracked file replaced by a directory as deleted alongside the new nested file', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');

    fs.writeFileSync(path.join(repoDir, 'foo'), 'original file\n');
    git(repoDir, ['add', 'foo']);
    git(repoDir, ['commit', '-m', 'add foo file']);

    const s0 = await captureRepoState(repoDir, dataDir);

    fs.unlinkSync(path.join(repoDir, 'foo'));
    fs.mkdirSync(path.join(repoDir, 'foo'));
    fs.writeFileSync(path.join(repoDir, 'foo', 'bar.txt'), 'nested\n');

    const s1 = await captureRepoState(repoDir, dataDir);
    assert.deepEqual(s1.state.overlays.foo, { kind: 'deleted' });

    const diff = await reconcileSnapshotDiff(repoDir, s0.state, s1.state);
    assert.deepEqual(
      diff.files.map((f) => ({ path: f.path, status: f.status })),
      [
        { path: 'foo', status: 'D' },
        { path: 'foo/bar.txt', status: 'A' },
      ],
    );
  });

  it('classifies deleted committed .svg files as text images (isBinary: false, isImage: true)', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');

    fs.writeFileSync(
      path.join(repoDir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
    );
    git(repoDir, ['add', 'icon.svg']);
    git(repoDir, ['commit', '-m', 'add icon.svg']);

    const s0 = await captureRepoState(repoDir, dataDir);
    fs.unlinkSync(path.join(repoDir, 'icon.svg'));
    const s1 = await captureRepoState(repoDir, dataDir);

    const diff = await reconcileSnapshotDiff(repoDir, s0.state, s1.state);
    assert.equal(diff.files.length, 1);
    assert.equal(diff.files[0].path, 'icon.svg');
    assert.equal(diff.files[0].status, 'D');
    assert.equal(diff.files[0].isBinary, false);
    assert.equal(diff.files[0].isImage, true);
  });
});

describe('discoverHookGitRoots', () => {
  it('preserves linked git worktrees instead of collapsing to the main repo', async () => {
    const mainRepo = initRepo();
    const wtDir = path.join(makeTempDir('agy-turns-wt-parent-'), 'linked-wt');
    git(mainRepo, ['worktree', 'add', '-b', 'feat/wt', wtDir]);

    const roots = await discoverHookGitRoots([mainRepo, wtDir], wtDir);
    const realMain = fs.realpathSync(mainRepo);
    const realWt = fs.realpathSync(wtDir);
    assert.equal(roots.length, 2);
    assert.deepEqual(
      roots.sort((a, b) => a.repoRoot.localeCompare(b.repoRoot)),
      [
        { repoRoot: realMain, branch: 'main' },
        { repoRoot: realWt, branch: 'feat/wt' },
      ].sort((a, b) => a.repoRoot.localeCompare(b.repoRoot)),
    );
  });
});

describe('createTurnStore', () => {
  it('handles slash-containing conversation IDs safely in getPendingPath', () => {
    const dataDir = makeTempDir('agy-turns-data-');
    const store = createTurnStore(dataDir);
    const convId = 'v1/realm/actor/leaf';
    const pendingPath = store.getPendingPath(convId);
    assert.equal(path.dirname(pendingPath), path.join(dataDir, 'pending'));
    assert.equal(path.basename(pendingPath).includes('/'), false);

    store.writePendingTurn({
      version: 1,
      conversationId: convId,
      prompt: 'hello',
      startedAt: new Date().toISOString(),
      repos: [],
    });
    assert.equal(store.readPendingTurn(convId)?.prompt, 'hello');
    store.clearPendingTurn(convId);
    assert.equal(store.readPendingTurn(convId), null);
  });

  it('appends turns safely under concurrency and monotonically increments turn indices', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');
    const store = createTurnStore(dataDir);
    const now = Date.now();

    const makeInput = (i) => ({
      conversationId: 'conv-1',
      prompt: `prompt ${i}`,
      startedAt: new Date(now + i * 1000).toISOString(),
      endedAt: new Date(now + i * 1000 + 500).toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: { headSha: null, overlays: {} },
      afterState: { headSha: null, overlays: {} },
      files: [],
    });

    await Promise.all(
      Array.from({ length: 12 }, (_, i) => store.appendTurn(repoDir, 'main', makeInput(i))),
    );

    const turns = store.loadTurns(repoDir, 'main');
    assert.equal(turns.length, 12);
    const indices = turns.map((t) => t.index).sort((a, b) => a - b);
    assert.deepEqual(
      indices,
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
    assert.equal(store.loadTurnById(repoDir, 'main', 'turn-5')?.index, 5);
    assert.equal(
      store.getTurnsPath(repoDir, 'main'),
      path.join(getBranchStateDir(dataDir, repoDir, 'main'), 'turns.json'),
    );
  });

  it('enforces MAX_TURNS_PER_BRANCH and MAX_TURN_AGE_MS and GC preserves pending + fresh blobs', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();

    const writeBlob = (name, ageMs) => {
      const buf = Buffer.from(name, 'utf8');
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const blobPath = store.getBlobPath(sha256);
      fs.mkdirSync(path.dirname(blobPath), { recursive: true });
      fs.writeFileSync(blobPath, buf);
      const ts = new Date(nowMs - ageMs);
      fs.utimesSync(blobPath, ts, ts);
      return sha256;
    };

    const oldOrphanSha = writeBlob('old-orphan', BLOB_GC_GRACE_MS + 60_000);
    const freshOrphanSha = writeBlob('fresh-orphan', 60_000);
    const pendingRefSha = writeBlob('pending-ref', BLOB_GC_GRACE_MS + 60_000);
    const turnRefSha = writeBlob('turn-ref', BLOB_GC_GRACE_MS + 60_000);

    // Active pending turn referencing pendingRefSha
    store.writePendingTurn({
      version: 1,
      conversationId: 'active-conv',
      prompt: 'in progress',
      startedAt: new Date(nowMs).toISOString(),
      repos: [
        {
          repoRoot: repoDir,
          branch: 'main',
          beforeState: {
            headSha: null,
            overlays: {
              'a.txt': {
                kind: 'blob',
                sha256: pendingRefSha,
                gitBlobSha: 'a'.repeat(40),
                size: 11,
                mode: '100644',
                isBinary: false,
              },
            },
          },
        },
      ],
    });

    // Append a live turn referencing turnRefSha first so it is referenced when GC runs
    const { turn: keptTurn } = await store.appendTurn(
      repoDir,
      'main',
      {
        conversationId: 'conv-live',
        prompt: 'keep me',
        startedAt: new Date(nowMs).toISOString(),
        endedAt: new Date(nowMs).toISOString(),
        terminationReason: 'NO_TOOL_CALL',
        roundId: null,
        beforeState: { headSha: null, overlays: {} },
        afterState: {
          headSha: null,
          overlays: {
            'b.txt': {
              kind: 'blob',
              sha256: turnRefSha,
              gitBlobSha: 'b'.repeat(40),
              size: 8,
              mode: '100644',
              isBinary: false,
            },
          },
        },
        files: [],
      },
      { nowMs },
    );

    // Append an old turn (older than MAX_TURN_AGE_MS) — triggers prune & blob GC
    await store.appendTurn(
      repoDir,
      'main',
      {
        conversationId: 'conv-old',
        prompt: 'expired',
        startedAt: new Date(nowMs - MAX_TURN_AGE_MS - 10_000).toISOString(),
        endedAt: new Date(nowMs - MAX_TURN_AGE_MS - 5_000).toISOString(),
        terminationReason: 'NO_TOOL_CALL',
        roundId: null,
        beforeState: { headSha: null, overlays: {} },
        afterState: { headSha: null, overlays: {} },
        files: [],
      },
      { nowMs },
    );

    assert.equal(keptTurn.turnId, 'turn-1');
    assert.equal(store.loadTurns(repoDir, 'main').length, 1);

    // Check GC results
    assert.equal(store.readBlobBuffer(oldOrphanSha), null, 'old orphan must be pruned');
    assert.ok(store.readBlobBuffer(freshOrphanSha), 'fresh orphan must stay during grace window');
    assert.ok(store.readBlobBuffer(pendingRefSha), 'pending-referenced blob must stay');
    assert.ok(store.readBlobBuffer(turnRefSha), 'turn-referenced blob must stay');
    assert.equal(store.readBlobBuffer('not-a-sha'), null);

    // Also verify MAX_TURNS_PER_BRANCH cap
    for (let i = 0; i < MAX_TURNS_PER_BRANCH + 5; i += 1) {
      await store.appendTurn(
        repoDir,
        'main',
        {
          conversationId: 'conv-cap',
          prompt: `cap ${i}`,
          startedAt: new Date(nowMs).toISOString(),
          endedAt: new Date(nowMs).toISOString(),
          terminationReason: 'NO_TOOL_CALL',
          roundId: null,
          beforeState: { headSha: null, overlays: {} },
          afterState: { headSha: null, overlays: {} },
          files: [],
        },
        { nowMs },
      );
    }
    const capped = store.loadTurns(repoDir, 'main');
    assert.equal(capped.length, MAX_TURNS_PER_BRANCH);
    assert.equal(capped.at(-1)?.index, MAX_TURNS_PER_BRANCH + 7);
  });

  it('refreshes blob mtime on dedup hit in captureRepoState and leaves empty prefix buckets after GC', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();

    const content = 'shared dedup content\n';
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), content);
    const sha256 = createHash('sha256').update(content).digest('hex');

    await captureRepoState(repoDir, dataDir);
    const blobPath = store.getBlobPath(sha256);
    const prefixDir = path.dirname(blobPath);
    assert.equal(fs.existsSync(blobPath), true);

    // Backdate blob mtime beyond BLOB_GC_GRACE_MS
    const oldDate = new Date(nowMs - BLOB_GC_GRACE_MS - 120_000);
    fs.utimesSync(blobPath, oldDate, oldDate);
    const backdatedMtimeMs = fs.statSync(blobPath).mtimeMs;

    // Re-capture same content -> dedup hit must refresh mtime
    await captureRepoState(repoDir, dataDir);
    const refreshedMtimeMs = fs.statSync(blobPath).mtimeMs;
    assert.ok(
      refreshedMtimeMs > backdatedMtimeMs,
      `expected mtime to advance (${refreshedMtimeMs} > ${backdatedMtimeMs})`,
    );

    // GC must keep the refreshed unreferenced blob
    const gc1 = await store.pruneUnreferencedBlobs({ nowMs });
    assert.equal(gc1.removed, 0);
    assert.equal(fs.existsSync(blobPath), true);

    // Backdate again and prune -> blob removed, empty prefix bucket dir kept intact
    fs.utimesSync(blobPath, oldDate, oldDate);
    const gc2 = await store.pruneUnreferencedBlobs({ nowMs });
    assert.equal(gc2.removed, 1);
    assert.equal(fs.existsSync(blobPath), false);
    assert.equal(fs.existsSync(prefixDir), true, 'empty prefix bucket dir must remain intact');
  });

  it('appendTurn resolves cleanly even when pruneUnreferencedBlobs throws', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-data-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();

    // Make blobsRoot a regular file so pruneUnreferencedBlobs throws ENOTDIR
    fs.writeFileSync(path.join(dataDir, 'blobs'), 'not-a-directory');

    // Append an expired turn so prunedCount > 0 triggers best-effort GC
    const result = await store.appendTurn(
      repoDir,
      'main',
      {
        conversationId: 'conv-gc-err',
        prompt: 'expired turn triggers gc',
        startedAt: new Date(nowMs - MAX_TURN_AGE_MS - 10_000).toISOString(),
        endedAt: new Date(nowMs - MAX_TURN_AGE_MS - 5_000).toISOString(),
        terminationReason: 'NO_TOOL_CALL',
        roundId: null,
        beforeState: { headSha: null, overlays: {} },
        afterState: { headSha: null, overlays: {} },
        files: [],
      },
      { nowMs },
    );

    assert.equal(result.turn.turnId, 'turn-1');
    assert.equal(result.prunedCount, 1);
  });

  it('appendTurn throttles inline blob GC with a persisted cooldown across store instances', async (t) => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-gc-cooldown-');
    const store1 = createTurnStore(dataDir);
    const nowMs = Date.now();
    const gcStatePath = path.join(dataDir, '.blobs-gc-state.json');

    const writeOldOrphan = (label, refNowMs) => {
      const buf = Buffer.from(label, 'utf8');
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const blobPath = store1.getBlobPath(sha256);
      fs.mkdirSync(path.dirname(blobPath), { recursive: true });
      fs.writeFileSync(blobPath, buf);
      const ts = new Date(refNowMs - BLOB_GC_GRACE_MS - 60_000);
      fs.utimesSync(blobPath, ts, ts);
      return sha256;
    };

    const expiredTurnInput = (conversationId, refNowMs) => ({
      conversationId,
      prompt: 'expired turn',
      startedAt: new Date(refNowMs - MAX_TURN_AGE_MS - 10_000).toISOString(),
      endedAt: new Date(refNowMs - MAX_TURN_AGE_MS - 5_000).toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: { headSha: null, overlays: {} },
      afterState: { headSha: null, overlays: {} },
      files: [],
    });

    // 1. First prune in fresh dataDir runs GC and persists lastRunMs
    const orphan1 = writeOldOrphan('orphan-1', nowMs);
    const first = await store1.appendTurn(repoDir, 'main', expiredTurnInput('conv-1', nowMs), {
      nowMs,
    });
    assert.equal(first.prunedCount, 1);
    assert.equal(store1.readBlobBuffer(orphan1), null, 'first prune must reap old orphan');
    assert.equal(fs.existsSync(gcStatePath), true, 'GC cooldown state file must be persisted');
    assert.equal(JSON.parse(fs.readFileSync(gcStatePath, 'utf8')).lastRunMs, nowMs);

    // 2. Subsequent prune within cooldown from a new store instance skips GC without scanning or locking
    const withinCooldownMs = nowMs + BLOB_GC_COOLDOWN_MS - 1_000;
    const orphan2 = writeOldOrphan('orphan-2', withinCooldownMs);
    store1.writePendingTurn({
      version: 1,
      pendingId: 'stale-during-cooldown',
      conversationId: 'conv-stale-cooldown',
      prompt: 'abandoned',
      startedAt: new Date(withinCooldownMs - MAX_PENDING_AGE_MS - 10_000).toISOString(),
      repos: [],
    });

    const store2 = createTurnStore(dataDir);
    const readdirSpy = t.mock.method(fs, 'readdirSync');
    const openSpy = t.mock.method(fs.promises, 'open');

    const second = await store2.appendTurn(
      repoDir,
      'main',
      expiredTurnInput('conv-2', withinCooldownMs),
      { nowMs: withinCooldownMs },
    );
    assert.equal(second.prunedCount, 1);
    assert.equal(readdirSpy.mock.callCount(), 0, 'cooldown hit must not scan directories');
    const lockOpens = openSpy.mock.calls.filter((call) =>
      String(call.arguments[0]).endsWith('.blobs-gc.lock'),
    );
    assert.equal(lockOpens.length, 0, 'cooldown hit must not acquire .blobs-gc.lock');
    assert.ok(store2.readBlobBuffer(orphan2), 'orphan must remain untouched during cooldown');
    assert.equal(
      fs.existsSync(store2.getPendingPath('conv-stale-cooldown')),
      true,
      'pending file must remain untouched during cooldown',
    );
    readdirSpy.mock.restore();
    openSpy.mock.restore();

    // 3. Direct pruneUnreferencedBlobs remains unthrottled by default
    const orphanDirect = writeOldOrphan('orphan-direct', withinCooldownMs);
    const directGc = await store2.pruneUnreferencedBlobs({ nowMs: withinCooldownMs });
    assert.equal(directGc.removed, 2, 'direct pruneUnreferencedBlobs must reap immediately');
    assert.equal(store2.readBlobBuffer(orphan2), null);
    assert.equal(store2.readBlobBuffer(orphanDirect), null);
    assert.equal(fs.existsSync(store2.getPendingPath('conv-stale-cooldown')), false);

    // 4. After cooldown elapses, appendTurn runs GC again and updates the timestamp
    const afterCooldownMs = withinCooldownMs + BLOB_GC_COOLDOWN_MS;
    const orphan3 = writeOldOrphan('orphan-3', afterCooldownMs);
    const third = await store2.appendTurn(
      repoDir,
      'main',
      expiredTurnInput('conv-3', afterCooldownMs),
      { nowMs: afterCooldownMs },
    );
    assert.equal(third.prunedCount, 1);
    assert.equal(store2.readBlobBuffer(orphan3), null, 'prune after cooldown must reap old orphan');
    assert.equal(JSON.parse(fs.readFileSync(gcStatePath, 'utf8')).lastRunMs, afterCooldownMs);
  });

  it('appendTurn skips inline blob GC without blocking when .blobs-gc.lock is held', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-gc-lock-contention-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();
    const lockPath = path.join(dataDir, '.blobs-gc.lock');

    const buf = Buffer.from('contended-orphan', 'utf8');
    const orphanSha = createHash('sha256').update(buf).digest('hex');
    const blobPath = store.getBlobPath(orphanSha);
    fs.mkdirSync(path.dirname(blobPath), { recursive: true });
    fs.writeFileSync(blobPath, buf);
    const oldDate = new Date(nowMs - BLOB_GC_GRACE_MS - 60_000);
    fs.utimesSync(blobPath, oldDate, oldDate);

    // Simulate another process actively holding .blobs-gc.lock
    fs.writeFileSync(lockPath, 'held', { flag: 'wx' });

    const started = performance.now();
    const res = await store.appendTurn(
      repoDir,
      'main',
      {
        conversationId: 'conv-lock-contended',
        prompt: 'expired while locked',
        startedAt: new Date(nowMs - MAX_TURN_AGE_MS - 10_000).toISOString(),
        endedAt: new Date(nowMs - MAX_TURN_AGE_MS - 5_000).toISOString(),
        terminationReason: 'NO_TOOL_CALL',
        roundId: null,
        beforeState: { headSha: null, overlays: {} },
        afterState: { headSha: null, overlays: {} },
        files: [],
      },
      { nowMs },
    );
    const elapsedMs = performance.now() - started;

    assert.equal(res.prunedCount, 1);
    assert.ok(
      elapsedMs < 1_000,
      `expected non-blocking skip under lock contention, took ${elapsedMs.toFixed(1)}ms`,
    );
    assert.ok(store.readBlobBuffer(orphanSha), 'orphan must remain when GC is skipped due to lock');
    assert.equal(fs.existsSync(lockPath), true, 'held lock must remain owned by active holder');

    // Once lock is released, next prune runs GC because skipped run did not record a timestamp
    fs.unlinkSync(lockPath);
    await store.appendTurn(
      repoDir,
      'main',
      {
        conversationId: 'conv-lock-released',
        prompt: 'expired after unlock',
        startedAt: new Date(nowMs - MAX_TURN_AGE_MS - 10_000).toISOString(),
        endedAt: new Date(nowMs - MAX_TURN_AGE_MS - 5_000).toISOString(),
        terminationReason: 'NO_TOOL_CALL',
        roundId: null,
        beforeState: { headSha: null, overlays: {} },
        afterState: { headSha: null, overlays: {} },
        files: [],
      },
      { nowMs },
    );
    assert.equal(store.readBlobBuffer(orphanSha), null, 'orphan must be reaped once lock is free');
  });

  it('appendTurn handles future-skewed and corrupt GC cooldown state safely', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-gc-skew-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();
    const gcStatePath = path.join(dataDir, '.blobs-gc-state.json');

    const writeOldOrphan = (label) => {
      const buf = Buffer.from(label, 'utf8');
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const blobPath = store.getBlobPath(sha256);
      fs.mkdirSync(path.dirname(blobPath), { recursive: true });
      fs.writeFileSync(blobPath, buf);
      const ts = new Date(nowMs - BLOB_GC_GRACE_MS - 60_000);
      fs.utimesSync(blobPath, ts, ts);
      return sha256;
    };

    const expiredTurnInput = (conversationId) => ({
      conversationId,
      prompt: 'expired',
      startedAt: new Date(nowMs - MAX_TURN_AGE_MS - 10_000).toISOString(),
      endedAt: new Date(nowMs - MAX_TURN_AGE_MS - 5_000).toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: { headSha: null, overlays: {} },
      afterState: { headSha: null, overlays: {} },
      files: [],
    });

    // Future-skewed timestamp beyond skew margin must be treated as expired
    const skewOrphan = writeOldOrphan('skew-orphan');
    fs.writeFileSync(
      gcStatePath,
      JSON.stringify({ version: 1, lastRunMs: nowMs + 10 * 60 * 1000 }),
      'utf8',
    );
    await store.appendTurn(repoDir, 'main', expiredTurnInput('conv-skew'), { nowMs });
    assert.equal(store.readBlobBuffer(skewOrphan), null, 'future-skewed state must not stall GC');
    assert.equal(JSON.parse(fs.readFileSync(gcStatePath, 'utf8')).lastRunMs, nowMs);

    // Corrupt state file must fail open and allow GC to run and repair the state file
    const corruptOrphan = writeOldOrphan('corrupt-orphan');
    fs.writeFileSync(gcStatePath, '{not valid json', 'utf8');
    await store.appendTurn(repoDir, 'main', expiredTurnInput('conv-corrupt'), { nowMs });
    assert.equal(store.readBlobBuffer(corruptOrphan), null, 'corrupt state must fail open');
    assert.equal(JSON.parse(fs.readFileSync(gcStatePath, 'utf8')).lastRunMs, nowMs);
  });

  it('readLatestUserInputStepKey scans backwards across 64 KiB chunks without corrupting UTF-8 boundaries', () => {
    const dir = makeTempDir('agy-transcript-');
    assert.equal(readLatestUserInputStepKey(null), null);
    assert.equal(readLatestUserInputStepKey(path.join(dir, 'missing.jsonl')), null);

    // No explicit USER_INPUT entry
    const noUserPath = path.join(dir, 'no-user.jsonl');
    fs.writeFileSync(
      noUserPath,
      `${JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', step_index: 1, created_at: '2026-12-30T00:00:00Z' })}\n`,
      'utf8',
    );
    assert.equal(readLatestUserInputStepKey(noUserPath), null);

    // Normal transcript with multiple USER_INPUT and SYSTEM_MESSAGE lines
    const normalPath = path.join(dir, 'normal.jsonl');
    fs.writeFileSync(
      normalPath,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          step_index: 0,
          created_at: '2026-12-30T10:00:00Z',
          content: 'first',
        }),
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          step_index: 7,
          created_at: '2026-12-30T10:05:00Z',
          content: 'second',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          step_index: 8,
          created_at: '2026-12-30T10:06:00Z',
          content: 'wakeup',
        }),
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'SYSTEM',
          step_index: 9,
          created_at: '2026-12-30T10:07:00Z',
          content: 'not explicit',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(readLatestUserInputStepKey(normalPath), '7:2026-12-30T10:05:00Z');

    // >64 KiB transcript with multi-byte UTF-8 characters straddling the 64 KiB boundary from EOF
    const multiChunkPath = path.join(dir, 'multichunk.jsonl');
    const userLine = `${JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      step_index: 42,
      created_at: '2026-12-30T11:00:00Z',
      content: 'café 🚀 日本語',
    })}\n`;
    const fillerLine = `${JSON.stringify({
      type: 'MODEL_RESPONSE',
      source: 'MODEL',
      step_index: 43,
      content: '🚀'.repeat(250),
    })}\n`;
    const padCount = Math.ceil((64 * 1024 + 500) / Buffer.byteLength(fillerLine, 'utf8'));
    fs.writeFileSync(multiChunkPath, userLine + fillerLine.repeat(padCount), 'utf8');
    assert.equal(readLatestUserInputStepKey(multiChunkPath), '42:2026-12-30T11:00:00Z');
  });

  it('shouldPreservePendingTurn validates prompt, repos, age, clock skew, and transcript step key', () => {
    const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
    const base = {
      version: 1,
      pendingId: 'p-1',
      conversationId: 'conv-1',
      prompt: 'Fix bug',
      lastUserStepKey: '5:2026-12-30T11:55:00Z',
      startedAt: '2026-12-30T11:55:00.000Z',
      repos: [{ repoRoot: '/repo', branch: 'main', beforeState: { headSha: null, overlays: {} } }],
    };

    assert.equal(
      shouldPreservePendingTurn(base, {
        prompt: 'Fix bug',
        lastUserStepKey: '5:2026-12-30T11:55:00Z',
        nowMs,
      }),
      true,
    );
    // Backward compatibility when existing has no lastUserStepKey
    assert.equal(
      shouldPreservePendingTurn(
        { ...base, lastUserStepKey: undefined },
        { prompt: 'Fix bug', lastUserStepKey: '5:2026-12-30T11:55:00Z', nowMs },
      ),
      true,
    );
    // Rejects different prompt
    assert.equal(
      shouldPreservePendingTurn(base, {
        prompt: 'New prompt',
        lastUserStepKey: '5:2026-12-30T11:55:00Z',
        nowMs,
      }),
      false,
    );
    // Rejects differing transcript step key even for identical prompt
    assert.equal(
      shouldPreservePendingTurn(base, {
        prompt: 'Fix bug',
        lastUserStepKey: '9:2026-12-30T11:59:00Z',
        nowMs,
      }),
      false,
    );
    // Rejects empty repos
    assert.equal(
      shouldPreservePendingTurn({ ...base, repos: [] }, { prompt: 'Fix bug', nowMs }),
      false,
    );
    // Rejects stale pending (>= MAX_PENDING_AGE_MS)
    assert.equal(
      shouldPreservePendingTurn(
        { ...base, startedAt: new Date(nowMs - MAX_PENDING_AGE_MS).toISOString() },
        { prompt: 'Fix bug', nowMs },
      ),
      false,
    );
    // Rejects future clock-skew (> 60s ahead)
    assert.equal(
      shouldPreservePendingTurn(
        { ...base, startedAt: new Date(nowMs + 120_000).toISOString() },
        { prompt: 'Fix bug', nowMs },
      ),
      false,
    );
  });

  it('clearPendingTurn only unlinks when expectedPendingId matches or is omitted', () => {
    const dataDir = makeTempDir('agy-clear-pending-');
    const store = createTurnStore(dataDir);
    const pendingPath = store.getPendingPath('conv-race');

    store.writePendingTurn({
      version: 1,
      pendingId: 'new-id',
      conversationId: 'conv-race',
      prompt: 'turn 2',
      startedAt: new Date().toISOString(),
      repos: [],
    });

    // Stale Stop with old pendingId must NOT delete newer pending file
    store.clearPendingTurn('conv-race', 'old-id');
    assert.equal(fs.existsSync(pendingPath), true);

    // Matching pendingId deletes it
    store.clearPendingTurn('conv-race', 'new-id');
    assert.equal(fs.existsSync(pendingPath), false);

    // Omitting expectedPendingId deletes unconditionally
    store.writePendingTurn({
      version: 1,
      pendingId: 'any-id',
      conversationId: 'conv-race',
      prompt: 'turn 3',
      startedAt: new Date().toISOString(),
      repos: [],
    });
    store.clearPendingTurn('conv-race');
    assert.equal(fs.existsSync(pendingPath), false);
  });

  it('pruneUnreferencedBlobs expires abandoned pending files older than MAX_PENDING_AGE_MS', async () => {
    const staleRepo = initRepo();
    const freshRepo = initRepo();
    const dataDir = makeTempDir('agy-pending-gc-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();

    const staleContent = 'stale pending blob\n';
    const freshContent = 'fresh pending blob\n';
    fs.writeFileSync(path.join(staleRepo, 'stale.txt'), staleContent);
    fs.writeFileSync(path.join(freshRepo, 'fresh.txt'), freshContent);
    const staleSha = createHash('sha256').update(staleContent).digest('hex');
    const freshSha = createHash('sha256').update(freshContent).digest('hex');

    const staleCap = await captureRepoState(staleRepo, dataDir);
    const freshCap = await captureRepoState(freshRepo, dataDir);

    store.writePendingTurn({
      version: 1,
      pendingId: 'stale-pending',
      conversationId: 'conv-stale',
      prompt: 'abandoned',
      startedAt: new Date(nowMs - MAX_PENDING_AGE_MS - 10_000).toISOString(),
      repos: [
        { repoRoot: staleCap.repoRoot, branch: staleCap.branch, beforeState: staleCap.state },
      ],
    });
    store.writePendingTurn({
      version: 1,
      pendingId: 'fresh-pending',
      conversationId: 'conv-fresh',
      prompt: 'active',
      startedAt: new Date(nowMs - 1_000).toISOString(),
      repos: [
        { repoRoot: freshCap.repoRoot, branch: freshCap.branch, beforeState: freshCap.state },
      ],
    });

    const oldDate = new Date(nowMs - BLOB_GC_GRACE_MS - 120_000);
    fs.utimesSync(store.getBlobPath(staleSha), oldDate, oldDate);
    fs.utimesSync(store.getBlobPath(freshSha), oldDate, oldDate);

    const gc = await store.pruneUnreferencedBlobs({ nowMs });
    assert.equal(gc.removed, 1);
    assert.equal(fs.existsSync(store.getPendingPath('conv-stale')), false);
    assert.equal(fs.existsSync(store.getBlobPath(staleSha)), false);
    assert.equal(fs.existsSync(store.getPendingPath('conv-fresh')), true);
    assert.equal(fs.existsSync(store.getBlobPath(freshSha)), true);
  });

  it('pruneUnreferencedBlobs expires future-skewed startedAt pending files by mtimeMs and reaps their blobs', async () => {
    const repo = initRepo();
    const dataDir = makeTempDir('agy-pending-skew-gc-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();

    const content = 'future skew pending blob\n';
    fs.writeFileSync(path.join(repo, 'skew.txt'), content);
    const blobSha = createHash('sha256').update(content).digest('hex');

    const cap = await captureRepoState(repo, dataDir);
    store.writePendingTurn({
      version: 1,
      pendingId: 'skew-pending',
      conversationId: 'conv-skew',
      prompt: 'clock skew',
      startedAt: '2099-01-01T00:00:00.000Z',
      repos: [{ repoRoot: cap.repoRoot, branch: cap.branch, beforeState: cap.state }],
    });

    const pendingPath = store.getPendingPath('conv-skew');
    const oldPendingDate = new Date(nowMs - MAX_PENDING_AGE_MS - 10_000);
    fs.utimesSync(pendingPath, oldPendingDate, oldPendingDate);

    const oldBlobDate = new Date(nowMs - BLOB_GC_GRACE_MS - 120_000);
    fs.utimesSync(store.getBlobPath(blobSha), oldBlobDate, oldBlobDate);

    const gc = await store.pruneUnreferencedBlobs({ nowMs });
    assert.equal(gc.removed, 1);
    assert.equal(fs.existsSync(pendingPath), false);
    assert.equal(fs.existsSync(store.getBlobPath(blobSha)), false);
  });

  it('pruneUnreferencedBlobs expires abandoned pending files even when blobs root does not exist', async () => {
    const dataDir = makeTempDir('agy-pending-no-blobs-gc-');
    const store = createTurnStore(dataDir);
    const nowMs = Date.now();

    store.writePendingTurn({
      version: 1,
      pendingId: 'abandoned-no-blobs',
      conversationId: 'conv-no-blobs',
      prompt: 'abandoned without blobs',
      startedAt: new Date(nowMs - MAX_PENDING_AGE_MS - 10_000).toISOString(),
      repos: [],
    });

    const pendingPath = store.getPendingPath('conv-no-blobs');
    assert.equal(fs.existsSync(path.join(dataDir, 'blobs')), false);
    assert.equal(fs.existsSync(pendingPath), true);

    const gc = await store.pruneUnreferencedBlobs({ nowMs });
    assert.equal(gc.removed, 0);
    assert.equal(fs.existsSync(pendingPath), false);
  });

  it('reconcileSnapshotDiff ignores global/repo color.ui=always when diffing commits', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-color-ui-');
    git(repoDir, ['config', 'color.ui', 'always']);

    const before = await captureRepoState(repoDir, dataDir);
    fs.writeFileSync(path.join(repoDir, 'colored.txt'), 'ansi test\n');
    git(repoDir, ['add', 'colored.txt']);
    git(repoDir, ['commit', '-m', 'add colored file']);
    const after = await captureRepoState(repoDir, dataDir);

    const { files, expiredHead } = await reconcileSnapshotDiff(repoDir, before.state, after.state);
    assert.equal(expiredHead, false);
    assert.deepEqual(
      files.map((f) => ({ path: f.path, status: f.status })),
      [{ path: 'colored.txt', status: 'A' }],
    );
  });

  it('loadTurnSummaries projects exact 10 fields with legacy fallbacks and shallow-copy isolation', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-summaries-');
    const store = createTurnStore(dataDir);

    // Missing turns.json returns []
    assert.deepEqual(store.loadTurnSummaries(repoDir, 'main'), []);

    const turnsPath = store.getTurnsPath(repoDir, 'main');
    fs.mkdirSync(path.dirname(turnsPath), { recursive: true });
    fs.writeFileSync(
      turnsPath,
      JSON.stringify({
        version: 1,
        repoRoot: repoDir,
        branch: 'main',
        nextIndex: 3,
        turns: [
          {
            turnId: 'turn-1',
            index: 1,
            conversationId: 'conv-1',
            prompt: 'Add feature',
            startedAt: '2026-12-30T10:00:00.000Z',
            endedAt: '2026-12-30T10:01:00.000Z',
            terminationReason: 'NO_TOOL_CALL',
            roundId: 'round-1',
            changedFileCount: 2,
            hasImages: true,
            beforeState: { headSha: 'a'.repeat(40), overlays: { 'a.txt': { kind: 'deleted' } } },
            afterState: { headSha: 'a'.repeat(40), overlays: { 'b.png': { kind: 'live' } } },
            files: [
              { path: 'a.txt', status: 'D', isBinary: false, isImage: false },
              { path: 'b.png', status: 'A', isBinary: true, isImage: true },
            ],
          },
          {
            // Legacy record omitting changedFileCount, hasImages, terminationReason, roundId, and non-string prompt
            turnId: 'turn-2',
            index: 2,
            conversationId: 'conv-2',
            prompt: null,
            startedAt: '2026-12-30T10:02:00.000Z',
            endedAt: '2026-12-30T10:03:00.000Z',
            beforeState: { headSha: null, overlays: {} },
            afterState: { headSha: null, overlays: {} },
            files: [
              { path: 'c.txt', status: 'M', isBinary: false, isImage: false },
              { path: 'd.svg', status: 'A', isBinary: false, isImage: true },
            ],
          },
        ],
      }),
    );

    const summaries = store.loadTurnSummaries(repoDir, 'main');
    assert.deepEqual(summaries, [
      {
        turnId: 'turn-1',
        index: 1,
        conversationId: 'conv-1',
        prompt: 'Add feature',
        startedAt: '2026-12-30T10:00:00.000Z',
        endedAt: '2026-12-30T10:01:00.000Z',
        terminationReason: 'NO_TOOL_CALL',
        roundId: 'round-1',
        changedFileCount: 2,
        hasImages: true,
      },
      {
        turnId: 'turn-2',
        index: 2,
        conversationId: 'conv-2',
        prompt: '',
        startedAt: '2026-12-30T10:02:00.000Z',
        endedAt: '2026-12-30T10:03:00.000Z',
        terminationReason: null,
        roundId: null,
        changedFileCount: 2,
        hasImages: true,
      },
    ]);

    // Verify exact key set (no overlays or files leaked)
    assert.deepEqual(Object.keys(summaries[0]).sort(), [
      'changedFileCount',
      'conversationId',
      'endedAt',
      'hasImages',
      'index',
      'prompt',
      'roundId',
      'startedAt',
      'terminationReason',
      'turnId',
    ]);

    // Shallow-copy isolation: mutating returned summaries/array must not pollute cache
    summaries[0].prompt = 'MUTATED';
    summaries[0].changedFileCount = 999;
    summaries.push({ turnId: 'turn-fake' });

    const second = store.loadTurnSummaries(repoDir, 'main');
    assert.equal(second.length, 2);
    assert.equal(second[0].prompt, 'Add feature');
    assert.equal(second[0].changedFileCount, 2);
  });

  it('invalidates turnsCache on appendTurn, disk modification, empty file, and deletion', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-invalidation-');
    const store = createTurnStore(dataDir);
    const now = Date.now();

    const makeInput = (label) => ({
      conversationId: 'conv-inv',
      prompt: label,
      startedAt: new Date(now).toISOString(),
      endedAt: new Date(now + 100).toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: { headSha: null, overlays: {} },
      afterState: { headSha: null, overlays: {} },
      files: [],
    });

    await store.appendTurn(repoDir, 'main', makeInput('first'));
    assert.deepEqual(
      store.loadTurnSummaries(repoDir, 'main').map((t) => t.prompt),
      ['first'],
    );

    // appendTurn invalidates cached summaries
    await store.appendTurn(repoDir, 'main', makeInput('second'));
    assert.deepEqual(
      store.loadTurnSummaries(repoDir, 'main').map((t) => t.prompt),
      ['first', 'second'],
    );

    // External disk overwrite invalidates via fileStatKey
    const turnsPath = store.getTurnsPath(repoDir, 'main');
    const diskPayload = JSON.parse(fs.readFileSync(turnsPath, 'utf8'));
    diskPayload.turns[0].prompt = 'edited-on-disk';
    fs.writeFileSync(turnsPath, JSON.stringify(diskPayload, null, 2));
    assert.deepEqual(
      store.loadTurnSummaries(repoDir, 'main').map((t) => t.prompt),
      ['edited-on-disk', 'second'],
    );

    // Empty turns.json returns []
    fs.writeFileSync(turnsPath, '');
    assert.deepEqual(store.loadTurnSummaries(repoDir, 'main'), []);
    assert.deepEqual(store.loadTurns(repoDir, 'main'), []);

    // Deleted turns.json clears cache and returns []
    fs.unlinkSync(turnsPath);
    assert.deepEqual(store.loadTurnSummaries(repoDir, 'main'), []);
    assert.equal(store.loadTurnById(repoDir, 'main', 'turn-1'), null);
  });

  it('loadTurnById isolates cloned turn from cache and handles missing/invalid IDs', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-by-id-');
    const store = createTurnStore(dataDir);
    const now = Date.now();

    await store.appendTurn(repoDir, 'main', {
      conversationId: 'conv-1',
      prompt: 'turn one',
      startedAt: new Date(now).toISOString(),
      endedAt: new Date(now + 100).toISOString(),
      terminationReason: 'NO_TOOL_CALL',
      roundId: null,
      beforeState: { headSha: null, overlays: { 'a.txt': { kind: 'deleted' } } },
      afterState: {
        headSha: null,
        overlays: { 'a.txt': { kind: 'live', gitBlobSha: 'a'.repeat(40) } },
      },
      files: [{ path: 'a.txt', status: 'M', isBinary: false, isImage: false }],
    });

    assert.equal(store.loadTurnById(repoDir, 'main', ''), null);
    assert.equal(store.loadTurnById(repoDir, 'main', null), null);
    assert.equal(store.loadTurnById(repoDir, 'main', 'turn-999'), null);

    const turn = store.loadTurnById(repoDir, 'main', 'turn-1');
    assert.ok(turn);
    turn.prompt = 'MUTATED';
    turn.beforeState.overlays['a.txt'].kind = 'corrupted';
    turn.files.push({ path: 'extra.txt', status: 'A' });

    const again = store.loadTurnById(repoDir, 'main', 'turn-1');
    assert.equal(again?.prompt, 'turn one');
    assert.equal(again?.beforeState.overlays['a.txt'].kind, 'deleted');
    assert.equal(again?.files.length, 1);

    const allTurns = store.loadTurns(repoDir, 'main');
    assert.equal(allTurns[0]?.prompt, 'turn one');
    assert.equal(allTurns[0]?.beforeState.overlays['a.txt'].kind, 'deleted');
  });

  it('bounds turnsCache with LRU eviction past MAX_TURNS_CACHE', () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-turns-lru-');
    const store = createTurnStore(dataDir);
    const totalBranches = MAX_TURNS_CACHE + 1;

    for (let i = 0; i < totalBranches; i += 1) {
      const branch = `branch-${i}`;
      const turnsPath = store.getTurnsPath(repoDir, branch);
      fs.mkdirSync(path.dirname(turnsPath), { recursive: true });
      fs.writeFileSync(
        turnsPath,
        JSON.stringify({
          version: 1,
          repoRoot: repoDir,
          branch,
          nextIndex: 2,
          turns: [
            {
              turnId: 'turn-1',
              index: 1,
              conversationId: `conv-${i}`,
              prompt: `prompt-${i}`,
              startedAt: '2026-12-30T10:00:00.000Z',
              endedAt: '2026-12-30T10:00:01.000Z',
              terminationReason: 'NO_TOOL_CALL',
              roundId: null,
              changedFileCount: 0,
              hasImages: false,
              beforeState: { headSha: null, overlays: {} },
              afterState: { headSha: null, overlays: {} },
              files: [],
            },
          ],
        }),
      );
    }

    // Fill cache to exact MAX_TURNS_CACHE capacity with branch-0 .. branch-(MAX-1)
    for (let i = 0; i < MAX_TURNS_CACHE; i += 1) {
      assert.equal(store.loadTurnSummaries(repoDir, `branch-${i}`)[0]?.prompt, `prompt-${i}`);
    }

    // Promote branch-0 to MRU so branch-1 becomes the LRU entry
    assert.equal(store.loadTurnSummaries(repoDir, 'branch-0')[0]?.prompt, 'prompt-0');

    // Insert one more branch to exceed MAX_TURNS_CACHE -> must evict branch-1, not branch-0
    assert.equal(
      store.loadTurnSummaries(repoDir, `branch-${MAX_TURNS_CACHE}`)[0]?.prompt,
      `prompt-${MAX_TURNS_CACHE}`,
    );

    const readSpy = mock.method(fs, 'readFileSync');
    try {
      // branch-0 should still be a warm cache hit (no disk read)
      assert.equal(store.loadTurnSummaries(repoDir, 'branch-0')[0]?.prompt, 'prompt-0');
      assert.equal(readSpy.mock.callCount(), 0);

      // branch-1 should have been evicted (requires disk read)
      assert.equal(store.loadTurnSummaries(repoDir, 'branch-1')[0]?.prompt, 'prompt-1');
      assert.equal(readSpy.mock.callCount(), 1);
    } finally {
      readSpy.mock.restore();
    }
  });

  it('readBlobBufferAsync reads stored blobs asynchronously and rejects invalid or missing hashes', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-async-blob-');
    const store = createTurnStore(dataDir);

    const payload = Buffer.from('async blob content\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), payload);
    const cap = await captureRepoState(repoDir, dataDir);
    const sha = cap.state.overlays['tracked.txt'].sha256;

    const read = await store.readBlobBufferAsync(sha);
    assert.ok(Buffer.isBuffer(read));
    assert.ok(read.equals(payload));

    assert.equal(await store.readBlobBufferAsync('not-a-sha'), null);
    assert.equal(await store.readBlobBufferAsync('f'.repeat(64)), null);

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => captureRepoState(repoDir, dataDir, { signal: aborted.signal }),
      (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
    );
  });

  it('captureRepoState records 100755 for executable files and 100644 for non-executable files', async () => {
    const repoDir = initRepo();
    const dataDir = makeTempDir('agy-mode-blob-');

    const execFilePath = path.join(repoDir, 'run.sh');
    const plainFilePath = path.join(repoDir, 'plain.txt');
    fs.writeFileSync(execFilePath, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    fs.chmodSync(execFilePath, 0o755);
    fs.writeFileSync(plainFilePath, 'plain\n', { mode: 0o644 });
    fs.chmodSync(plainFilePath, 0o644);

    const cap = await captureRepoState(repoDir, dataDir);
    assert.equal(cap.state.overlays['run.sh']?.kind, 'blob');
    assert.equal(cap.state.overlays['run.sh']?.mode, '100755');
    assert.equal(cap.state.overlays['plain.txt']?.kind, 'blob');
    assert.equal(cap.state.overlays['plain.txt']?.mode, '100644');
  });
});
