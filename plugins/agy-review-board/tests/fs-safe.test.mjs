import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { readFileHandleBounded, withNoFollowRegularFile } from '../sidecars/review/lib/fs-safe.mjs';

describe('fs-safe.mjs', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fs-safe-test-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('has zero imports from git.mjs or turns.mjs', () => {
    const src = fs.readFileSync(
      new URL('../sidecars/review/lib/fs-safe.mjs', import.meta.url),
      'utf8',
    );
    assert.equal(/\bfrom\s+['"][^'"]*(git|turns)\.mjs['"]/.test(src), false);
  });

  describe('readFileHandleBounded', () => {
    it('reads empty, small, exact-boundary, and multi-chunk (>64 KiB) files', async () => {
      const emptyPath = path.join(tmpDir, 'empty.bin');
      fs.writeFileSync(emptyPath, Buffer.alloc(0));
      const emptyFh = await fs.promises.open(emptyPath, fs.constants.O_RDONLY);
      try {
        const res = await readFileHandleBounded(emptyFh, 0, 0);
        assert.equal(res.status, 'ok');
        assert.equal(res.byteLength, 0);
        assert.equal(res.buffer.length, 0);
      } finally {
        await emptyFh.close();
      }

      const largePayload = Buffer.alloc(150 * 1024, 0x61);
      largePayload[0] = 0x42;
      largePayload[largePayload.length - 1] = 0x5a;
      const largePath = path.join(tmpDir, 'large.bin');
      fs.writeFileSync(largePath, largePayload);

      // Even with expectedSize = 0 (simulating a file growing after stat), reads all chunks up to exact maxBytes
      const exactFh = await fs.promises.open(largePath, fs.constants.O_RDONLY);
      try {
        const res = await readFileHandleBounded(exactFh, 0, largePayload.length);
        assert.equal(res.status, 'ok');
        assert.equal(res.byteLength, largePayload.length);
        assert.ok(res.buffer.equals(largePayload));
      } finally {
        await exactFh.close();
      }

      // 1 byte over maxBytes returns too_large with byteLength = maxBytes + 1
      const overFh = await fs.promises.open(largePath, fs.constants.O_RDONLY);
      try {
        const maxBytes = 70 * 1024;
        const res = await readFileHandleBounded(overFh, largePayload.length, maxBytes);
        assert.deepEqual(res, {
          status: 'too_large',
          byteLength: maxBytes + 1,
          maxBytes,
        });
      } finally {
        await overFh.close();
      }
    });
  });

  describe('withNoFollowRegularFile', () => {
    it('rejects symlinks via lstat and via O_NOFOLLOW when lstat is disabled', async () => {
      const targetPath = path.join(tmpDir, 'target.txt');
      const linkPath = path.join(tmpDir, 'link.txt');
      fs.writeFileSync(targetPath, 'secret\n');
      fs.symlinkSync(targetPath, linkPath);

      const withLstat = await withNoFollowRegularFile(linkPath, { maxBytes: 1024 }, async () => {
        throw new Error('reader must not run on symlink');
      });
      assert.deepEqual(withLstat, { status: 'non_regular' });

      const withoutLstat = await withNoFollowRegularFile(
        linkPath,
        { maxBytes: 1024, lstat: false },
        async () => {
          throw new Error('reader must not run on symlink');
        },
      );
      assert.deepEqual(withoutLstat, { status: 'non_regular' });

      await assert.rejects(
        () =>
          withNoFollowRegularFile(
            linkPath,
            { maxBytes: 1024, lstat: false, propagateOpenErrors: true },
            async () => ({ status: 'ok' }),
          ),
        (err) => err?.code === 'ELOOP',
      );
    });

    it('maps directories (including EISDIR when lstat is disabled) to non_regular', async () => {
      const subDir = path.join(tmpDir, 'subdir');
      fs.mkdirSync(subDir, { recursive: true });

      const withLstat = await withNoFollowRegularFile(subDir, { maxBytes: 1024 }, async () => {
        throw new Error('reader must not run on directory');
      });
      assert.deepEqual(withLstat, { status: 'non_regular' });

      const withoutLstat = await withNoFollowRegularFile(
        subDir,
        { maxBytes: 1024, lstat: false },
        async () => {
          throw new Error('reader must not run on directory');
        },
      );
      assert.deepEqual(withoutLstat, { status: 'non_regular' });
    });

    it('maps ENOENT/ENOTDIR to missing by default and propagates when propagateOpenErrors is true', async () => {
      const missingPath = path.join(tmpDir, 'does-not-exist.txt');
      const filePath = path.join(tmpDir, 'regular.txt');
      fs.writeFileSync(filePath, 'hello');
      const notDirPath = path.join(filePath, 'child');

      assert.deepEqual(
        await withNoFollowRegularFile(missingPath, { maxBytes: 1024 }, async () => ({})),
        { status: 'missing' },
      );
      assert.deepEqual(
        await withNoFollowRegularFile(notDirPath, { maxBytes: 1024 }, async () => ({})),
        { status: 'missing' },
      );

      await assert.rejects(
        () =>
          withNoFollowRegularFile(
            missingPath,
            { maxBytes: 1024, lstat: false, propagateOpenErrors: true },
            async () => ({}),
          ),
        (err) => err?.code === 'ENOENT',
      );
      await assert.rejects(
        () =>
          withNoFollowRegularFile(
            notDirPath,
            { maxBytes: 1024, lstat: false, propagateOpenErrors: true },
            async () => ({}),
          ),
        (err) => err?.code === 'ENOTDIR',
      );
    });

    it('enforces maxBytes size cap both before and after open', async () => {
      const filePath = path.join(tmpDir, 'oversized.txt');
      fs.writeFileSync(filePath, '0123456789');

      assert.deepEqual(
        await withNoFollowRegularFile(filePath, { maxBytes: 5 }, async () => {
          throw new Error('reader must not run on oversized file');
        }),
        { status: 'too_large', byteLength: 10, maxBytes: 5 },
      );

      assert.deepEqual(
        await withNoFollowRegularFile(filePath, { maxBytes: 5, lstat: false }, async () => {
          throw new Error('reader must not run on oversized file');
        }),
        { status: 'too_large', byteLength: 10, maxBytes: 5 },
      );
    });

    it('honors AbortSignal and always closes FileHandle on reader error', async () => {
      const filePath = path.join(tmpDir, 'abort-check.txt');
      fs.writeFileSync(filePath, 'content');

      const aborted = new AbortController();
      aborted.abort();
      await assert.rejects(
        () =>
          withNoFollowRegularFile(
            filePath,
            { maxBytes: 1024, signal: aborted.signal },
            async () => ({}),
          ),
        (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
      );

      let capturedFh = null;
      await assert.rejects(
        () =>
          withNoFollowRegularFile(filePath, { maxBytes: 1024 }, async (fh) => {
            capturedFh = fh;
            throw new Error('boom');
          }),
        /boom/,
      );
      assert.ok(capturedFh);
      // Reading from a closed FileHandle throws EBADF / ERR_INVALID_STATE
      await assert.rejects(() => capturedFh.stat());
    });
  });
});
