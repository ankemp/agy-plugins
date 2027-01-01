import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewComment } from '../api/types';
import {
  focusCommentElement,
  formatCommentJumpAnnouncement,
  formatCommentStatus,
  isEditableActiveElement,
} from './commentJumpA11y';
import type { NavigableComment } from './commentNav';

function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id: overrides.id ?? 'c-1',
    filePath: overrides.filePath ?? 'src/app.ts',
    lineNumber: overrides.lineNumber ?? 42,
    side: overrides.side ?? 'additions',
    quote: overrides.quote ?? '',
    anchor: overrides.anchor ?? { before: [], after: [] },
    body: overrides.body ?? 'Check null guard',
    author: overrides.author ?? 'human',
    createdAt: overrides.createdAt ?? '2026-12-31T00:00:00Z',
    resolved: overrides.resolved ?? false,
    roundId: overrides.roundId ?? null,
    ...overrides,
  };
}

function makeNavItem(
  commentOverrides: Partial<ReviewComment> = {},
  itemOverrides: Partial<NavigableComment> = {},
): NavigableComment {
  const comment = makeComment(commentOverrides);
  return {
    comment,
    bucket: itemOverrides.bucket ?? 'file-inline',
    fileKey: itemOverrides.fileKey !== undefined ? itemOverrides.fileKey : comment.filePath || null,
    filePath: itemOverrides.filePath !== undefined ? itemOverrides.filePath : comment.filePath,
    resolvedLine:
      itemOverrides.resolvedLine !== undefined
        ? itemOverrides.resolvedLine
        : comment.lineNumber > 0
          ? comment.lineNumber
          : null,
    side: itemOverrides.side ?? comment.side,
  };
}

describe('commentJumpA11y', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('focuses comment elements with preventScroll=true and skips when an editable element is focused', () => {
    const card = document.createElement('div');
    card.tabIndex = -1;
    document.body.appendChild(card);
    const focusSpy = vi.spyOn(card, 'focus');

    expect(focusCommentElement(card)).toBe(true);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(card);

    // Do not steal focus from an active composer or edit textarea.
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    textarea.focus();
    expect(isEditableActiveElement()).toBe(true);

    focusSpy.mockClear();
    expect(focusCommentElement(card)).toBe(false);
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(textarea);
  });

  it('formats comment status across proposed, dismissed, agent resolved, resolved, and unresolved', () => {
    expect(formatCommentStatus(makeComment({ triageStatus: 'proposed' }))).toBe('proposed');
    expect(formatCommentStatus(makeComment({ triageStatus: 'dismissed' }))).toBe('dismissed');
    expect(formatCommentStatus(makeComment({ resolved: true, resolvedBy: 'agent' }))).toBe(
      'agent resolved',
    );
    expect(formatCommentStatus(makeComment({ resolved: true }))).toBe('resolved');
    expect(formatCommentStatus(makeComment({ resolved: false }))).toBe('unresolved');
  });

  it('formats jump announcements with index, file/General, optional line, and status', () => {
    expect(
      formatCommentJumpAnnouncement({
        item: makeNavItem({ filePath: 'src/app.ts', lineNumber: 42, triageStatus: 'proposed' }),
        currentIndex: 1,
        scopedCount: 5,
      }),
    ).toBe('Comment 2 of 5: src/app.ts, line 42, proposed');

    expect(
      formatCommentJumpAnnouncement({
        item: makeNavItem(
          { filePath: '', lineNumber: 0, resolved: false },
          { bucket: 'general', fileKey: null, filePath: '', resolvedLine: null },
        ),
        currentIndex: 0,
        scopedCount: 3,
      }),
    ).toBe('Comment 1 of 3: General, unresolved');

    expect(
      formatCommentJumpAnnouncement({
        item: makeNavItem(
          { filePath: 'README.md', lineNumber: 0, resolved: true },
          { bucket: 'file-level', resolvedLine: null },
        ),
        currentIndex: 2,
        scopedCount: 4,
      }),
    ).toBe('Comment 3 of 4: README.md, resolved');

    expect(
      formatCommentJumpAnnouncement({
        item: null,
        currentIndex: -1,
        scopedCount: 5,
      }),
    ).toBe('');
  });
});
