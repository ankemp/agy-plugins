import path from 'node:path';
import { sha256Prefix } from '@agy/plugin-utils';
import { parsePatchLines } from '../shared/patch-lines.mjs';
import { createPathGuard } from './env.mjs';
import { getFilePatch, readFileBlob } from './git.mjs';

export const MAX_CONTEXT_FILE_BYTES = 1024 * 1024;
export const BINARY_PROBE_BYTES = 8192;

export { parsePatchLines };

function makePathAccessError(message) {
  const err = new Error(message);
  err.code = 'EACCES_PATH';
  return err;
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
  const emptyResult = (warning) => ({
    lineNumber: 0,
    quote: '',
    anchor: { before: [], after: [] },
    ...(warning ? { warning } : {}),
  });

  if (typeof contents !== 'string' || contents.length === 0) {
    return emptyResult('File is empty; anchored at file level.');
  }

  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    return emptyResult('File is empty; anchored at file level.');
  }

  if (startLine === undefined || startLine === null) {
    return emptyResult();
  }
  if (!Number.isFinite(startLine) || startLine <= 0) {
    return emptyResult(`Line number ${String(startLine)} is invalid; anchored at file level.`);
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

  const parsed = parsePatchLines(patch);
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

function applyBlobFallback(blob, filePath, lineNumber, endLineNumber, warnings, label) {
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
  if (hasBinaryBytes(blob.buffer)) {
    warnings.push(`${label} appears to be binary: ${filePath}; quote omitted.`);
    return null;
  }
  const rawExtracted = extractQuoteFromRawLines(
    blob.buffer.toString('utf8'),
    lineNumber,
    endLineNumber,
  );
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

  async function loadPatch(filePath, diffEntry) {
    if (patchCache.has(filePath)) return patchCache.get(filePath);
    const res = await getFilePatch(repoRoot, baseSha, 'HEAD', filePath, {
      includeUncommitted: true,
      status: diffEntry?.status,
      oldPath: diffEntry?.oldPath,
    });
    patchCache.set(filePath, res);
    return res;
  }

  async function loadWorkingTreeBlob(filePath, status) {
    const key = `new\0${filePath}\0${status ?? ''}`;
    if (blobCache.has(key)) return blobCache.get(key);
    const res = await readFileBlob(repoRoot, baseSha, 'HEAD', filePath, {
      side: 'new',
      status,
      includeUncommitted: true,
      maxBytes: MAX_CONTEXT_FILE_BYTES,
    });
    blobCache.set(key, res);
    return res;
  }

  async function loadBaseBlob(filePath, diffEntry) {
    const key = `old\0${diffEntry?.oldPath ?? filePath}\0${diffEntry?.status ?? ''}`;
    if (blobCache.has(key)) return blobCache.get(key);
    const res = await readFileBlob(repoRoot, baseSha, 'HEAD', filePath, {
      side: 'old',
      oldPath: diffEntry?.oldPath ?? null,
      status: diffEntry?.status,
      maxBytes: MAX_CONTEXT_FILE_BYTES,
    });
    blobCache.set(key, res);
    return res;
  }

  const results = [];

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
    let anchor = { before: [], after: [] };

    if (!filePath) {
      lineNumber = 0;
      endLineNumber = undefined;
      side = 'additions';
      quote = typeof raw?.quote === 'string' ? raw.quote : '';
    } else {
      const diffEntry = diffFilesByPath?.get(filePath);
      if (diffEntry) {
        if (raw?.lineNumber !== undefined && raw?.lineNumber !== null && raw.lineNumber < 0) {
          lineNumber = 0;
          endLineNumber = undefined;
          warnings.push(
            `Line number ${String(raw.lineNumber)} is invalid for ${filePath}; anchored at file level.`,
          );
        } else if (lineNumber > 0) {
          const patchRes = await loadPatch(filePath, diffEntry);
          if (patchRes?.isBinary) {
            warnings.push(`File is binary: ${filePath}; quote omitted.`);
          } else {
            const extracted = extractQuoteFromUnifiedPatch(
              patchRes?.patch ?? '',
              side,
              lineNumber,
              endLineNumber,
            );
            if (extracted.found) {
              lineNumber = extracted.lineNumber;
              endLineNumber = extracted.endLineNumber;
              quote = extracted.quote;
              anchor = extracted.anchor;
            } else {
              const isDeletionFallback = side === 'deletions';
              warnings.push(
                isDeletionFallback
                  ? `Line ${lineNumber} was not found in diff hunks for ${filePath}; extracted from base file.`
                  : `Line ${lineNumber} was not found in diff hunks for ${filePath}; extracted from working-tree file.`,
              );
              const blob = isDeletionFallback
                ? await loadBaseBlob(filePath, diffEntry)
                : await loadWorkingTreeBlob(filePath, diffEntry.status);
              const rawExtracted = applyBlobFallback(
                blob,
                filePath,
                lineNumber,
                endLineNumber,
                warnings,
                isDeletionFallback ? 'Base file' : 'Working-tree file',
              );
              if (rawExtracted) {
                lineNumber = rawExtracted.lineNumber;
                endLineNumber = rawExtracted.endLineNumber;
                quote = rawExtracted.quote;
                anchor = rawExtracted.anchor;
              }
            }
          }
        }
      } else {
        if (side === 'deletions') {
          side = 'additions';
          warnings.push(
            `Normalized side "deletions" to "additions" for outside-diff file ${filePath}.`,
          );
        }
        const blob = await loadWorkingTreeBlob(filePath, undefined);
        const queryLine =
          lineNumber > 0
            ? lineNumber
            : raw?.lineNumber !== undefined && raw?.lineNumber !== null && raw.lineNumber < 0
              ? raw.lineNumber
              : undefined;
        const rawExtracted = applyBlobFallback(
          blob,
          filePath,
          queryLine,
          endLineNumber,
          warnings,
          'Outside-diff file',
        );
        if (rawExtracted && lineNumber > 0) {
          lineNumber = rawExtracted.lineNumber;
          endLineNumber = rawExtracted.endLineNumber;
          quote = rawExtracted.quote;
          anchor = rawExtracted.anchor;
        } else if (
          raw?.lineNumber !== undefined &&
          raw?.lineNumber !== null &&
          raw.lineNumber < 0
        ) {
          lineNumber = 0;
          endLineNumber = undefined;
        }
      }
    }

    const fingerprint =
      typeof raw?.fingerprint === 'string' && raw.fingerprint.trim().length > 0
        ? raw.fingerprint.trim()
        : computeFindingFingerprint({
            source,
            filePath,
            side,
            lineNumber,
            endLineNumber,
            body: raw?.body ?? '',
          });

    const finding = {
      ...raw,
      filePath,
      side,
      lineNumber,
      quote,
      anchor,
      fingerprint,
    };
    if (endLineNumber !== undefined && endLineNumber > lineNumber) {
      finding.endLineNumber = endLineNumber;
    } else {
      delete finding.endLineNumber;
    }

    results.push({ finding, warnings });
  }

  return results;
}
