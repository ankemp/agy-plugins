import { isTopLevelComment } from '../../../sidecars/review/shared/comment-rules';
import {
  parsePatchLines,
  type ParsedPatchLines,
} from '../../../sidecars/review/shared/patch-lines';
import { compareStrings } from '../../../sidecars/review/shared/round-markdown';
import type { AnchoredComment, CommentAnchor, CommentSide, ReviewComment } from '../api/types';

export { parsePatchLines, type ParsedPatchLines };

export interface ReanchorResult {
  anchored: AnchoredComment[];
  fileLevel: ReviewComment[];
  orphaned: ReviewComment[];
}

export interface AnnotationLineGroup {
  side: CommentSide;
  lineNumber: number;
  comments: AnchoredComment[];
}

const MAX_PATCH_PARSE_CACHE_ENTRIES = 64;
const MAX_RAW_FILE_PARSE_CACHE_ENTRIES = 32;

interface PatchParseCacheEntry {
  parsed: ParsedPatchLines;
  sortedKeys: Partial<Record<CommentSide, number[]>>;
  reanchorCache: WeakMap<ReviewComment, AnchoredComment | null>;
}

interface RawFileParseCacheEntry {
  lineMap: Map<number, string>;
  keys: number[] | null;
  reanchorCache: WeakMap<ReviewComment, AnchoredComment | null>;
}

const patchParseCache = new Map<string, PatchParseCacheEntry>();
const rawFileParseCache = new Map<string, RawFileParseCacheEntry>();

function getOrCreateLruEntry<T>(
  cache: Map<string, T>,
  key: string,
  maxEntries: number,
  create: () => T,
): T {
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }

  const created = create();
  cache.set(key, created);
  if (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  return created;
}

function parseRawFileLines(contents: string): Map<number, string> {
  const lineMap = new Map<number, string>();
  if (!contents) {
    return lineMap;
  }

  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  for (let i = 0; i < lines.length; i += 1) {
    lineMap.set(i + 1, lines[i]);
  }
  return lineMap;
}

function getPatchParseCacheEntry(patch: string): PatchParseCacheEntry {
  return getOrCreateLruEntry(patchParseCache, patch, MAX_PATCH_PARSE_CACHE_ENTRIES, () => ({
    parsed: parsePatchLines(patch),
    sortedKeys: {},
    reanchorCache: new WeakMap(),
  }));
}

function getRawFileParseCacheEntry(contents: string): RawFileParseCacheEntry {
  return getOrCreateLruEntry(rawFileParseCache, contents, MAX_RAW_FILE_PARSE_CACHE_ENTRIES, () => ({
    lineMap: parseRawFileLines(contents),
    keys: null,
    reanchorCache: new WeakMap(),
  }));
}

function extractQuoteAndAnchorFromLineMap(
  sideMap: Map<number, string>,
  startLine: number,
  endLine: number,
): { quote: string; anchor: CommentAnchor } {
  const lo = Math.min(startLine, endLine);
  const hi = Math.max(startLine, endLine);

  const quoteLines: string[] = [];
  for (let ln = lo; ln <= hi; ln += 1) {
    const text = sideMap.get(ln);
    if (text !== undefined) {
      quoteLines.push(text);
    }
  }

  const before: string[] = [];
  const prev1 = sideMap.get(lo - 1);
  if (prev1 !== undefined) {
    const prev2 = sideMap.get(lo - 2);
    if (prev2 !== undefined) {
      before.push(prev2);
    }
    before.push(prev1);
  }

  const after: string[] = [];
  const next1 = sideMap.get(hi + 1);
  if (next1 !== undefined) {
    after.push(next1);
    const next2 = sideMap.get(hi + 2);
    if (next2 !== undefined) {
      after.push(next2);
    }
  }

  return {
    quote: quoteLines.join('\n'),
    anchor: { before, after },
  };
}

export function extractQuoteAndAnchor(
  patch: string,
  side: CommentSide,
  startLine: number,
  endLine: number,
): { quote: string; anchor: CommentAnchor } {
  if (!patch) {
    return { quote: '', anchor: { before: [], after: [] } };
  }
  const { parsed } = getPatchParseCacheEntry(patch);
  const sideMap = side === 'additions' ? parsed.additions : parsed.deletions;
  return extractQuoteAndAnchorFromLineMap(sideMap, startLine, endLine);
}

export function extractRawQuoteAndAnchor(
  contents: string,
  startLine: number,
  endLine: number,
): { quote: string; anchor: CommentAnchor } {
  if (!contents) {
    return { quote: '', anchor: { before: [], after: [] } };
  }
  const { lineMap } = getRawFileParseCacheEntry(contents);
  return extractQuoteAndAnchorFromLineMap(lineMap, startLine, endLine);
}

function matchesAt(sideMap: Map<number, string>, startLine: number, quoteLines: string[]): boolean {
  for (let i = 0; i < quoteLines.length; i += 1) {
    const text = sideMap.get(startLine + i);
    if (text === undefined || text !== quoteLines[i]) {
      return false;
    }
  }
  return true;
}

function scoreContext(
  sideMap: Map<number, string>,
  startLine: number,
  endLine: number,
  anchor: CommentAnchor,
): number {
  let score = 0;

  const beforeSlice = (anchor?.before ?? []).slice(-2);
  for (let i = 0; i < beforeSlice.length; i += 1) {
    const offset = beforeSlice.length - i;
    const text = sideMap.get(startLine - offset);
    if (text !== undefined && text === beforeSlice[i]) {
      score += 1;
    }
  }

  const afterSlice = (anchor?.after ?? []).slice(0, 2);
  for (let i = 0; i < afterSlice.length; i += 1) {
    const offset = i + 1;
    const text = sideMap.get(endLine + offset);
    if (text !== undefined && text === afterSlice[i]) {
      score += 1;
    }
  }

  return score;
}

function resolveCommentAnchor(
  comment: ReviewComment,
  side: CommentSide,
  sideMap: Map<number, string>,
  getKeys: () => number[],
): AnchoredComment | null {
  const quoteLines = comment.quote.split('\n');
  const origStart = comment.lineNumber;
  const origEnd = comment.endLineNumber ?? comment.lineNumber;

  if (origEnd - origStart + 1 === quoteLines.length && matchesAt(sideMap, origStart, quoteLines)) {
    return {
      ...comment,
      side,
      resolvedLineNumber: origStart,
      resolvedEndLineNumber: origEnd,
      shifted: false,
    };
  }

  const keys = getKeys();
  const candidates: Array<{ startLine: number; score: number; distance: number }> = [];

  for (const startLine of keys) {
    if (!matchesAt(sideMap, startLine, quoteLines)) {
      continue;
    }
    const endLine = startLine + quoteLines.length - 1;
    candidates.push({
      startLine,
      score: scoreContext(sideMap, startLine, endLine, comment.anchor),
      distance: Math.abs(startLine - origStart),
    });
  }

  if (candidates.length === 0) {
    return null;
  }

  let bestScore = -1;
  for (const candidate of candidates) {
    if (candidate.score > bestScore) {
      bestScore = candidate.score;
    }
  }

  const topScored = candidates.filter((c) => c.score === bestScore);
  if (topScored.length === 1) {
    const winner = topScored[0];
    return {
      ...comment,
      side,
      resolvedLineNumber: winner.startLine,
      resolvedEndLineNumber: winner.startLine + quoteLines.length - 1,
      shifted: winner.startLine !== origStart,
    };
  }

  // Tiebreak strictly by unique closest distance to original line number.
  let minDistance = Infinity;
  for (const candidate of topScored) {
    if (candidate.distance < minDistance) {
      minDistance = candidate.distance;
    }
  }

  const closest = topScored.filter((c) => c.distance === minDistance);
  if (closest.length === 1) {
    const winner = closest[0];
    return {
      ...comment,
      side,
      resolvedLineNumber: winner.startLine,
      resolvedEndLineNumber: winner.startLine + quoteLines.length - 1,
      shifted: winner.startLine !== origStart,
    };
  }

  return null;
}

function reanchorAgainstLineMaps(
  comments: ReviewComment[],
  reanchorCache: WeakMap<ReviewComment, AnchoredComment | null> | null,
  resolveSideMap: (comment: ReviewComment) => {
    side: CommentSide;
    sideMap: Map<number, string>;
    getKeys: () => number[];
  } | null,
): ReanchorResult {
  if (comments.length === 0) {
    return { anchored: [], fileLevel: [], orphaned: [] };
  }

  const anchored: AnchoredComment[] = [];
  const fileLevel: ReviewComment[] = [];
  const orphaned: ReviewComment[] = [];

  for (const comment of comments) {
    // Child replies nest under their parent comment and are never independently anchored.
    if (!isTopLevelComment(comment)) {
      continue;
    }

    // General comments belong to the overall review, not a specific file patch.
    if (comment.filePath === '') {
      continue;
    }

    if (comment.lineNumber === 0) {
      fileLevel.push(comment);
      continue;
    }

    if (reanchorCache?.has(comment)) {
      const cached = reanchorCache.get(comment) ?? null;
      if (cached) {
        anchored.push(cached);
      } else {
        orphaned.push(comment);
      }
      continue;
    }

    const target = resolveSideMap(comment);
    if (!target) {
      orphaned.push(comment);
      continue;
    }

    const resolved = resolveCommentAnchor(comment, target.side, target.sideMap, target.getKeys);
    reanchorCache?.set(comment, resolved);
    if (resolved) {
      anchored.push(resolved);
    } else {
      orphaned.push(comment);
    }
  }

  return { anchored, fileLevel, orphaned };
}

export function reanchorComments(comments: ReviewComment[], patch: string | null): ReanchorResult {
  const needsPatchParse =
    Boolean(patch) &&
    comments.some(
      (comment) => isTopLevelComment(comment) && comment.filePath !== '' && comment.lineNumber > 0,
    );
  const entry = needsPatchParse && patch ? getPatchParseCacheEntry(patch) : null;

  return reanchorAgainstLineMaps(comments, entry?.reanchorCache ?? null, (comment) => {
    if (!entry) return null;
    const side = comment.side;
    const sideMap = side === 'additions' ? entry.parsed.additions : entry.parsed.deletions;
    return {
      side,
      sideMap,
      getKeys: () => {
        let keys = entry.sortedKeys[side];
        if (!keys) {
          keys = Array.from(sideMap.keys()).sort((a, b) => a - b);
          entry.sortedKeys[side] = keys;
        }
        return keys;
      },
    };
  });
}

export function reanchorRawFileComments(
  comments: ReviewComment[],
  contents: string | null,
): ReanchorResult {
  const needsRawParse =
    Boolean(contents) &&
    comments.some(
      (comment) => isTopLevelComment(comment) && comment.filePath !== '' && comment.lineNumber > 0,
    );
  const entry = needsRawParse && contents ? getRawFileParseCacheEntry(contents) : null;

  return reanchorAgainstLineMaps(comments, entry?.reanchorCache ?? null, () => {
    if (!entry) return null;
    return {
      side: 'additions',
      sideMap: entry.lineMap,
      getKeys: () => {
        if (!entry.keys) {
          entry.keys = Array.from(entry.lineMap.keys());
        }
        return entry.keys;
      },
    };
  });
}

export function splitTopLevelAndReplies(comments: readonly ReviewComment[]): {
  topLevel: ReviewComment[];
  repliesByParentId: Map<string, ReviewComment[]>;
} {
  const topLevel: ReviewComment[] = [];
  const repliesByParentId = new Map<string, ReviewComment[]>();

  for (const comment of comments) {
    if (isTopLevelComment(comment)) {
      topLevel.push(comment);
      continue;
    }
    const parentId = comment.parentId;
    if (!parentId) {
      topLevel.push(comment);
      continue;
    }
    let replies = repliesByParentId.get(parentId);
    if (!replies) {
      replies = [];
      repliesByParentId.set(parentId, replies);
    }
    replies.push(comment);
  }

  for (const replies of repliesByParentId.values()) {
    replies.sort(
      (a, b) =>
        compareStrings(a.createdAt ?? '', b.createdAt ?? '') ||
        compareStrings(a.id ?? '', b.id ?? ''),
    );
  }

  return { topLevel, repliesByParentId };
}

export function groupAnnotationsByLine(anchored: AnchoredComment[]): AnnotationLineGroup[] {
  const groups = new Map<string, AnnotationLineGroup>();

  for (const comment of anchored) {
    const lineNumber = comment.resolvedEndLineNumber;
    const key = `${comment.side}:${lineNumber}`;
    let group = groups.get(key);
    if (!group) {
      group = { side: comment.side, lineNumber, comments: [] };
      groups.set(key, group);
    }
    group.comments.push(comment);
  }

  return Array.from(groups.values()).sort((a, b) => {
    if (a.lineNumber !== b.lineNumber) {
      return a.lineNumber - b.lineNumber;
    }
    if (a.side === b.side) return 0;
    return a.side === 'deletions' ? -1 : 1;
  });
}
