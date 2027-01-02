const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses a unified diff patch string into line-number maps for additions and deletions.
 *
 * @param {string | null | undefined} patch
 * @returns {{ additions: Map<number, string>, deletions: Map<number, string> }}
 */
export function parsePatchLines(patch) {
  const additions = new Map();
  const deletions = new Map();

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

/**
 * Extracts a quoted snippet and up to 2 contiguous lines of before/after context
 * from a 1-based line map.
 *
 * @param {Map<number, string>} lineMap
 * @param {number} startLine
 * @param {number} endLine
 * @param {{ requireCompleteRange?: boolean }} [options]
 * @returns {{
 *   quote: string,
 *   anchor: { before: string[], after: string[] },
 *   complete: boolean,
 * }}
 */
export function extractQuoteAndAnchorFromLineMap(lineMap, startLine, endLine, options = {}) {
  const { requireCompleteRange = false } = options ?? {};
  const lo = Math.min(startLine, endLine);
  const hi = Math.max(startLine, endLine);

  const quoteLines = [];
  for (let ln = lo; ln <= hi; ln += 1) {
    const text = lineMap.get(ln);
    if (text !== undefined) {
      quoteLines.push(text);
    }
  }

  const complete = quoteLines.length === hi - lo + 1;
  if (requireCompleteRange && !complete) {
    return {
      quote: '',
      anchor: { before: [], after: [] },
      complete: false,
    };
  }

  const before = [];
  const prev1 = lineMap.get(lo - 1);
  if (prev1 !== undefined) {
    const prev2 = lineMap.get(lo - 2);
    if (prev2 !== undefined) {
      before.push(prev2);
    }
    before.push(prev1);
  }

  const after = [];
  const next1 = lineMap.get(hi + 1);
  if (next1 !== undefined) {
    after.push(next1);
    const next2 = lineMap.get(hi + 2);
    if (next2 !== undefined) {
      after.push(next2);
    }
  }

  return {
    quote: quoteLines.join('\n'),
    anchor: { before, after },
    complete,
  };
}
