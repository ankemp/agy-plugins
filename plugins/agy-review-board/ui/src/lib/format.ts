import type { DiffFileSummary, ReviewComment, ReviewRound } from '../api/types';

export type StatusBadgeKey = 'statusA' | 'statusM' | 'statusD' | 'statusR' | 'statusC' | 'statusU';

export function statusBadgeKey(status: DiffFileSummary['status']): StatusBadgeKey {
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

export function formatShortTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export {
  isActiveUnresolvedComment,
  isAgentReply,
  isDismissedComment,
  isProposedComment,
  isRoundEligibleComment,
  isSendableComment,
  isTopLevelComment,
} from '../../../sidecars/review/shared/comment-rules';
export {
  buildCodeFence,
  buildRoundMarkdownPreview,
} from '../../../sidecars/review/shared/round-markdown';

export function formatLineSpan(start: number, end?: number): string {
  const hi = end ?? start;
  return hi > start ? `L${start}\u2013L${hi}` : `L${start}`;
}

export function formatCommentLocation(
  comment: Pick<ReviewComment, 'filePath' | 'side' | 'lineNumber' | 'endLineNumber'>,
  options: { isOutsideDiff?: boolean } = {},
): string {
  if (!comment.filePath) return 'General comment';
  const outsideSuffix = options.isOutsideDiff ? ' (outside diff)' : '';
  if (comment.lineNumber <= 0) return `${comment.filePath} (file)${outsideSuffix}`;
  const range =
    comment.endLineNumber && comment.endLineNumber > comment.lineNumber
      ? `${comment.lineNumber}-${comment.endLineNumber}`
      : `${comment.lineNumber}`;
  return `${comment.filePath}:${range} (${comment.side})${outsideSuffix}`;
}

export const EMPTY_TURN_PROMPT_LABEL = '(Automated / subagent turn)';

export function formatTurnPrompt(
  prompt: string | null | undefined,
  opts?: { preserveWhitespace?: boolean },
): string {
  const raw = typeof prompt === 'string' ? prompt : '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return EMPTY_TURN_PROMPT_LABEL;
  return opts?.preserveWhitespace ? raw : trimmed;
}

export function areCommentArraysShallowEqual(
  prev: ReviewComment[],
  next: ReviewComment[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (
      a.id !== b.id ||
      a.body !== b.body ||
      a.resolved !== b.resolved ||
      a.resolvedBy !== b.resolvedBy ||
      a.roundId !== b.roundId ||
      a.lineNumber !== b.lineNumber ||
      a.endLineNumber !== b.endLineNumber ||
      a.side !== b.side ||
      a.quote !== b.quote ||
      a.triageStatus !== b.triageStatus ||
      a.author !== b.author ||
      a.source !== b.source ||
      a.severity !== b.severity ||
      a.category !== b.category ||
      a.parentId !== b.parentId
    ) {
      return false;
    }
  }
  return true;
}
