import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createTestSandbox, writeProjectJson } from './helpers.mjs';
import {
  fileUriToPath,
  pathToFileUri,
  tryRealpath,
  resolveRealOrResolved,
  isPathContained,
  assertSafeContainedPath,
  isPathContainedAsync,
  assertSafeContainedPathAsync,
} from '../src/core/paths.mjs';
import { inspectWorktree } from '../src/core/git-worktree.mjs';
import { computeConversationDiskBytes } from '../src/core/conversations-store.mjs';
import { deleteConversationFiles } from '../src/core/conversations-purge.mjs';
import { cleanupCruft, deleteEnvironment, pruneOrphans } from '../src/core/operations.mjs';
import {
  listUserProjects,
  listAllReferencedWorktreePaths,
  atomicUpdateProjectEnvironments,
} from '../src/core/projects-store.mjs';

test('assertSafeContainedPath allows nested path and rejects traversal, root itself, and symlink escape', async () => {
  const sb = await createTestSandbox();
  try {
    const inside = path.join(sb.worktreesDir, 'repo', 'env1');
    await fs.mkdir(inside, { recursive: true });
    assert.equal(isPathContained(inside, sb.worktreesDir), true);
    assert.throws(() => assertSafeContainedPath(sb.worktreesDir, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });
    assert.throws(
      () => assertSafeContainedPath(path.join(sb.worktreesDir, '..', 'repos'), sb.worktreesDir),
      { code: 'PATH_OUTSIDE_ROOT' },
    );

    const outside = path.join(sb.rootDir, 'outside-secret');
    await fs.mkdir(outside, { recursive: true });
    const escapeLink = path.join(sb.worktreesDir, 'escape-link');
    await fs.symlink(outside, escapeLink);
    assert.equal(isPathContained(escapeLink, sb.worktreesDir), false);
    assert.throws(() => assertSafeContainedPath(escapeLink, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });
  } finally {
    await sb.cleanup();
  }
});

test('listUserProjects excludes sidecar, default-cli-project, outside-of-project, and .bak files; parses multi-repo & non-git resources', async () => {
  const sb = await createTestSandbox();
  try {
    await writeProjectJson(sb.projectsDir, 'default-cli-project.json', {
      id: 'default-cli-project',
      name: 'CLI Project',
    });
    await writeProjectJson(sb.projectsDir, 'outside-of-project.json', {
      id: 'outside-of-project',
      name: 'Outside',
    });
    await writeProjectJson(sb.projectsDir, 'sidecar-1.json', {
      id: 'sidecar-1',
      name: 'Todo',
      sidecar: { sidecarId: 'agy-todo/panel' },
    });
    await fs.writeFile(path.join(sb.projectsDir, 'abc.json.bak.1788357560'), '{}');
    await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'poc-hosting',
      settings: { sandboxMode: 'strict' },
      projectResources: {
        resources: [
          { gitFolder: { folderUri: pathToFileUri('/tmp/repo-a'), defaultBranch: 'main' } },
          { folderUri: pathToFileUri('/tmp/local-b') },
        ],
      },
      environments: {
        environments: [
          {
            id: 'e1',
            name: 'feat_x',
            resources: {
              resources: [
                { folderUri: pathToFileUri('/tmp/wt-a') },
                { folderUri: pathToFileUri('/tmp/wt-b') },
              ],
            },
          },
        ],
      },
    });

    const projects = await listUserProjects(sb.projectsDir);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].id, 'p1');
    assert.equal(projects[0].projectResources.length, 2);
    assert.equal(projects[0].projectResources[0].type, 'git');
    assert.equal(projects[0].projectResources[0].defaultBranch, 'main');
    assert.equal(projects[0].projectResources[1].type, 'folder');
    assert.equal(projects[0].environments[0].folderUris.length, 2);
    assert.equal(fileUriToPath(projects[0].environments[0].folderUris[0]), '/tmp/wt-a');
  } finally {
    await sb.cleanup();
  }
});

test('atomicUpdateProjectEnvironments preserves unmanaged fields, updates updatedAt, and rejects on mtime conflict', async () => {
  const sb = await createTestSandbox();
  try {
    const { filePath, mtimeMs } = await writeProjectJson(sb.projectsDir, 'p1.json', {
      id: 'p1',
      name: 'pulse',
      isWorkspaceOnly: false,
      settings: { permissionPreset: 'strict' },
      permissionGrants: { v2Migrated: true },
      environments: { environments: [{ id: 'e1', name: 'env1', resources: { resources: [] } }] },
    });

    const res = await atomicUpdateProjectEnvironments(filePath, mtimeMs, () => []);
    assert.equal(res.updated, true);
    const saved = JSON.parse(await fs.readFile(filePath, 'utf8'));
    assert.deepEqual(saved.settings, { permissionPreset: 'strict' });
    assert.deepEqual(saved.permissionGrants, { v2Migrated: true });
    assert.deepEqual(saved.environments.environments, []);
    assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T/);

    // Stale mtimeMs must fail with MTIME_CONFLICT
    await assert.rejects(
      () => atomicUpdateProjectEnvironments(filePath, mtimeMs - 5000, () => []),
      { code: 'MTIME_CONFLICT' },
    );
  } finally {
    await sb.cleanup();
  }
});

test('listUserProjects skips corrupt JSON and dangling symlinks; listAllReferencedWorktreePaths includes internal projects; NaN mtimeMs throws MTIME_CONFLICT', async () => {
  const sb = await createTestSandbox();
  try {
    await fs.writeFile(path.join(sb.projectsDir, 'corrupt.json'), '{bad');
    await fs.symlink(
      path.join(sb.projectsDir, 'does-not-exist.json'),
      path.join(sb.projectsDir, 'dangling.json'),
    );
    const sidecarWt = path.join(sb.worktreesDir, 'sidecar-repo', 'env_sc');
    await fs.mkdir(sidecarWt, { recursive: true });
    await writeProjectJson(sb.projectsDir, 'sidecar.json', {
      id: 'sc1',
      name: 'Sidecar',
      sidecar: { sidecarId: 'agy-todo/panel' },
      environments: {
        environments: [
          {
            id: 'e_sc',
            name: 'env_sc',
            resources: { resources: [{ folderUri: pathToFileUri(sidecarWt) }] },
          },
        ],
      },
    });
    const { filePath } = await writeProjectJson(sb.projectsDir, 'good.json', {
      id: 'g1',
      name: 'good',
      environments: { environments: [] },
    });

    const projects = await listUserProjects(sb.projectsDir);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].id, 'g1');

    const refs = await listAllReferencedWorktreePaths(sb.projectsDir);
    assert.equal(refs.has(await fs.realpath(sidecarWt)), true);

    await assert.rejects(() => atomicUpdateProjectEnvironments(filePath, NaN, (e) => e), {
      code: 'MTIME_CONFLICT',
    });
    await assert.rejects(() => atomicUpdateProjectEnvironments(filePath, undefined, (e) => e), {
      code: 'MTIME_CONFLICT',
    });
  } finally {
    await sb.cleanup();
  }
});

test('tryRealpath and resolveRealOrResolved resolve symlinks and handle missing/invalid paths distinctly', async () => {
  const sb = await createTestSandbox();
  try {
    const targetDir = path.join(sb.rootDir, 'real-dir');
    await fs.mkdir(targetDir, { recursive: true });
    const linkDir = path.join(sb.rootDir, 'link-dir');
    await fs.symlink(targetDir, linkDir);

    const expectedReal = await fs.realpath(targetDir);
    assert.equal(await tryRealpath(linkDir), expectedReal);
    assert.equal(await resolveRealOrResolved(linkDir), expectedReal);

    const missingPath = path.join(sb.rootDir, 'does-not-exist', '..', 'missing-leaf');
    assert.equal(await tryRealpath(missingPath), null);
    assert.equal(await resolveRealOrResolved(missingPath), path.resolve(missingPath));

    assert.equal(await tryRealpath(''), null);
    assert.equal(await tryRealpath(null), null);
    assert.equal(await tryRealpath(undefined), null);
    assert.equal(await tryRealpath(123), null);
  } finally {
    await sb.cleanup();
  }
});

test('sync and async containment helpers enforce identical security invariants and rootRealpath semantics', async () => {
  const sb = await createTestSandbox();
  try {
    const worktreesReal = await fs.realpath(sb.worktreesDir);

    // 1. Nested existing path
    const inside = path.join(sb.worktreesDir, 'repo', 'env1');
    await fs.mkdir(inside, { recursive: true });
    const insideReal = await fs.realpath(inside);

    assert.equal(isPathContained(inside, sb.worktreesDir), true);
    assert.equal(assertSafeContainedPath(inside, sb.worktreesDir), insideReal);
    assert.equal(await isPathContainedAsync(inside, sb.worktreesDir), true);
    assert.equal(await assertSafeContainedPathAsync(inside, sb.worktreesDir), insideReal);

    // 2. Root-self rejection
    assert.equal(isPathContained(sb.worktreesDir, sb.worktreesDir), false);
    assert.equal(await isPathContainedAsync(sb.worktreesDir, sb.worktreesDir), false);
    assert.throws(() => assertSafeContainedPath(sb.worktreesDir, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
      message: `Path is outside containment root: ${sb.worktreesDir}`,
    });
    await assert.rejects(() => assertSafeContainedPathAsync(sb.worktreesDir, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
      message: `Path is outside containment root: ${sb.worktreesDir}`,
    });

    // 3. Traversal rejection
    const traversal = path.join(sb.worktreesDir, '..', 'repos');
    assert.equal(isPathContained(traversal, sb.worktreesDir), false);
    assert.equal(await isPathContainedAsync(traversal, sb.worktreesDir), false);
    assert.throws(() => assertSafeContainedPath(traversal, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
      message: `Path is outside containment root: ${traversal}`,
    });
    await assert.rejects(() => assertSafeContainedPathAsync(traversal, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
      message: `Path is outside containment root: ${traversal}`,
    });

    // 4. Prefix-collision rejection (e.g. /worktrees-other)
    const siblingRoot = `${sb.worktreesDir}-other`;
    const siblingChild = path.join(siblingRoot, 'repo', 'env1');
    await fs.mkdir(siblingChild, { recursive: true });
    assert.equal(isPathContained(siblingChild, sb.worktreesDir), false);
    assert.equal(await isPathContainedAsync(siblingChild, sb.worktreesDir), false);
    assert.throws(() => assertSafeContainedPath(siblingChild, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });
    await assert.rejects(() => assertSafeContainedPathAsync(siblingChild, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });

    // 5. Symlink-escape rejection (both direct symlink and child beneath escaping symlink)
    const outside = path.join(sb.rootDir, 'outside-secret');
    await fs.mkdir(outside, { recursive: true });
    const escapeLink = path.join(sb.worktreesDir, 'escape-link');
    await fs.symlink(outside, escapeLink);
    const escapeNested = path.join(escapeLink, 'missing-child');

    assert.equal(isPathContained(escapeLink, sb.worktreesDir), false);
    assert.equal(await isPathContainedAsync(escapeLink, sb.worktreesDir), false);
    assert.equal(isPathContained(escapeNested, sb.worktreesDir), false);
    assert.equal(await isPathContainedAsync(escapeNested, sb.worktreesDir), false);
    await assert.rejects(() => assertSafeContainedPathAsync(escapeLink, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });
    await assert.rejects(() => assertSafeContainedPathAsync(escapeNested, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });

    // 6. Dangling-symlink rejection (never walk past a dangling symlink)
    const danglingLink = path.join(sb.worktreesDir, 'dangling-link');
    await fs.symlink(path.join(outside, 'does-not-exist'), danglingLink);
    const underDangling = path.join(danglingLink, 'leaf');

    assert.equal(isPathContained(danglingLink, sb.worktreesDir), false);
    assert.equal(await isPathContainedAsync(danglingLink, sb.worktreesDir), false);
    assert.equal(isPathContained(underDangling, sb.worktreesDir), false);
    assert.equal(await isPathContainedAsync(underDangling, sb.worktreesDir), false);
    assert.throws(() => assertSafeContainedPath(danglingLink, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });
    await assert.rejects(() => assertSafeContainedPathAsync(danglingLink, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });
    await assert.rejects(() => assertSafeContainedPathAsync(underDangling, sb.worktreesDir), {
      code: 'PATH_OUTSIDE_ROOT',
    });

    // 7. Missing-ancestor containment (deep non-existent leaf under existing contained dir)
    const missingLeaf = path.join(inside, 'future-a', 'future-b');
    const expectedMissingLeaf = path.join(insideReal, 'future-a', 'future-b');
    assert.equal(isPathContained(missingLeaf, sb.worktreesDir), true);
    assert.equal(assertSafeContainedPath(missingLeaf, sb.worktreesDir), expectedMissingLeaf);
    assert.equal(await isPathContainedAsync(missingLeaf, sb.worktreesDir), true);
    assert.equal(
      await assertSafeContainedPathAsync(missingLeaf, sb.worktreesDir),
      expectedMissingLeaf,
    );

    // 8. Missing root fails closed
    const missingRoot = path.join(sb.rootDir, 'missing-root');
    const underMissingRoot = path.join(missingRoot, 'child');
    assert.equal(isPathContained(underMissingRoot, missingRoot), false);
    assert.equal(await isPathContainedAsync(underMissingRoot, missingRoot), false);
    await assert.rejects(() => assertSafeContainedPathAsync(underMissingRoot, missingRoot), {
      code: 'PATH_OUTSIDE_ROOT',
    });

    // 9. Pre-resolved rootRealpath handling (valid, trailing slash, and null/empty fail-closed)
    assert.equal(isPathContained(inside, sb.worktreesDir, { rootRealpath: worktreesReal }), true);
    assert.equal(
      assertSafeContainedPath(inside, sb.worktreesDir, { rootRealpath: worktreesReal }),
      insideReal,
    );
    assert.equal(
      await isPathContainedAsync(inside, sb.worktreesDir, { rootRealpath: worktreesReal }),
      true,
    );
    assert.equal(
      await assertSafeContainedPathAsync(inside, sb.worktreesDir, {
        rootRealpath: `${worktreesReal}${path.sep}`,
      }),
      insideReal,
    );
    assert.equal(
      await isPathContainedAsync(sb.worktreesDir, sb.worktreesDir, { rootRealpath: worktreesReal }),
      false,
    );
    assert.equal(
      await isPathContainedAsync(siblingChild, sb.worktreesDir, { rootRealpath: worktreesReal }),
      false,
    );
    assert.equal(
      await isPathContainedAsync(inside, sb.worktreesDir, { rootRealpath: null }),
      false,
    );
    assert.equal(isPathContained(inside, sb.worktreesDir, { rootRealpath: '' }), false);
    await assert.rejects(
      () => assertSafeContainedPathAsync(inside, sb.worktreesDir, { rootRealpath: null }),
      { code: 'PATH_OUTSIDE_ROOT' },
    );
  } finally {
    await sb.cleanup();
  }
});

test('assertSafeContainedPath resolves targetPath once and async callers trigger zero realpathSync/lstatSync calls', async (t) => {
  const sb = await createTestSandbox();
  try {
    const worktreesReal = await fs.realpath(sb.worktreesDir);
    const wtDir = path.join(sb.worktreesDir, 'repo', 'env1');
    await fs.mkdir(wtDir, { recursive: true });

    // Verify sync assertSafeContainedPath resolves target only once when rootRealpath is supplied
    let realpathSyncCalls = 0;
    let lstatSyncCalls = 0;
    const origRealpathSync = fsSync.realpathSync;
    const origLstatSync = fsSync.lstatSync;
    t.after(() => {
      fsSync.realpathSync = origRealpathSync;
      fsSync.lstatSync = origLstatSync;
    });
    fsSync.realpathSync = function (...args) {
      realpathSyncCalls += 1;
      return origRealpathSync.apply(this, args);
    };
    fsSync.lstatSync = function (...args) {
      lstatSyncCalls += 1;
      return origLstatSync.apply(this, args);
    };

    assertSafeContainedPath(wtDir, sb.worktreesDir, { rootRealpath: worktreesReal });
    assert.equal(realpathSyncCalls, 1, 'sync assertSafeContainedPath should resolve target once');
    assert.equal(lstatSyncCalls, 0);

    // Verify async assertSafeContainedPathAsync resolves target only once when rootRealpath is supplied
    let realpathAsyncCalls = 0;
    const origRealpathAsync = fs.realpath;
    t.after(() => {
      fs.realpath = origRealpathAsync;
    });
    fs.realpath = function (...args) {
      realpathAsyncCalls += 1;
      return origRealpathAsync.apply(this, args);
    };

    await assertSafeContainedPathAsync(wtDir, sb.worktreesDir, { rootRealpath: worktreesReal });
    assert.equal(
      realpathAsyncCalls,
      1,
      'async assertSafeContainedPathAsync should resolve target once',
    );
    fs.realpath = origRealpathAsync;

    // Reset sync counters and exercise all migrated async workflows
    realpathSyncCalls = 0;
    lstatSyncCalls = 0;

    // 1. inspectWorktree
    const status = await inspectWorktree(wtDir, {
      worktreesDir: sb.worktreesDir,
      worktreesRootRealpath: worktreesReal,
    });
    assert.equal(status.inContainment, true);

    // 2. computeConversationDiskBytes & deleteConversationFiles
    const antigravityDir = path.dirname(sb.worktreesDir);
    const convId = 'conv-sync-regression';
    await fs.mkdir(path.join(antigravityDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(antigravityDir, 'annotations'), { recursive: true });
    await fs.mkdir(path.join(antigravityDir, 'brain', convId), { recursive: true });
    await fs.writeFile(path.join(antigravityDir, 'conversations', `${convId}.db`), 'data');
    await fs.writeFile(path.join(antigravityDir, 'brain', convId, 'note.md'), 'hello');
    await fs.writeFile(
      path.join(antigravityDir, 'annotations', `${convId}.pbtxt`),
      'archived: true\n',
    );

    const bytes = await computeConversationDiskBytes(antigravityDir, [convId]);
    assert.ok(bytes > 0);
    const delRes = await deleteConversationFiles(antigravityDir, [convId]);
    assert.equal(delRes.errors.length, 0);
    assert.ok(delRes.deletedPaths.length >= 3);

    // 3. cleanupCruft
    const backupFile = path.join(sb.projectsDir, 'p1.json.bak.1700000000');
    await fs.writeFile(backupFile, '{}');
    const emptyDir = path.join(sb.worktreesDir, 'empty-repo');
    await fs.mkdir(emptyDir, { recursive: true });
    const cruftRes = await cleanupCruft(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { backupPaths: [backupFile], emptyDirPaths: [emptyDir] },
    );
    assert.equal(cruftRes.errors.length, 0);
    assert.equal(cruftRes.deleted.length, 2);

    // 4. deleteEnvironment (non-git contained worktree with force: true)
    const envWt = path.join(sb.worktreesDir, 'repo', 'env-del');
    await fs.mkdir(envWt, { recursive: true });
    const { mtimeMs } = await writeProjectJson(sb.projectsDir, 'p-del.json', {
      id: 'p-del',
      name: 'del-test',
      environments: {
        environments: [
          {
            id: 'e-del',
            name: 'env-del',
            resources: { resources: [{ folderUri: pathToFileUri(envWt) }] },
          },
        ],
      },
    });
    const delEnvRes = await deleteEnvironment(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { projectId: 'p-del', envId: 'e-del', expectedMtimeMs: mtimeMs, force: true },
    );
    assert.equal(delEnvRes.ok, true);

    // 5. pruneOrphans (unreferenced non-git worktree with force: true)
    const orphanWt = path.join(sb.worktreesDir, 'repo', 'orphan-wt');
    await fs.mkdir(orphanWt, { recursive: true });
    const pruneRes = await pruneOrphans(
      { projectsDir: sb.projectsDir, worktreesDir: sb.worktreesDir },
      { mode: 'unreferenced-worktree', worktreePath: orphanWt, force: true },
    );
    assert.equal(pruneRes.ok, true);

    assert.equal(
      realpathSyncCalls,
      0,
      'expected zero fs.realpathSync calls across async workflows',
    );
    assert.equal(lstatSyncCalls, 0, 'expected zero fs.lstatSync calls across async workflows');
  } finally {
    await sb.cleanup();
  }
});
