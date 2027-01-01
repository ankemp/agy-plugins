import type { ReviewComment } from '../api/types';
import type { NavigableComment } from './commentNav';
import { isDismissedComment, isProposedComment } from './format';

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="combobox"], [role="listbox"], [data-combobox-open="true"]';

/**
 * Returns true if the given element (defaulting to `document.activeElement`)
 * is an editable control where stealing focus would disrupt user input.
 */
export function isEditableActiveElement(
  activeEl: Element | null = typeof document !== 'undefined' ? document.activeElement : null,
): boolean {
  if (!activeEl || !(activeEl instanceof HTMLElement)) return false;
  const tag = activeEl.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (activeEl.isContentEditable) return true;
  return Boolean(activeEl.closest(EDITABLE_SELECTOR));
}

/**
 * Moves programmatic focus onto a jumped comment element without fighting
 * virtualizer scroll alignment and without stealing focus from an active
 * comment composer or edit textarea.
 */
export function focusCommentElement(el: HTMLElement | null): boolean {
  if (!el || typeof el.focus !== 'function') return false;
  if (isEditableActiveElement()) return false;
  el.focus({ preventScroll: true });
  return true;
}

/**
 * Formats a review comment's triage or resolution state for screen-reader announcements.
 */
export function formatCommentStatus(comment: ReviewComment): string {
  if (isProposedComment(comment)) return 'proposed';
  if (isDismissedComment(comment)) return 'dismissed';
  if (comment.resolved && comment.resolvedBy === 'agent') return 'agent resolved';
  if (comment.resolved) return 'resolved';
  return 'unresolved';
}

export interface CommentJumpAnnouncementParams {
  item: NavigableComment | null;
  currentIndex: number;
  scopedCount: number;
}

/**
 * Builds a polite live-region announcement for the active jumped comment,
 * including position (`Comment X of Y`), file path or General scope, line
 * number when available, and triage/resolution status.
 */
export function formatCommentJumpAnnouncement({
  item,
  currentIndex,
  scopedCount,
}: CommentJumpAnnouncementParams): string {
  const hasPosition = currentIndex >= 0 && scopedCount > 0;
  if (!item) {
    return hasPosition ? `Comment ${currentIndex + 1} of ${scopedCount}` : '';
  }

  const location = item.filePath
    ? item.resolvedLine !== null && item.resolvedLine > 0
      ? `${item.filePath}, line ${item.resolvedLine}`
      : item.filePath
    : 'General';
  const status = formatCommentStatus(item.comment);

  if (hasPosition) {
    return `Comment ${currentIndex + 1} of ${scopedCount}: ${location}, ${status}`;
  }
  return `Comment: ${location}, ${status}`;
}
