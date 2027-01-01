export type CommentAuthor = 'human' | 'agent';
export type CommentTriageStatus = 'proposed' | 'approved' | 'dismissed';
export type CommentSeverity = 'critical' | 'warning' | 'suggestion' | 'note';

export interface CommentClassificationInput {
  parentId?: string | null;
  author?: CommentAuthor;
  triageStatus?: CommentTriageStatus;
  resolved?: boolean;
  roundId?: string | null;
}

export interface CommentMetadata {
  author?: CommentAuthor;
  triageStatus?: CommentTriageStatus;
  source?: string;
  severity?: CommentSeverity;
  category?: string;
  fingerprint?: string;
  parentId?: string | null;
  resolvedBy?: CommentAuthor | null;
}

export const VALID_AUTHORS: readonly CommentAuthor[];
export const VALID_TRIAGE_STATUSES: readonly CommentTriageStatus[];
export const VALID_SEVERITIES: readonly CommentSeverity[];

export function isTopLevelComment(comment: CommentClassificationInput | null | undefined): boolean;

export function isAgentReply(comment: CommentClassificationInput | null | undefined): boolean;

export function isProposedComment(comment: CommentClassificationInput | null | undefined): boolean;

export function isDismissedComment(comment: CommentClassificationInput | null | undefined): boolean;

export function isRoundEligibleComment(
  comment: CommentClassificationInput | null | undefined,
): boolean;

export function isSendableComment(comment: CommentClassificationInput | null | undefined): boolean;

export function isActiveUnresolvedComment(
  comment: CommentClassificationInput | null | undefined,
): boolean;

export function normalizeCommentMetadata(
  raw: Record<string, unknown> | null | undefined,
): CommentMetadata;
