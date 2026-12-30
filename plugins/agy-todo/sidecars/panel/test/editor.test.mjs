import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { ValidationError } from '../store.mjs';
import {
  clearEditorResolutionCache,
  openFileInEditor,
  resolveEditorInvocationAsync,
  splitCommandArgs,
} from '../editor.mjs';

test('1. splitCommandArgs parses quoted and unquoted tokens without shell interpolation', () => {
  assert.deepEqual(splitCommandArgs('subl -n'), ['subl', '-n']);
  assert.deepEqual(
    splitCommandArgs('"/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl" --wait'),
    ['/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl', '--wait'],
  );
  assert.deepEqual(splitCommandArgs("'/Applications/My Editor/bin/ed' --flag='a b'"), [
    '/Applications/My Editor/bin/ed',
    '--flag=a b',
  ]);
  assert.deepEqual(splitCommandArgs('my\\ editor --wait'), ['my editor', '--wait']);

  for (const bad of [
    '',
    '   ',
    null,
    undefined,
    'subl "unclosed',
    "subl 'unclosed",
    'trailing\\',
  ]) {
    assert.throws(
      () => splitCommandArgs(bad),
      (err) => err instanceof ValidationError,
      `Expected ValidationError for: ${JSON.stringify(bad)}`,
    );
  }
});

test('2. resolveEditorInvocationAsync prefers macOS CLI paths and falls back to open -a when missing', async () => {
  const filePath = '/tmp/plan.md';

  // CLI binary found in PATH via whichFn
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, {
      editor: 'code',
      platform: 'darwin',
      whichFn: (bin) => (bin === 'code' ? '/usr/local/bin/code' : null),
      existsFn: () => false,
    }),
    { command: '/usr/local/bin/code', args: [filePath] },
  );

  // CLI binary found in standard macOS app bundle path
  const sublBundle = '/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl';
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, {
      editor: 'subl',
      platform: 'darwin',
      whichFn: () => null,
      existsFn: (p) => p === sublBundle,
    }),
    { command: sublBundle, args: [filePath] },
  );

  // Homebrew path fallback on darwin when whichFn returns null
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, {
      editor: 'agy',
      platform: 'darwin',
      whichFn: () => null,
      existsFn: (p) => p === '/opt/homebrew/bin/agy',
    }),
    { command: '/opt/homebrew/bin/agy', args: [filePath] },
  );

  // Neither PATH nor bundle CLI exists -> fall back to `open -a` on darwin
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, {
      editor: 'subl',
      platform: 'darwin',
      whichFn: () => null,
      existsFn: () => false,
    }),
    { command: 'open', args: ['-a', 'Sublime Text', filePath] },
  );
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, {
      editor: 'code',
      platform: 'darwin',
      whichFn: () => null,
      existsFn: () => false,
    }),
    { command: 'open', args: ['-a', 'Visual Studio Code', filePath] },
  );
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, {
      editor: 'cursor',
      platform: 'darwin',
      whichFn: () => null,
      existsFn: () => false,
    }),
    { command: 'open', args: ['-a', 'Cursor', filePath] },
  );
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, {
      editor: 'agy',
      platform: 'darwin',
      whichFn: () => null,
      existsFn: () => false,
    }),
    { command: 'open', args: ['-a', 'Antigravity', filePath] },
  );

  // System default on darwin, linux, win32
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, { editor: 'system', platform: 'darwin' }),
    {
      command: 'open',
      args: [filePath],
    },
  );
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, { editor: 'system', platform: 'linux' }),
    {
      command: 'xdg-open',
      args: [filePath],
    },
  );
  assert.deepEqual(
    await resolveEditorInvocationAsync(filePath, { editor: 'system', platform: 'win32' }),
    {
      command: 'explorer.exe',
      args: [filePath],
    },
  );
  const winSpecialPath = 'C:\\Users\\Demo User\\notes&100%done.txt';
  assert.deepEqual(
    await resolveEditorInvocationAsync(winSpecialPath, { editor: 'system', platform: 'win32' }),
    {
      command: 'explorer.exe',
      args: [winSpecialPath],
    },
  );

  // Non-macOS without CLI throws ValidationError
  await assert.rejects(
    () =>
      resolveEditorInvocationAsync(filePath, {
        editor: 'subl',
        platform: 'linux',
        whichFn: () => null,
        existsFn: () => false,
      }),
    (err) => err instanceof ValidationError,
  );

  // Unsupported editor or missing filePath throws ValidationError
  await assert.rejects(
    () => resolveEditorInvocationAsync(filePath, { editor: 'vim-unknown' }),
    (err) => err instanceof ValidationError,
  );
  await assert.rejects(
    () => resolveEditorInvocationAsync('   ', { editor: 'system' }),
    (err) => err instanceof ValidationError,
  );
});

test('3. openFileInEditor spawns resolved command detached without shell and handles spawn errors', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-todo-ed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'notes.md');
  writeFileSync(target, '# hi\n', 'utf8');

  const spawned = [];
  let unrefCalled = false;
  const fakeSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return {
      unref() {
        unrefCalled = true;
      },
      once() {},
      removeListener() {},
    };
  };

  const res = await openFileInEditor(target, {
    editor: 'custom',
    customCommand: '"/usr/local/bin/my editor" --reuse-window',
    spawnFn: fakeSpawn,
  });

  assert.equal(res.ok, true);
  assert.equal(res.editor, 'custom');
  assert.equal(res.command, '/usr/local/bin/my editor');
  assert.deepEqual(res.args, ['--reuse-window', target]);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, '/usr/local/bin/my editor');
  assert.deepEqual(spawned[0].args, ['--reuse-window', target]);
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.stdio, 'ignore');
  assert.equal(spawned[0].opts.shell, undefined);
  assert.equal(unrefCalled, true);

  // Immediate ENOENT error on child rejects cleanly
  const failingSpawn = () => {
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => {
      const err = new Error('spawn ENOENT');
      err.code = 'ENOENT';
      child.emit('error', err);
    });
    return child;
  };

  await assert.rejects(
    () =>
      openFileInEditor(target, {
        editor: 'custom',
        customCommand: 'nonexistent-editor',
        spawnFn: failingSpawn,
      }),
    (err) => err instanceof ValidationError && /ENOENT|nonexistent-editor/i.test(err.message),
  );
});

test('4. resolveEditorInvocationAsync caches PATH lookups by key, bypasses cache for injected probes, and openFileInEditor evicts+retries once on ENOENT', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-todo-ed-cache-'));
  const origPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = origPath;
    clearEditorResolutionCache();
    rmSync(root, { recursive: true, force: true });
  });

  const dir1 = join(root, 'bin1');
  const dir2 = join(root, 'bin2');
  mkdirSync(dir1, { recursive: true });
  mkdirSync(dir2, { recursive: true });

  const bin1 = join(dir1, 'code');
  const bin2 = join(dir2, 'code');
  writeFileSync(bin1, '#!/bin/sh\nexit 0\n', 'utf8');
  writeFileSync(bin2, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(bin1, 0o755);
  chmodSync(bin2, 0o755);

  const target = join(root, 'notes.md');
  writeFileSync(target, '# hello\n', 'utf8');

  clearEditorResolutionCache();
  process.env.PATH = `${dir1}${delimiter}${dir2}`;

  // First async lookup resolves bin1 and populates cache
  const first = await resolveEditorInvocationAsync(target, { editor: 'code', platform: 'linux' });
  assert.deepEqual(first, { command: bin1, args: [target] });

  // Custom whichFn bypasses the cache completely
  let customCalls = 0;
  const bypassed = await resolveEditorInvocationAsync(target, {
    editor: 'code',
    platform: 'linux',
    whichFn: () => {
      customCalls += 1;
      return '/custom/bin/code';
    },
  });
  assert.equal(customCalls, 1);
  assert.deepEqual(bypassed, { command: '/custom/bin/code', args: [target] });

  // Remove bin1 from disk: cached lookup still returns bin1 until invalidated
  rmSync(bin1, { force: true });
  const fromCache = await resolveEditorInvocationAsync(target, {
    editor: 'code',
    platform: 'linux',
  });
  assert.deepEqual(fromCache, { command: bin1, args: [target] });

  // Changing PATH changes the cache key and resolves bin2 immediately
  process.env.PATH = `${dir2}`;
  const afterPathChange = await resolveEditorInvocationAsync(target, {
    editor: 'code',
    platform: 'linux',
  });
  assert.deepEqual(afterPathChange, { command: bin2, args: [target] });

  // Restore original PATH (where bin1 is still cached) and verify openFileInEditor
  // evicts the stale cache entry on ENOENT and retries once with bin2
  process.env.PATH = `${dir1}${delimiter}${dir2}`;
  const spawnAttempts = [];
  const recoverSpawn = (cmd, args) => {
    spawnAttempts.push({ cmd, args });
    if (cmd === bin1) {
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => {
        const err = new Error(`spawn ${cmd} ENOENT`);
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    }
    return {
      unref() {},
      once() {},
      removeListener() {},
    };
  };

  const recovered = await openFileInEditor(target, {
    editor: 'code',
    platform: 'linux',
    spawnFn: recoverSpawn,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.command, bin2);
  assert.deepEqual(recovered.args, [target]);
  assert.deepEqual(
    spawnAttempts.map((a) => a.cmd),
    [bin1, bin2],
  );

  // Subsequent lookup uses newly cached bin2 without retrying
  const next = await resolveEditorInvocationAsync(target, { editor: 'code', platform: 'linux' });
  assert.deepEqual(next, { command: bin2, args: [target] });
});
