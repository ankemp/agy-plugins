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
  const parsed = parsePatchLines(patch);
  const sideMap = side === 'additions' ? parsed.additions : parsed.deletions;
  return extractQuoteAndAnchorFromLineMap(sideMap, startLine, endLine);
}

export function extractRawQuoteAndAnchor(
  contents: string,
  startLine: number,
  endLine: number,
): { quote: string; anchor: CommentAnchor } {
  return extractQuoteAndAnchorFromLineMap(parseRawFileLines(contents), startLine, endLine);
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

function reanchorAgainstLineMaps(
  comments: ReviewComment[],
  resolveSideMap: (comment: ReviewComment) => {
    side: CommentSide;
    sideMap: Map<number, string>;
    keys: number[];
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

    const target = resolveSideMap(comment);
    if (!target) {
      orphaned.push(comment);
      continue;
    }

    const { side, sideMap, keys } = target;
    const quoteLines = comment.quote.split('\n');
    const origStart = comment.lineNumber;
    const origEnd = comment.endLineNumber ?? comment.lineNumber;

    if (
      origEnd - origStart + 1 === quoteLines.length &&
      matchesAt(sideMap, origStart, quoteLines)
    ) {
      anchored.push({
        ...comment,
        side,
        resolvedLineNumber: origStart,
        resolvedEndLineNumber: origEnd,
        shifted: false,
      });
      continue;
    }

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
      orphaned.push(comment);
      continue;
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
      anchored.push({
        ...comment,
        side,
        resolvedLineNumber: winner.startLine,
        resolvedEndLineNumber: winner.startLine + quoteLines.length - 1,
        shifted: winner.startLine !== origStart,
      });
      continue;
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
      anchored.push({
        ...comment,
        side,
        resolvedLineNumber: winner.startLine,
        resolvedEndLineNumber: winner.startLine + quoteLines.length - 1,
        shifted: winner.startLine !== origStart,
      });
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
  const parsed = needsPatchParse && patch ? parsePatchLines(patch) : null;
  const sortedKeysCache: Partial<Record<CommentSide, number[]>> = {};

  return reanchorAgainstLineMaps(comments, (comment) => {
    if (!parsed) return null;
    const sideMap = comment.side === 'additions' ? parsed.additions : parsed.deletions;
    let keys = sortedKeysCache[comment.side];
    if (!keys) {
      keys = Array.from(sideMap.keys()).sort((a, b) => a - b);
      sortedKeysCache[comment.side] = keys;
    }
    return { side: comment.side, sideMap, keys };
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
  const lineMap = needsRawParse && contents ? parseRawFileLines(contents) : null;
  let keys: number[] | null = null;

  return reanchorAgainstLineMaps(comments, () => {
    if (!lineMap) return null;
    if (!keys) {
      keys = Array.from(lineMap.keys());
    }
    return { side: 'additions', sideMap: lineMap, keys };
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
