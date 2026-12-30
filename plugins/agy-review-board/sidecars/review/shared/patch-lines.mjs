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
