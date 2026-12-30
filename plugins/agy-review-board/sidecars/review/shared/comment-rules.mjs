export const VALID_AUTHORS = Object.freeze(['human', 'agent']);
export const VALID_TRIAGE_STATUSES = Object.freeze(['proposed', 'approved', 'dismissed']);
export const VALID_SEVERITIES = Object.freeze(['critical', 'warning', 'suggestion', 'note']);

/**
 * Returns true when `comment` is a top-level comment (no `parentId`).
 *
 * @param {object | null | undefined} comment
 * @returns {boolean}
 */
export function isTopLevelComment(comment) {
  return !comment?.parentId;
}

/**
 * Returns true when `comment` is an agent-authored reply linked to a parent comment.
 *
 * @param {object | null | undefined} comment
 * @returns {boolean}
 */
export function isAgentReply(comment) {
  return Boolean(comment?.parentId) && comment?.author === 'agent';
}

/**
 * Returns true when `comment` is a top-level comment awaiting triage (`triageStatus === 'proposed'`).
 *
 * @param {object | null | undefined} comment
 * @returns {boolean}
 */
export function isProposedComment(comment) {
  return isTopLevelComment(comment) && comment?.triageStatus === 'proposed';
}

/**
 * Returns true when `comment` is a top-level dismissed finding (`triageStatus === 'dismissed'`).
 *
 * @param {object | null | undefined} comment
 * @returns {boolean}
 */
export function isDismissedComment(comment) {
  return isTopLevelComment(comment) && comment?.triageStatus === 'dismissed';
}

/**
 * Returns true when `comment` is eligible to be included in a review round
 * (top-level human comment or approved AI finding; excludes replies, proposed, and dismissed items).
 *
 * @param {object | null | undefined} comment
 * @returns {boolean}
 */
export function isRoundEligibleComment(comment) {
  if (!comment || typeof comment !== 'object') return false;
  return (
    isTopLevelComment(comment) &&
    !isAgentReply(comment) &&
    !isProposedComment(comment) &&
    !isDismissedComment(comment)
  );
}

/**
 * Returns true when `comment` is eligible for default sending in the next review round
 * (round-eligible, unresolved, and not yet assigned to a round).
 *
 * @param {object | null | undefined} comment
 * @returns {boolean}
 */
export function isSendableComment(comment) {
  return (
    isRoundEligibleComment(comment) && !comment?.resolved && (comment?.roundId ?? null) === null
  );
}

/**
 * Returns true when `comment` counts as an active unresolved review item
 * (round-eligible and not yet resolved).
 *
 * @param {object | null | undefined} comment
 * @returns {boolean}
 */
export function isActiveUnresolvedComment(comment) {
  return isRoundEligibleComment(comment) && !comment?.resolved;
}

/**
 * Extracts and validates optional comment metadata fields.
 * Invalid, empty, or unrecognized values are omitted.
 *
 * @param {object | null | undefined} raw
 * @returns {{
 *   author?: 'human' | 'agent',
 *   triageStatus?: 'proposed' | 'approved' | 'dismissed',
 *   source?: string,
 *   severity?: 'critical' | 'warning' | 'suggestion' | 'note',
 *   category?: string,
 *   fingerprint?: string,
 *   parentId?: string | null,
 *   resolvedBy?: 'human' | 'agent' | null,
 * }}
 */
export function normalizeCommentMetadata(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};

  if (typeof raw.author === 'string' && VALID_AUTHORS.includes(raw.author)) {
    out.author = raw.author;
  }
  if (typeof raw.triageStatus === 'string' && VALID_TRIAGE_STATUSES.includes(raw.triageStatus)) {
    out.triageStatus = raw.triageStatus;
  }
  if (typeof raw.source === 'string') {
    const source = raw.source.trim();
    if (source.length > 0) out.source = source;
  }
  if (typeof raw.severity === 'string' && VALID_SEVERITIES.includes(raw.severity)) {
    out.severity = raw.severity;
  }
  if (typeof raw.category === 'string') {
    const category = raw.category.trim();
    if (category.length > 0) out.category = category;
  }
  if (typeof raw.fingerprint === 'string') {
    const fingerprint = raw.fingerprint.trim();
    if (fingerprint.length > 0) out.fingerprint = fingerprint;
  }
  if (raw.parentId === null) {
    out.parentId = null;
  } else if (typeof raw.parentId === 'string') {
    const parentId = raw.parentId.trim();
    if (parentId.length > 0) out.parentId = parentId;
  }
  if (raw.resolvedBy === null) {
    out.resolvedBy = null;
  } else if (typeof raw.resolvedBy === 'string' && VALID_AUTHORS.includes(raw.resolvedBy)) {
    out.resolvedBy = raw.resolvedBy;
  }

  return out;
}
