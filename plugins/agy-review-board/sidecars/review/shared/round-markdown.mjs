/**
 * Deterministic lexicographical code-unit string comparator.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Returns a Markdown backtick fence longer than any backtick run in `text`
 * (minimum length 3).
 *
 * @param {string} text
 * @returns {string}
 */
export function buildCodeFence(text) {
  const matches = text.match(/`+/g);
  let maxLen = 2;
  if (matches) {
    for (const run of matches) {
      if (run.length > maxLen) maxLen = run.length;
    }
  }
  return '`'.repeat(maxLen + 1);
}

function normalizeDiffFilePaths(diffFilePaths) {
  if (diffFilePaths == null) return null;
  if (diffFilePaths instanceof Set) return diffFilePaths;
  return new Set(diffFilePaths);
}

function formatCommentMeta(comment) {
  const parts = [];
  for (const field of [comment?.source, comment?.severity, comment?.category]) {
    if (typeof field === 'string') {
      const trimmed = field.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  return parts.length > 0 ? `[${parts.join(' · ')}]` : '';
}

function formatCommentPrefix(comment) {
  const tokens = [];
  if (typeof comment?.id === 'string') {
    const id = comment.id.trim();
    if (id.length > 0) tokens.push(`[id: ${id}]`);
  }
  const meta = formatCommentMeta(comment);
  if (meta) {
    tokens.push(meta);
  }
  return tokens.length > 0 ? `${tokens.join(' ')} ` : '';
}

function isOutsideDiff(filePath, diffFileSet) {
  if (!diffFileSet || !filePath) return false;
  return !diffFileSet.has(filePath);
}

/**
 * Appends the shared general note and deterministically sorted general,
 * file-level, and line comment sections to `lines`.
 *
 * @param {string[]} lines
 * @param {{
 *   comments?: Array<{ id?: string, filePath?: string, side?: string, lineNumber?: number, endLineNumber?: number, quote?: string, body?: string, source?: string, severity?: string, category?: string }>,
 *   generalNote?: string,
 *   diffFilePaths?: ReadonlySet<string> | Iterable<string> | null,
 * }} params
 */
function appendRoundMarkdownBody(lines, { comments = [], generalNote = '', diffFilePaths = null }) {
  const diffFileSet = normalizeDiffFilePaths(diffFilePaths);
  const trimmedNote = typeof generalNote === 'string' ? generalNote.trim() : '';
  if (trimmedNote) {
    lines.push('', '## General Note', '', trimmedNote);
  }

  const generalComments = [];
  const fileComments = [];
  const lineComments = [];

  for (const comment of comments) {
    const filePath = typeof comment?.filePath === 'string' ? comment.filePath : '';
    const lineNumber = Number.isInteger(comment?.lineNumber) ? comment.lineNumber : 0;
    if (!filePath) {
      generalComments.push(comment);
    } else if (lineNumber <= 0) {
      fileComments.push(comment);
    } else {
      lineComments.push(comment);
    }
  }

  generalComments.sort((a, b) => compareStrings(String(a?.id ?? ''), String(b?.id ?? '')));
  fileComments.sort(
    (a, b) =>
      compareStrings(String(a?.filePath ?? ''), String(b?.filePath ?? '')) ||
      compareStrings(String(a?.id ?? ''), String(b?.id ?? '')),
  );
  lineComments.sort(
    (a, b) =>
      compareStrings(String(a?.filePath ?? ''), String(b?.filePath ?? '')) ||
      (a?.lineNumber ?? 0) - (b?.lineNumber ?? 0) ||
      (a?.endLineNumber ?? a?.lineNumber ?? 0) - (b?.endLineNumber ?? b?.lineNumber ?? 0) ||
      compareStrings(String(a?.side ?? ''), String(b?.side ?? '')) ||
      compareStrings(String(a?.id ?? ''), String(b?.id ?? '')),
  );

  if (generalComments.length > 0) {
    lines.push('', '## General Comments', '');
    for (const comment of generalComments) {
      lines.push(`- ${formatCommentPrefix(comment)}${String(comment?.body ?? '').trim()}`);
    }
  }

  if (fileComments.length > 0) {
    lines.push('', '## File-Level Comments');
    let currentFile = null;
    for (const comment of fileComments) {
      if (comment.filePath !== currentFile) {
        currentFile = comment.filePath;
        const outsideLabel = isOutsideDiff(currentFile, diffFileSet) ? ' (outside diff)' : '';
        lines.push('', `### \`${currentFile}\`${outsideLabel}`, '');
      }
      lines.push(`- ${formatCommentPrefix(comment)}${String(comment?.body ?? '').trim()}`);
    }
  }

  if (lineComments.length > 0) {
    lines.push('', '## Line Comments');
    for (const comment of lineComments) {
      const side = comment.side === 'deletions' ? 'deletions' : 'additions';
      const endLine =
        typeof comment.endLineNumber === 'number' && comment.endLineNumber > comment.lineNumber
          ? comment.endLineNumber
          : null;
      const rangeLabel = endLine ? `${comment.lineNumber}-${endLine}` : `${comment.lineNumber}`;
      const outsideLabel = isOutsideDiff(comment.filePath, diffFileSet) ? ' (outside diff)' : '';
      lines.push('', `### ${comment.filePath}:${rangeLabel} (${side})${outsideLabel}`, '');

      const quote = typeof comment.quote === 'string' ? comment.quote : '';
      if (quote.length > 0) {
        const fence = buildCodeFence(quote);
        lines.push(fence, quote, fence, '');
      }
      lines.push(`${formatCommentPrefix(comment)}${String(comment?.body ?? '').trim()}`);
    }
  }
}

/**
 * Renders a deterministic Markdown summary of a review round for agent handoff or clipboard copy.
 * Groups general, file-level, and line/range comments with fence-safe quote blocks.
 *
 * @param {{
 *   round: { roundId: string, index: number, createdAt?: string, mode: string, preReviewSha: string | null },
 *   repoRoot: string,
 *   branch: string,
 *   comments?: Array<{ id?: string, filePath?: string, side?: string, lineNumber?: number, endLineNumber?: number, quote?: string, body?: string, source?: string, severity?: string, category?: string }>,
 *   generalNote?: string,
 *   diffFilePaths?: ReadonlySet<string> | Iterable<string> | null,
 * }} params
 * @returns {string}
 */
export function renderRoundMarkdown({
  round,
  repoRoot,
  branch,
  comments = [],
  generalNote = '',
  diffFilePaths = null,
}) {
  const lines = [
    `# Review Round ${round.index} (\`${round.roundId}\`)`,
    '',
    `- **Repository:** ${repoRoot}`,
    `- **Branch:** ${branch}`,
    `- **Mode:** ${round.mode}`,
    `- **Pre-review SHA:** ${round.preReviewSha ?? 'none'}`,
    `- **Comments:** ${comments.length}`,
  ];

  appendRoundMarkdownBody(lines, { comments, generalNote, diffFilePaths });
  return `${lines.join('\n')}\n`;
}

/**
 * Renders a deterministic Markdown preview for the Send Review modal using the
 * same grouping, sorting, and fence-escaping rules as `renderRoundMarkdown`.
 *
 * @param {{
 *   comments?: Array<{ id?: string, filePath?: string, side?: string, lineNumber?: number, endLineNumber?: number, quote?: string, body?: string, source?: string, severity?: string, category?: string }>,
 *   generalNote?: string,
 *   diffFilePaths?: ReadonlySet<string> | Iterable<string> | null,
 * }} opts
 * @returns {string}
 */
export function buildRoundMarkdownPreview({
  comments = [],
  generalNote = '',
  diffFilePaths = null,
}) {
  const lines = ['# Review Feedback Preview', '', `- **Comments:** ${comments.length}`];
  appendRoundMarkdownBody(lines, { comments, generalNote, diffFilePaths });
  return lines.join('\n');
}
