import path from 'node:path';
import { sha256Prefix } from '@agy/plugin-utils';
import { parsePatchLines } from '../shared/patch-lines.mjs';
import { createPathGuard } from './env.mjs';
import { getFilePatchesBatch, readFileBlob } from './git.mjs';

export const MAX_CONTEXT_FILE_BYTES = 1024 * 1024;
export const BINARY_PROBE_BYTES = 8192;
const MAX_CONCURRENT_IO = 8;

export { parsePatchLines };

function makePathAccessError(message) {
  const err = new Error(message);
  err.code = 'EACCES_PATH';
  return err;
}

async function mapWithConcurrency(items, limit, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export function hasBinaryBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const probeLen = Math.min(buffer.length, BINARY_PROBE_BYTES);
  return buffer.subarray(0, probeLen).includes(0);
}

/**
 * Computes a deterministic 16-char lowercase SHA-256 hex fingerprint for a finding.
 *
 * @param {{
 *   source?: string,
 *   filePath?: string,
 *   side?: string,
 *   lineNumber?: number,
 *   endLineNumber?: number,
 *   body?: string,
 * }} input
 * @returns {string}
 */
export function computeFindingFingerprint({
  source = '',
  filePath = '',
  side = 'additions',
  lineNumber = 0,
  endLineNumber,
  body = '',
} = {}) {
  const normSource = String(source ?? '')
    .trim()
    .toLowerCase();
  const normPath = String(filePath ?? '')
    .replace(/\\/g, '/')
    .trim();
  const normSide = side === 'deletions' ? 'deletions' : 'additions';
  const start = Number.isInteger(lineNumber) && lineNumber > 0 ? lineNumber : 0;
  const end = Number.isInteger(endLineNumber) && endLineNumber > start ? endLineNumber : start;
  const normBody = String(body ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  return sha256Prefix(`${normSource}\0${normPath}\0${normSide}\0${start}-${end}\0${normBody}`, 16);
}

function makeEmptyRawResult(warning) {
  return {
    lineNumber: 0,
    quote: '',
    anchor: { before: [], after: [] },
    ...(warning ? { warning } : {}),
  };
}

function splitNormalizedLines(contents) {
  if (typeof contents !== 'string' || contents.length === 0) {
    return [];
  }
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function extractQuoteFromNormalizedLines(lines, startLine, endLine) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return makeEmptyRawResult('File is empty; anchored at file level.');
  }

  if (startLine === undefined || startLine === null) {
    return makeEmptyRawResult();
  }
  if (!Number.isFinite(startLine) || startLine <= 0) {
    return makeEmptyRawResult(
      `Line number ${String(startLine)} is invalid; anchored at file level.`,
    );
  }

  const rawStart = Math.floor(startLine);
  const rawEnd =
    typeof endLine === 'number' && Number.isFinite(endLine) && endLine > 0
      ? Math.floor(endLine)
      : rawStart;

  const lo = Math.min(Math.max(1, rawStart), lines.length);
  const hi = Math.min(Math.max(lo, rawEnd), lines.length);

  let warning;
  if (rawStart !== lo || rawEnd !== hi) {
    warning = `Line range ${rawStart}${rawEnd > rawStart ? `-${rawEnd}` : ''} clamped to ${lo}${hi > lo ? `-${hi}` : ''} (file has ${lines.length} lines).`;
  }

  const quote = lines.slice(lo - 1, hi).join('\n');
  const before = lines.slice(Math.max(0, lo - 3), lo - 1);
  const after = lines.slice(hi, Math.min(lines.length, hi + 2));

  return {
    lineNumber: lo,
    ...(hi > lo ? { endLineNumber: hi } : {}),
    quote,
    anchor: { before, after },
    ...(warning ? { warning } : {}),
  };
}

/**
 * Extracts a quoted snippet and up to 2 lines of before/after context from raw file contents.
 * Clamps out-of-range line numbers cleanly; falls back to `lineNumber: 0` with warning when empty
 * or line <= 0.
 *
 * @param {string} contents
 * @param {number | undefined} startLine
 * @param {number | undefined} endLine
 * @returns {{
 *   lineNumber: number,
 *   endLineNumber?: number,
 *   quote: string,
 *   anchor: { before: string[], after: string[] },
 *   warning?: string,
 * }}
 */
export function extractQuoteFromRawLines(contents, startLine, endLine) {
  return extractQuoteFromNormalizedLines(splitNormalizedLines(contents), startLine, endLine);
}

function extractQuoteFromParsedPatch(parsed, side, startLine, endLine) {
  if (!Number.isInteger(startLine) || startLine <= 0) {
    return {
      lineNumber: 0,
      quote: '',
      anchor: { before: [], after: [] },
      found: false,
    };
  }

  const sideMap = side === 'deletions' ? parsed.deletions : parsed.additions;
  const rawEnd = Number.isInteger(endLine) && endLine > 0 ? endLine : startLine;
  const lo = Math.min(startLine, rawEnd);
  const hi = Math.max(startLine, rawEnd);

  const quoteLines = [];
  for (let ln = lo; ln <= hi; ln += 1) {
    const text = sideMap.get(ln);
    if (text !== undefined) {
      quoteLines.push(text);
    }
  }

  if (quoteLines.length !== hi - lo + 1) {
    return {
      lineNumber: lo,
      ...(hi > lo ? { endLineNumber: hi } : {}),
      quote: '',
      anchor: { before: [], after: [] },
      found: false,
    };
  }

  const before = [];
  const prev1 = sideMap.get(lo - 1);
  if (prev1 !== undefined) {
    const prev2 = sideMap.get(lo - 2);
    if (prev2 !== undefined) {
      before.push(prev2);
    }
    before.push(prev1);
  }

  const after = [];
  const next1 = sideMap.get(hi + 1);
  if (next1 !== undefined) {
    after.push(next1);
    const next2 = sideMap.get(hi + 2);
    if (next2 !== undefined) {
      after.push(next2);
    }
  }

  return {
    lineNumber: lo,
    ...(hi > lo ? { endLineNumber: hi } : {}),
    quote: quoteLines.join('\n'),
    anchor: { before, after },
    found: true,
  };
}

/**
 * Extracts a quoted snippet and up to 2 lines of before/after context from a unified diff patch.
 *
 * @param {string} patch
 * @param {'additions' | 'deletions'} side
 * @param {number | undefined} startLine
 * @param {number | undefined} endLine
 * @returns {{
 *   lineNumber: number,
 *   endLineNumber?: number,
 *   quote: string,
 *   anchor: { before: string[], after: string[] },
 *   found: boolean,
 * }}
 */
export function extractQuoteFromUnifiedPatch(patch, side, startLine, endLine) {
  if (!Number.isInteger(startLine) || startLine <= 0) {
    return {
      lineNumber: 0,
      quote: '',
      anchor: { before: [], after: [] },
      found: false,
    };
  }

  return extractQuoteFromParsedPatch(parsePatchLines(patch), side, startLine, endLine);
}

function prepareBlobEntry(blob) {
  if (blob?.status !== 'ok') {
    return blob;
  }
  const isBinary = hasBinaryBytes(blob.buffer);
  const lines = isBinary ? null : splitNormalizedLines(blob.buffer.toString('utf8'));
  return {
    ...blob,
    isBinary,
    lines,
  };
}

function applyBlobFallback(blob, filePath, lineNumber, endLineNumber, warnings, label) {
  if (!blob) {
    return null;
  }
  if (blob.status === 'missing') {
    warnings.push(`${label} not found: ${filePath}; quote omitted.`);
    return null;
  }
  if (blob.status === 'too_large') {
    warnings.push(
      `${label} exceeds 1 MiB limit (${blob.byteLength} bytes): ${filePath}; quote omitted.`,
    );
    return null;
  }
  if (blob.status === 'non_regular') {
    warnings.push(`${label} is not a regular file: ${filePath}; quote omitted.`);
    return null;
  }
  if (blob.status !== 'ok') {
    return null;
  }
  const isBinary = typeof blob.isBinary === 'boolean' ? blob.isBinary : hasBinaryBytes(blob.buffer);
  if (isBinary) {
    warnings.push(`${label} appears to be binary: ${filePath}; quote omitted.`);
    return null;
  }
  const lines = Array.isArray(blob.lines)
    ? blob.lines
    : splitNormalizedLines(blob.buffer.toString('utf8'));
  const rawExtracted = extractQuoteFromNormalizedLines(lines, lineNumber, endLineNumber);
  if (rawExtracted.warning) warnings.push(rawExtracted.warning);
  return rawExtracted;
}

/**
 * Extracts quotes, 2-line anchors, and deterministic fingerprints for a batch of findings.
 * Always executes outside `.branch-state.lock`. Enforces repository path containment.
 *
 * @param {{
 *   repoRoot: string,
 *   branch?: string,
 *   baseSha: string | null,
 *   diffFilesByPath?: ReadonlyMap<string, { status?: string, oldPath?: string }>,
 *   source: string,
 *   findings: Array<Record<string, any>>,
 *   pathGuard?: { assertAllowedPath: (targetPath: string, scope?: string) => string },
 * }} params
 * @returns {Promise<Array<{ finding: Record<string, any>, warnings: string[] }>>}
 */
export async function extractAnchorsForFindings({
  repoRoot,
  baseSha,
  diffFilesByPath = new Map(),
  source,
  findings = [],
  pathGuard,
}) {
  const guard = pathGuard ?? createPathGuard({ workspaceRoots: [repoRoot] });
  const patchCache = new Map();
  const blobCache = new Map();

  const patchTargets = new Map();
  const outsideBlobTargets = new Map();
  const entries = [];

  // Pass 1: Synchronously validate/normalize every finding and collect initial I/O targets.
  for (const raw of findings) {
    const warnings = [];
    const rawFilePath = typeof raw?.filePath === 'string' ? raw.filePath.trim() : '';

    if (rawFilePath.includes('\0')) {
      throw makePathAccessError('Finding filePath contains NUL byte');
    }

    let filePath = '';
    if (rawFilePath.length > 0) {
      const slashNorm = rawFilePath.replace(/\\/g, '/');
      if (path.isAbsolute(slashNorm) || /^[A-Za-z]:\//.test(slashNorm)) {
        throw makePathAccessError('Finding filePath must be relative to the repository root');
      }
      guard.assertAllowedPath(path.resolve(repoRoot, slashNorm), 'workspace');
      filePath = path.posix.normalize(slashNorm).replace(/\/+$/, '');
      if (filePath === '.' || filePath === '..' || filePath.startsWith('../')) {
        throw makePathAccessError('Finding filePath must stay within the repository root');
      }
    }

    let side = raw?.side === 'deletions' ? 'deletions' : 'additions';
    let lineNumber = Number.isInteger(raw?.lineNumber) ? raw.lineNumber : 0;
    let endLineNumber =
      typeof raw?.endLineNumber === 'number' &&
      Number.isFinite(raw.endLineNumber) &&
      raw.endLineNumber > lineNumber
        ? Math.floor(raw.endLineNumber)
        : undefined;
    let quote = '';
    const anchor = { before: [], after: [] };

    let diffEntry;
    let needsPatch = false;
    let outsideBlobKey = null;

    if (!filePath) {
      lineNumber = 0;
      endLineNumber = undefined;
      side = 'additions';
      quote = typeof raw?.quote === 'string' ? raw.quote : '';
    } else {
      diffEntry = diffFilesByPath?.get(filePath);
      if (diffEntry) {
        if (raw?.lineNumber !== undefined && raw?.lineNumber !== null && raw.lineNumber < 0) {
          lineNumber = 0;
          endLineNumber = undefined;
          warnings.push(
            `Line number ${String(raw.lineNumber)} is invalid for ${filePath}; anchored at file level.`,
          );
        } else if (lineNumber > 0) {
          needsPatch = true;
          if (!patchTargets.has(filePath)) {
            patchTargets.set(filePath, diffEntry);
          }
        }
      } else {
        if (side === 'deletions') {
          side = 'additions';
          warnings.push(
            `Normalized side "deletions" to "additions" for outside-diff file ${filePath}.`,
          );
        }
        outsideBlobKey = `new\0${filePath}\0`;
        if (!outsideBlobTargets.has(outsideBlobKey)) {
          outsideBlobTargets.set(outsideBlobKey, { key: outsideBlobKey, filePath });
        }
      }
    }

    entries.push({
      raw,
      warnings,
      filePath,
      side,
      lineNumber,
      endLineNumber,
      quote,
      anchor,
      diffEntry,
      needsPatch,
      outsideBlobKey,
      fallback: null,
    });
  }

  // Pass 2: Batch-fetch diff patches and read outside-diff working-tree blobs in parallel.
  const initialTasks = [];
  if (patchTargets.size > 0) {
    const patchItems = Array.from(patchTargets.entries(), ([filePath, diffEntry]) => ({
      key: filePath,
      filePath,
      oldPath: diffEntry?.oldPath ?? null,
      status: diffEntry?.status ?? null,
    }));
    initialTasks.push(
      getFilePatchesBatch(repoRoot, baseSha, 'HEAD', patchItems, {
        includeUncommitted: true,
      }).then((batchPatches) => {
        for (const [filePath] of patchTargets) {
          const patchRes = Object.hasOwn(batchPatches, filePath) ? batchPatches[filePath] : null;
          const isBinary = Boolean(patchRes?.isBinary);
          patchCache.set(filePath, {
            isBinary,
            parsed: isBinary ? null : parsePatchLines(patchRes?.patch ?? ''),
          });
        }
      }),
    );
  }
  if (outsideBlobTargets.size > 0) {
    initialTasks.push(
      mapWithConcurrency(
        Array.from(outsideBlobTargets.values()),
        MAX_CONCURRENT_IO,
        async (target) => {
          const res = await readFileBlob(repoRoot, baseSha, 'HEAD', target.filePath, {
            side: 'new',
            status: undefined,
            includeUncommitted: true,
            maxBytes: MAX_CONTEXT_FILE_BYTES,
          });
          blobCache.set(target.key, prepareBlobEntry(res));
        },
      ),
    );
  }
  if (initialTasks.length > 0) {
    await Promise.all(initialTasks);
  }

  // Pass 3: Extract quotes from parsed patches and collect hunk-miss fallback blob targets.
  const fallbackBlobTargets = new Map();
  for (const entry of entries) {
    if (!entry.needsPatch) continue;

    const patchEntry = patchCache.get(entry.filePath);
    if (patchEntry?.isBinary) {
      entry.warnings.push(`File is binary: ${entry.filePath}; quote omitted.`);
      continue;
    }

    const extracted = extractQuoteFromParsedPatch(
      patchEntry?.parsed ?? parsePatchLines(''),
      entry.side,
      entry.lineNumber,
      entry.endLineNumber,
    );
    if (extracted.found) {
      entry.lineNumber = extracted.lineNumber;
      entry.endLineNumber = extracted.endLineNumber;
      entry.quote = extracted.quote;
      entry.anchor = extracted.anchor;
    } else {
      const isDeletionFallback = entry.side === 'deletions';
      entry.warnings.push(
        isDeletionFallback
          ? `Line ${entry.lineNumber} was not found in diff hunks for ${entry.filePath}; extracted from base file.`
          : `Line ${entry.lineNumber} was not found in diff hunks for ${entry.filePath}; extracted from working-tree file.`,
      );
      const key = isDeletionFallback
        ? `old\0${entry.diffEntry?.oldPath ?? entry.filePath}\0${entry.diffEntry?.status ?? ''}`
        : `new\0${entry.filePath}\0${entry.diffEntry?.status ?? ''}`;
      entry.fallback = { key, isDeletionFallback };
      if (!blobCache.has(key) && !fallbackBlobTargets.has(key)) {
        fallbackBlobTargets.set(key, {
          key,
          filePath: entry.filePath,
          diffEntry: entry.diffEntry,
          isDeletionFallback,
        });
      }
    }
  }

  // Pass 4: Read distinct missing fallback blobs with bounded concurrency.
  if (fallbackBlobTargets.size > 0) {
    await mapWithConcurrency(
      Array.from(fallbackBlobTargets.values()),
      MAX_CONCURRENT_IO,
      async (target) => {
        const res = target.isDeletionFallback
          ? await readFileBlob(repoRoot, baseSha, 'HEAD', target.filePath, {
              side: 'old',
              oldPath: target.diffEntry?.oldPath ?? null,
              status: target.diffEntry?.status,
              maxBytes: MAX_CONTEXT_FILE_BYTES,
            })
          : await readFileBlob(repoRoot, baseSha, 'HEAD', target.filePath, {
              side: 'new',
              status: target.diffEntry?.status,
              includeUncommitted: true,
              maxBytes: MAX_CONTEXT_FILE_BYTES,
            });
        blobCache.set(target.key, prepareBlobEntry(res));
      },
    );
  }

  // Pass 5: Apply blob extractions and build final results in original finding order.
  const results = [];
  for (const entry of entries) {
    if (entry.fallback) {
      const blob = blobCache.get(entry.fallback.key);
      const rawExtracted = applyBlobFallback(
        blob,
        entry.filePath,
        entry.lineNumber,
        entry.endLineNumber,
        entry.warnings,
        entry.fallback.isDeletionFallback ? 'Base file' : 'Working-tree file',
      );
      if (rawExtracted) {
        entry.lineNumber = rawExtracted.lineNumber;
        entry.endLineNumber = rawExtracted.endLineNumber;
        entry.quote = rawExtracted.quote;
        entry.anchor = rawExtracted.anchor;
      }
    } else if (entry.outsideBlobKey) {
      const blob = blobCache.get(entry.outsideBlobKey);
      const queryLine =
        entry.lineNumber > 0
          ? entry.lineNumber
          : entry.raw?.lineNumber !== undefined &&
              entry.raw?.lineNumber !== null &&
              entry.raw.lineNumber < 0
            ? entry.raw.lineNumber
            : undefined;
      const rawExtracted = applyBlobFallback(
        blob,
        entry.filePath,
        queryLine,
        entry.endLineNumber,
        entry.warnings,
        'Outside-diff file',
      );
      if (rawExtracted && entry.lineNumber > 0) {
        entry.lineNumber = rawExtracted.lineNumber;
        entry.endLineNumber = rawExtracted.endLineNumber;
        entry.quote = rawExtracted.quote;
        entry.anchor = rawExtracted.anchor;
      } else if (
        entry.raw?.lineNumber !== undefined &&
        entry.raw?.lineNumber !== null &&
        entry.raw.lineNumber < 0
      ) {
        entry.lineNumber = 0;
        entry.endLineNumber = undefined;
      }
    }

    const fingerprint =
      typeof entry.raw?.fingerprint === 'string' && entry.raw.fingerprint.trim().length > 0
        ? entry.raw.fingerprint.trim()
        : computeFindingFingerprint({
            source,
            filePath: entry.filePath,
            side: entry.side,
            lineNumber: entry.lineNumber,
            endLineNumber: entry.endLineNumber,
            body: entry.raw?.body ?? '',
          });

    const finding = {
      ...entry.raw,
      filePath: entry.filePath,
      side: entry.side,
      lineNumber: entry.lineNumber,
      quote: entry.quote,
      anchor: entry.anchor,
      fingerprint,
    };
    if (entry.endLineNumber !== undefined && entry.endLineNumber > entry.lineNumber) {
      finding.endLineNumber = entry.endLineNumber;
    } else {
      delete finding.endLineNumber;
    }

    results.push({ finding, warnings: entry.warnings });
  }

  return results;
}
