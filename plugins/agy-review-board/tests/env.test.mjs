import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isWithinRoot as sharedIsWithinRoot,
  tryRealpath as sharedTryRealpath,
} from '@agy/plugin-utils';

import {
  tryRealpath,
  fileStatKey,
  makeAbortError,
  makePathAccessError,
  isValidConversationId,
  resolveAppDataDir,
  resolveDataDir,
  workspaceUriToPath,
  normalizeRepoKey,
  resolveBrainFile,
  createPathGuard,
} from '../sidecars/review/lib/env.mjs';

describe('env.mjs', () => {
  let tmpRoot;
  let appDataDir;
  let altAppDataDir;
  let workspaceDir;
  let worktreeDir;
  let outsideDir;
  let brainConvDir;
  const convUuid = 'fc3d0ef5-e411-4f4c-8300-b2c73eff369e';
  const convV1 = 'v1/realm-1/user@example.com/leaf-1';

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-env-test-'));

    appDataDir = path.join(tmpRoot, 'app-data');
    brainConvDir = path.join(appDataDir, 'brain', convUuid);
    fs.mkdirSync(brainConvDir, { recursive: true });
    fs.writeFileSync(path.join(brainConvDir, 'implementation_plan.md'), '# plan\n');

    altAppDataDir = path.join(tmpRoot, 'alt-app-data');
    fs.mkdirSync(path.join(altAppDataDir, 'brain'), { recursive: true });

    workspaceDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'src', 'index.js'), 'export {};\n');

    worktreeDir = path.join(tmpRoot, 'worktree');
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeDir, 'wt.txt'), 'ok\n');

    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope\n');

    // Symlink inside workspace pointing outside
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(workspaceDir, 'escape-link.txt'));
    // Symlink inside workspace pointing to outside dir (for non-existent child)
    fs.symlinkSync(outsideDir, path.join(workspaceDir, 'escape-dir'));
    // Symlink inside brain dir pointing outside
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(brainConvDir, 'escape-brain.md'));
    // Broken symlink pointing outside
    fs.symlinkSync(
      path.join(outsideDir, 'does-not-exist.txt'),
      path.join(workspaceDir, 'broken-escape.txt'),
    );
    // Dangling symlink inside a symlinked directory (relative target escapes via parent realpath)
    const outsideSubDir = path.join(outsideDir, 'sub');
    fs.mkdirSync(outsideSubDir, { recursive: true });
    fs.symlinkSync(outsideSubDir, path.join(workspaceDir, 'linkdir'));
    fs.symlinkSync('../secret-missing', path.join(outsideSubDir, 'broken'));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('tryRealpath', () => {
    it('returns canonical path for existing paths and null for missing/invalid inputs', () => {
      const target = path.join(workspaceDir, 'src', 'index.js');
      assert.equal(tryRealpath(target), fs.realpathSync(target));
      assert.equal(tryRealpath(path.join(workspaceDir, 'does-not-exist.js')), null);
      assert.equal(tryRealpath(''), null);
      assert.equal(tryRealpath(`${target}\0bad`), null);
      assert.equal(tryRealpath(null), null);
      assert.equal(tryRealpath(undefined), null);
    });

    it('returns fallback from @agy/plugin-utils tryRealpath for invalid and missing inputs', () => {
      const target = path.join(workspaceDir, 'src', 'index.js');
      assert.equal(sharedTryRealpath(target), fs.realpathSync(target));
      assert.equal(sharedTryRealpath(''), null);
      assert.equal(sharedTryRealpath('', 'fallback'), 'fallback');
      assert.equal(sharedTryRealpath(null, 'fallback'), 'fallback');
      assert.equal(sharedTryRealpath(undefined, 'fallback'), 'fallback');
      assert.equal(sharedTryRealpath(123, 'fallback'), 'fallback');
      assert.equal(sharedTryRealpath(`${target}\0bad`, 'fallback'), 'fallback');
      assert.equal(
        sharedTryRealpath(path.join(workspaceDir, 'does-not-exist.js'), 'fallback'),
        'fallback',
      );
    });

    it('handles root paths cleanly in @agy/plugin-utils isWithinRoot', () => {
      assert.equal(sharedIsWithinRoot('/tmp/file', '/'), true);
      assert.equal(sharedIsWithinRoot('/', '/'), true);
      assert.equal(sharedIsWithinRoot('/tmp/file', '/tmp'), true);
      assert.equal(sharedIsWithinRoot('/tmp', '/tmp'), true);
      assert.equal(sharedIsWithinRoot('/tmp2/file', '/tmp'), false);
    });

    it('does not pass array indices as fallback when createPathGuard maps missing roots', () => {
      const guard = createPathGuard({
        workspaceRoots: [
          path.join(tmpRoot, 'missing-workspace-0'),
          path.join(tmpRoot, 'missing-workspace-1'),
        ],
        worktreeRoots: [
          path.join(tmpRoot, 'missing-worktree-0'),
          path.join(tmpRoot, 'missing-worktree-1'),
        ],
      });
      assert.throws(() => guard.assertAllowedPath(path.join(workspaceDir, 'src', 'index.js')), {
        code: 'EACCES_PATH',
      });
    });
  });

  describe('isValidConversationId', () => {
    it('accepts flat UUID/hex-dash IDs and valid 4-segment v1 IDs', () => {
      assert.equal(isValidConversationId(convUuid), true);
      assert.equal(isValidConversationId('0123456789abcdef'), true);
      assert.equal(isValidConversationId('ABCDEF01-2345'), true);
      assert.equal(isValidConversationId(convV1), true);
      assert.equal(isValidConversationId('v1/my_realm/actor.1/leaf_99'), true);
      assert.equal(isValidConversationId('v1/r/a@b.co/l'), true);
    });

    it('rejects traversal, malformed segments, empty, non-strings, and NUL bytes', () => {
      assert.equal(isValidConversationId('../other'), false);
      assert.equal(isValidConversationId('v1/../a/b'), false);
      assert.equal(isValidConversationId('v1/./a/b'), false);
      assert.equal(isValidConversationId('v1/realm/a..b/leaf'), false);
      assert.equal(isValidConversationId('v1\\realm\\actor\\leaf'), false);
      assert.equal(isValidConversationId('a/b'), false);
      assert.equal(isValidConversationId(''), false);
      assert.equal(isValidConversationId(`${convUuid}\0`), false);
      assert.equal(isValidConversationId('short'), false);
      assert.equal(isValidConversationId('v1/realm/actor/leaf/extra'), false);
      assert.equal(isValidConversationId(null), false);
      assert.equal(isValidConversationId(undefined), false);
      assert.equal(isValidConversationId(12345), false);
    });
  });

  describe('resolveAppDataDir', () => {
    it('prefers ANTIGRAVITY_SIDECAR_APP_DATA_DIR over ANTIGRAVITY_EXECUTABLE_DATA_DIR', () => {
      const execDataDir = path.join(
        appDataDir,
        'sidecar_data',
        'agy-review-board',
        'review',
        'data',
      );
      fs.mkdirSync(execDataDir, { recursive: true });
      const resolved = resolveAppDataDir({
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: altAppDataDir,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      });
      assert.equal(resolved, path.resolve(altAppDataDir));
    });

    it('walks up ANTIGRAVITY_EXECUTABLE_DATA_DIR to find sidecar_data parent with brain/', () => {
      const execDataDir = path.join(
        appDataDir,
        'sidecar_data',
        'agy-review-board',
        'review',
        'data',
      );
      fs.mkdirSync(execDataDir, { recursive: true });
      const resolved = resolveAppDataDir({
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
      });
      assert.equal(resolved, path.resolve(appDataDir));
    });

    it('rejects relative or malformed paths and missing brain/', () => {
      assert.equal(resolveAppDataDir({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'relative/path' }), null);
      assert.equal(
        resolveAppDataDir({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: `${appDataDir}\0bad` }),
        null,
      );
      assert.equal(
        resolveAppDataDir({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: `${appDataDir},${altAppDataDir}` }),
        null,
      );
      assert.equal(
        resolveAppDataDir({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: `${appDataDir};${altAppDataDir}` }),
        null,
      );
      assert.equal(resolveAppDataDir({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: outsideDir }), null);
      assert.equal(resolveAppDataDir({}), null);
    });
  });

  describe('resolveDataDir', () => {
    it('follows precedence: options.dataDir > AGY_REVIEW_BOARD_DATA_DIR > ANTIGRAVITY_EXECUTABLE_DATA_DIR > default sidecar_data path', () => {
      const optDir = path.join(tmpRoot, 'opt-data');
      const overrideDir = path.join(tmpRoot, 'override-data');
      const execDir = path.join(tmpRoot, 'exec-data');

      assert.equal(
        resolveDataDir(
          {
            AGY_REVIEW_BOARD_DATA_DIR: overrideDir,
            ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDir,
          },
          { dataDir: optDir },
        ),
        path.resolve(optDir),
      );
      assert.equal(
        resolveDataDir({
          AGY_REVIEW_BOARD_DATA_DIR: overrideDir,
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDir,
        }),
        path.resolve(overrideDir),
      );
      assert.equal(
        resolveDataDir({
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDir,
        }),
        path.resolve(execDir),
      );
      assert.equal(
        resolveDataDir({
          AGY_REVIEW_BOARD_DATA_DIR: '',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: `${execDir}\0bad`,
        }),
        path.join(
          os.homedir(),
          '.gemini',
          'antigravity',
          'sidecar_data',
          'agy-review-board',
          'review',
          'data',
        ),
      );
    });
  });

  describe('workspaceUriToPath', () => {
    it('decodes file:// URIs including percent-encoded spaces', () => {
      assert.equal(workspaceUriToPath('file:///path/with%20space'), '/path/with space');
      assert.equal(workspaceUriToPath(workspaceDir), path.resolve(workspaceDir));
    });

    it('rejects non-file schemes, relative strings, and invalid values', () => {
      assert.equal(workspaceUriToPath('http://example.com/repo'), null);
      assert.equal(workspaceUriToPath('https://example.com/repo'), null);
      assert.equal(workspaceUriToPath('relative/repo'), null);
      assert.equal(workspaceUriToPath('file://not-valid\0'), null);
      assert.equal(workspaceUriToPath(''), null);
      assert.equal(workspaceUriToPath(null), null);
    });
  });

  describe('normalizeRepoKey', () => {
    it('produces deterministic, collision-free keys for feat/a-b vs feat-a/b', () => {
      const k1 = normalizeRepoKey(workspaceDir, 'feat/a-b');
      const k2 = normalizeRepoKey(workspaceDir, 'feat-a/b');
      const k1Repeat = normalizeRepoKey(workspaceDir, 'feat/a-b');

      assert.match(k1.repoHash, /^[0-9a-f]{12}$/);
      assert.equal(k1.repoHash, k2.repoHash);
      assert.equal(k1.key, k1Repeat.key);
      assert.notEqual(k1.branchSlug, k2.branchSlug);
      assert.notEqual(k1.key, k2.key);
      assert.match(k1.branchSlug, /^[a-z0-9._-]+$/);
      assert.match(k2.branchSlug, /^[a-z0-9._-]+$/);
    });

    it('falls back gracefully for a non-existent repo path', () => {
      const k = normalizeRepoKey(path.join(tmpRoot, 'non-existent-repo'), 'main');
      assert.match(k.repoHash, /^[0-9a-f]{12}$/);
      assert.ok(k.key.includes(k.repoHash));
    });
  });

  describe('resolveBrainFile', () => {
    it('resolves valid files inside brain/<conversationId>', () => {
      const p = resolveBrainFile(appDataDir, convUuid, 'implementation_plan.md');
      assert.equal(p, fs.realpathSync(path.join(brainConvDir, 'implementation_plan.md')));
    });

    it('allows non-existent relative files strictly inside brain/<conversationId>', () => {
      const p = resolveBrainFile(appDataDir, convUuid, 'walkthrough.md');
      assert.equal(p, path.join(fs.realpathSync(brainConvDir), 'walkthrough.md'));
    });

    it('rejects invalid conversationId, .. traversal, absolute paths, and symlink escapes with EACCES_PATH', () => {
      for (const bad of [
        () => resolveBrainFile(appDataDir, '../outside', 'secret.txt'),
        () => resolveBrainFile(appDataDir, convUuid, '../other.md'),
        () => resolveBrainFile(appDataDir, convUuid, '../../outside/secret.txt'),
        () => resolveBrainFile(appDataDir, convUuid, path.join(outsideDir, 'secret.txt')),
        () => resolveBrainFile(appDataDir, convUuid, 'escape-brain.md'),
      ]) {
        assert.throws(bad, (err) => err && err.code === 'EACCES_PATH');
      }
    });
  });

  describe('createPathGuard', () => {
    it('allows paths inside scoped roots and enforces scope boundaries', () => {
      const guard = createPathGuard({
        workspaceRoots: [workspaceDir],
        appDataDir,
        conversationId: convUuid,
        worktreeRoots: [worktreeDir],
      });

      const realWsFile = fs.realpathSync(path.join(workspaceDir, 'src', 'index.js'));
      assert.equal(
        guard.assertAllowedPath(path.join(workspaceDir, 'src', 'index.js'), 'workspace'),
        realWsFile,
      );
      assert.equal(
        guard.assertAllowedPath(path.join(workspaceDir, 'src', 'new-file.js'), 'workspace'),
        path.join(fs.realpathSync(workspaceDir), 'src', 'new-file.js'),
      );

      const realBrainFile = fs.realpathSync(path.join(brainConvDir, 'implementation_plan.md'));
      assert.equal(
        guard.assertAllowedPath(path.join(brainConvDir, 'implementation_plan.md'), 'brain'),
        realBrainFile,
      );
      assert.equal(guard.resolveBrainFile('implementation_plan.md'), realBrainFile);

      const realWtFile = fs.realpathSync(path.join(worktreeDir, 'wt.txt'));
      assert.equal(
        guard.assertAllowedPath(path.join(worktreeDir, 'wt.txt'), 'worktree'),
        realWtFile,
      );
      assert.equal(guard.assertAllowedPath(path.join(worktreeDir, 'wt.txt'), 'any'), realWtFile);

      // Cross-scope rejection
      assert.throws(
        () => guard.assertAllowedPath(path.join(worktreeDir, 'wt.txt'), 'workspace'),
        (err) => err && err.code === 'EACCES_PATH',
      );
      assert.throws(
        () =>
          guard.assertAllowedPath(path.join(brainConvDir, 'implementation_plan.md'), 'workspace'),
        (err) => err && err.code === 'EACCES_PATH',
      );
    });

    it('rejects .. traversal and symlink escapes with EACCES_PATH', () => {
      const guard = createPathGuard({
        workspaceRoots: [workspaceDir],
        appDataDir,
        conversationId: convUuid,
        worktreeRoots: [worktreeDir],
      });

      for (const target of [
        path.join(workspaceDir, '..', 'outside', 'secret.txt'),
        path.join(workspaceDir, 'escape-link.txt'),
        path.join(workspaceDir, 'escape-dir', 'new-secret.txt'),
        path.join(workspaceDir, 'broken-escape.txt'),
        path.join(workspaceDir, 'linkdir', 'broken'),
        path.join(outsideDir, 'secret.txt'),
      ]) {
        assert.throws(
          () => guard.assertAllowedPath(target, 'any'),
          (err) => err && err.code === 'EACCES_PATH',
        );
      }
    });

    it('handles ENOTDIR when a path traverses a regular file while still rejecting symlink escapes', () => {
      const guard = createPathGuard({
        workspaceRoots: [workspaceDir],
        appDataDir,
        conversationId: convUuid,
        worktreeRoots: [worktreeDir],
      });

      const regularFile = path.join(workspaceDir, 'regular-not-dir');
      fs.writeFileSync(regularFile, 'plain file\n');
      try {
        const expected = path.join(fs.realpathSync(workspaceDir), 'regular-not-dir', 'img.png');
        assert.equal(
          guard.assertAllowedPath(
            path.join(workspaceDir, 'regular-not-dir', 'img.png'),
            'workspace',
          ),
          expected,
        );
        assert.throws(
          () =>
            guard.assertAllowedPath(path.join(workspaceDir, 'escape-dir', 'img.png'), 'workspace'),
          (err) => err && err.code === 'EACCES_PATH',
        );
      } finally {
        fs.rmSync(regularFile, { force: true });
      }
    });
  });

  describe('shared filesystem and abort helpers', () => {
    it('makePathAccessError creates an Error with EACCES_PATH code', () => {
      const err = makePathAccessError('access denied');
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'access denied');
      assert.equal(err.code, 'EACCES_PATH');
    });

    it('fileStatKey returns a stat signature for files, missing for ENOENT, and null for directories', () => {
      const target = path.join(workspaceDir, 'src', 'index.js');
      const key = fileStatKey(target);
      assert.match(key, /^\d+:\d+:\d+$/);
      assert.equal(fileStatKey(path.join(workspaceDir, 'does-not-exist.js')), 'missing');
      assert.equal(fileStatKey(workspaceDir), null);
    });

    it('makeAbortError preserves Error signal.reason and falls back to default AbortError', () => {
      const customErr = new Error('custom reason');
      const ctrlWithErr = new AbortController();
      ctrlWithErr.abort(customErr);
      assert.equal(makeAbortError(ctrlWithErr.signal), customErr);

      const ctrlWithString = new AbortController();
      ctrlWithString.abort('plain string reason');
      const fallbackFromString = makeAbortError(ctrlWithString.signal);
      assert.ok(fallbackFromString instanceof Error);
      assert.equal(fallbackFromString.name, 'AbortError');
      assert.equal(fallbackFromString.code, 'ABORT_ERR');
      assert.equal(fallbackFromString.message, 'The operation was aborted');

      const fallbackFromMissing = makeAbortError(undefined);
      assert.ok(fallbackFromMissing instanceof Error);
      assert.equal(fallbackFromMissing.name, 'AbortError');
      assert.equal(fallbackFromMissing.code, 'ABORT_ERR');
      assert.equal(fallbackFromMissing.message, 'The operation was aborted');
    });
  });
});
