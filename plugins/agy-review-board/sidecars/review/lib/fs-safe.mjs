import fs from 'node:fs';

const READ_CHUNK_BYTES = 64 * 1024;

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Reads an open FileHandle in bounded chunks (up to 64 KiB per refill) until EOF
 * or `maxBytes + 1` bytes have been read.
 *
 * @param {import('node:fs/promises').FileHandle} fh
 * @param {number} expectedSize
 * @param {number} maxBytes
 * @returns {Promise<
 *   | { status: 'ok', buffer: Buffer, byteLength: number }
 *   | { status: 'too_large', byteLength: number, maxBytes: number }
 * >}
 */
export async function readFileHandleBounded(fh, expectedSize, maxBytes) {
  const cap = maxBytes + 1;
  const initialHint = Number.isFinite(expectedSize) && expectedSize > 0 ? expectedSize : 0;
  let totalRead = 0;
  const chunks = [];
  let buf = Buffer.allocUnsafe(Math.min(cap, Math.max(initialHint + 1, 1)));

  while (totalRead < cap) {
    const remaining = cap - totalRead;
    if (buf.length < remaining && totalRead >= buf.length) {
      buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
    }
    const space = Math.min(buf.length, remaining);
    const { bytesRead } = await fh.read(buf, 0, space, null);
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    totalRead += bytesRead;
  }

  if (totalRead > maxBytes) {
    return { status: 'too_large', byteLength: totalRead, maxBytes };
  }
  const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
  return { status: 'ok', buffer, byteLength: buffer.length };
}

/**
 * Opens a regular file without following symlinks (`O_RDONLY | O_NOFOLLOW`),
 * verifies post-open `fh.stat()` regular-file and size guards, checks optional
 * `AbortSignal` checkpoints, invokes `reader(fh, stat)`, and guarantees `fh.close()`.
 *
 * @template T
 * @param {string} absPath
 * @param {{
 *   maxBytes?: number,
 *   lstat?: boolean,
 *   propagateOpenErrors?: boolean,
 *   signal?: AbortSignal,
 * }} [opts]
 * @param {(fh: import('node:fs/promises').FileHandle, stat: import('node:fs').Stats) => Promise<T>} reader
 * @returns {Promise<
 *   | T
 *   | { status: 'missing' }
 *   | { status: 'non_regular' }
 *   | { status: 'too_large', byteLength: number, maxBytes: number }
 * >}
 */
export async function withNoFollowRegularFile(absPath, opts, reader) {
  const { maxBytes, lstat: checkLstat = true, propagateOpenErrors = false, signal } = opts ?? {};

  if (signal?.aborted) {
    throw makeAbortError(signal);
  }

  if (checkLstat) {
    let lstat;
    try {
      lstat = await fs.promises.lstat(absPath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { status: 'missing' };
      }
      throw err;
    }

    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    if (!lstat.isFile()) {
      return { status: 'non_regular' };
    }
    if (typeof maxBytes === 'number' && lstat.size > maxBytes) {
      return { status: 'too_large', byteLength: lstat.size, maxBytes };
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fh;
  try {
    fh = await fs.promises.open(absPath, openFlags);
  } catch (err) {
    if (propagateOpenErrors) {
      throw err;
    }
    if (err?.code === 'ELOOP' || err?.code === 'EISDIR') {
      return { status: 'non_regular' };
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { status: 'missing' };
    }
    throw err;
  }

  try {
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    const st = await fh.stat();
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    if (!st.isFile()) {
      return { status: 'non_regular' };
    }
    if (typeof maxBytes === 'number' && st.size > maxBytes) {
      return { status: 'too_large', byteLength: st.size, maxBytes };
    }
    return await reader(fh, st);
  } finally {
    await fh.close();
  }
}
