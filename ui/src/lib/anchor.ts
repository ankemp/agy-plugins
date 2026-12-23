import type {
  AnchoredComment,
  CommentAnchor,
  CommentSide,
  ReviewComment,
} from '../api/types';

export interface ParsedPatchLines {
  additions: Map<number, string>;
  deletions: Map<number, string>;
}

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

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parsePatchLines(patch: string): ParsedPatchLines {
  const additions = new Map<number, string>();
  const deletions = new Map<number, string>();

  if (!patch) {
    return { additions, deletions };
  }

  const lines = patch.split(/\r?\n/);
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of lines) {
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      oldRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      newLine = Number(hunkMatch[3]);
      newRemaining = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (
      oldRemaining <= 0 &&
      newRemaining <= 0 &&
      (line.startsWith('diff --git ') ||
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ '))
    ) {
      inHunk = false;
      continue;
    }

    if (line.startsWith('\\')) {
      continue;
    }

    if (line.startsWith('+')) {
      additions.set(newLine, line.slice(1));
      newLine += 1;
      if (newRemaining > 0) newRemaining -= 1;
    } else if (line.startsWith('-')) {
      deletions.set(oldLine, line.slice(1));
      oldLine += 1;
      if (oldRemaining > 0) oldRemaining -= 1;
    } else if (line.startsWith(' ')) {
      const content = line.slice(1);
      additions.set(newLine, content);
      deletions.set(oldLine, content);
      newLine += 1;
      oldLine += 1;
      if (newRemaining > 0) newRemaining -= 1;
      if (oldRemaining > 0) oldRemaining -= 1;
    } else if (line === '' && (oldRemaining > 0 || newRemaining > 0)) {
      additions.set(newLine, '');
      deletions.set(oldLine, '');
      newLine += 1;
      oldLine += 1;
      if (newRemaining > 0) newRemaining -= 1;
      if (oldRemaining > 0) oldRemaining -= 1;
    }
  }

  return { additions, deletions };
}

export function extractQuoteAndAnchor(
  patch: string,
  side: CommentSide,
  startLine: number,
  endLine: number,
): { quote: string; anchor: CommentAnchor } {
  const parsed = parsePatchLines(patch);
  const sideMap = side === 'additions' ? parsed.additions : parsed.deletions;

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

function matchesAt(
  sideMap: Map<number, string>,
  startLine: number,
  quoteLines: string[],
): boolean {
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

export function reanchorComments(
  comments: ReviewComment[],
  patch: string | null,
): ReanchorResult {
  if (comments.length === 0) {
    return { anchored: [], fileLevel: [], orphaned: [] };
  }

  const anchored: AnchoredComment[] = [];
  const fileLevel: ReviewComment[] = [];
  const orphaned: ReviewComment[] = [];

  const needsPatchParse =
    Boolean(patch) &&
    comments.some((comment) => comment.filePath !== '' && comment.lineNumber > 0);
  const parsed = needsPatchParse && patch ? parsePatchLines(patch) : null;
  const sortedKeysCache: Partial<Record<CommentSide, number[]>> = {};

  const getSortedKeys = (side: CommentSide, sideMap: Map<number, string>): number[] => {
    const existing = sortedKeysCache[side];
    if (existing) return existing;
    const sorted = Array.from(sideMap.keys()).sort((a, b) => a - b);
    sortedKeysCache[side] = sorted;
    return sorted;
  };

  for (const comment of comments) {
    // General comments belong to the overall review, not a specific file patch.
    if (comment.filePath === '') {
      continue;
    }

    if (comment.lineNumber === 0) {
      fileLevel.push(comment);
      continue;
    }

    if (!parsed) {
      orphaned.push(comment);
      continue;
    }

    const sideMap = comment.side === 'additions' ? parsed.additions : parsed.deletions;
    const quoteLines = comment.quote.split('\n');
    const origStart = comment.lineNumber;
    const origEnd = comment.endLineNumber ?? comment.lineNumber;

    if (
      origEnd - origStart + 1 === quoteLines.length &&
      matchesAt(sideMap, origStart, quoteLines)
    ) {
      anchored.push({
        ...comment,
        resolvedLineNumber: origStart,
        resolvedEndLineNumber: origEnd,
        shifted: false,
      });
      continue;
    }

    const keys = getSortedKeys(comment.side, sideMap);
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

export function groupAnnotationsByLine(
  anchored: AnchoredComment[],
): AnnotationLineGroup[] {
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
