import type {
  DiffFileSummary,
  ReviewComment,
  ReviewRound,
} from '../api/types';

export type StatusBadgeKey =
  | 'statusA'
  | 'statusM'
  | 'statusD'
  | 'statusR'
  | 'statusC'
  | 'statusU';

export function statusBadgeKey(
  status: DiffFileSummary['status'],
): StatusBadgeKey {
  switch (status) {
    case 'A':
      return 'statusA';
    case 'M':
      return 'statusM';
    case 'D':
      return 'statusD';
    case 'R':
      return 'statusR';
    case 'C':
      return 'statusC';
    default:
      return 'statusU';
  }
}

export function formatRoundStatus(status: ReviewRound['status']): string {
  switch (status) {
    case 'open':
      return 'Open';
    case 'awaiting_reply':
      return 'Awaiting reply';
    case 'completed':
      return 'Completed';
    case 'exported':
      return 'Exported';
    case 'failed':
      return 'Failed';
  }
}

export function getErrorMessage(
  err: unknown,
  fallback = 'Action failed. Please try again.',
): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

export function buildCodeFence(text: string): string {
  const matches = text.match(/`+/g);
  let maxLen = 2;
  if (matches) {
    for (const run of matches) {
      if (run.length > maxLen) maxLen = run.length;
    }
  }
  return '`'.repeat(maxLen + 1);
}

export function formatCommentLocation(
  comment: Pick<
    ReviewComment,
    'filePath' | 'side' | 'lineNumber' | 'endLineNumber'
  >,
): string {
  if (!comment.filePath) return 'General comment';
  if (comment.lineNumber <= 0) return `${comment.filePath} (file)`;
  const range =
    comment.endLineNumber && comment.endLineNumber > comment.lineNumber
      ? `${comment.lineNumber}-${comment.endLineNumber}`
      : `${comment.lineNumber}`;
  return `${comment.filePath}:${range} (${comment.side})`;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildRoundMarkdownPreview(opts: {
  comments: ReviewComment[];
  generalNote: string;
}): string {
  const { comments, generalNote } = opts;
  const lines: string[] = [
    '# Review Feedback Preview',
    '',
    `- **Comments:** ${comments.length}`,
  ];

  const trimmedNote = generalNote.trim();
  if (trimmedNote) {
    lines.push('', '## General Note', '', trimmedNote);
  }

  const general = comments
    .filter((c) => !c.filePath)
    .sort(
      (a, b) =>
        compareStrings(a.createdAt, b.createdAt) || compareStrings(a.id, b.id),
    );
  const fileLevel = comments
    .filter((c) => c.filePath && c.lineNumber <= 0)
    .sort(
      (a, b) =>
        compareStrings(a.filePath, b.filePath) ||
        compareStrings(a.createdAt, b.createdAt) ||
        compareStrings(a.id, b.id),
    );
  const lineLevel = comments
    .filter((c) => c.filePath && c.lineNumber > 0)
    .sort(
      (a, b) =>
        compareStrings(a.filePath, b.filePath) ||
        a.lineNumber - b.lineNumber ||
        compareStrings(a.createdAt, b.createdAt) ||
        (a.endLineNumber ?? a.lineNumber) - (b.endLineNumber ?? b.lineNumber) ||
        compareStrings(a.side, b.side) ||
        compareStrings(a.id, b.id),
    );

  if (general.length > 0) {
    lines.push('', '## General Comments', '');
    for (const comment of general) {
      lines.push(`- ${comment.body.trim()}`);
    }
  }

  if (fileLevel.length > 0) {
    lines.push('', '## File-Level Comments');
    let currentFile: string | null = null;
    for (const comment of fileLevel) {
      if (comment.filePath !== currentFile) {
        currentFile = comment.filePath;
        lines.push('', `### \`${currentFile}\``, '');
      }
      lines.push(`- ${comment.body.trim()}`);
    }
  }

  if (lineLevel.length > 0) {
    lines.push('', '## Line Comments');
    for (const comment of lineLevel) {
      const range =
        comment.endLineNumber && comment.endLineNumber > comment.lineNumber
          ? `${comment.lineNumber}-${comment.endLineNumber}`
          : `${comment.lineNumber}`;
      lines.push('', `### ${comment.filePath}:${range} (${comment.side})`, '');
      if (comment.quote) {
        const fence = buildCodeFence(comment.quote);
        lines.push(fence, comment.quote, fence, '');
      }
      lines.push(comment.body.trim());
    }
  }

  return lines.join('\n');
}
