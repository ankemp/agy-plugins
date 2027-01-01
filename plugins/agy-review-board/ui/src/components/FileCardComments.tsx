import { useCallback, useMemo, useRef, type ReactElement, type ReactNode } from 'react';
import type { CommentAnchor, CommentSide, ReviewComment, TriageAction } from '../api/types';
import {
  formatLineSpan,
  isActiveUnresolvedComment,
  isProposedComment,
  isRoundEligibleComment,
} from '../lib/format';
import { CommentComposer } from './CommentComposer';
import { CommentItem } from './CommentItem';
import commentStyles from './commentPrimitives.module.css';
import { CommentThread, type CommentThreadData } from './CommentThread';
import workspaceStyles from './DiffWorkspace.module.css';

export type CommentMetaLineMode = 'none' | 'line' | 'orphan';

export function renderCommentMeta(
  comment: ReviewComment,
  lineMode: CommentMetaLineMode = 'none',
): ReactNode {
  const showLinePill = lineMode === 'orphan' || (lineMode === 'line' && comment.lineNumber > 0);

  return (
    <>
      {showLinePill ? (
        <span className={`${workspaceStyles.pill} ${workspaceStyles.pillWarning}`}>
          {lineMode === 'orphan'
            ? `Was ${comment.side === 'additions' ? '+' : '\u2212'}${formatLineSpan(
                comment.lineNumber,
                comment.endLineNumber,
              )}`
            : formatLineSpan(comment.lineNumber, comment.endLineNumber)}
        </span>
      ) : null}
      {comment.roundId ? (
        <span className={`${workspaceStyles.pill} ${workspaceStyles.pillPurple}`}>
          {comment.roundId}
        </span>
      ) : null}
      {comment.resolved && comment.resolvedBy !== 'agent' ? (
        <span className={`${workspaceStyles.pill} ${workspaceStyles.pillSuccess}`}>Resolved</span>
      ) : null}
    </>
  );
}

const EMPTY_REPLIES_MAP: ReadonlyMap<string, ReviewComment[]> = new Map();

export function useRepliesByParentId(
  fileReplies?: ReviewComment[],
  fallbackRepliesByParentId?: ReadonlyMap<string, ReviewComment[]>,
): ReadonlyMap<string, ReviewComment[]> {
  return useMemo<ReadonlyMap<string, ReviewComment[]>>(() => {
    if (!fileReplies) {
      return fallbackRepliesByParentId ?? EMPTY_REPLIES_MAP;
    }
    if (fileReplies.length === 0) {
      return EMPTY_REPLIES_MAP;
    }
    const map = new Map<string, ReviewComment[]>();
    for (const reply of fileReplies) {
      if (!reply.parentId) continue;
      let list = map.get(reply.parentId);
      if (!list) {
        list = [];
        map.set(reply.parentId, list);
      }
      list.push(reply);
    }
    return map;
  }, [fileReplies, fallbackRepliesByParentId]);
}

export interface AddFileCommentInput {
  filePath: string;
  side: CommentSide;
  lineNumber: number;
  endLineNumber?: number;
  quote: string;
  anchor: CommentAnchor;
  body: string;
}

export interface InlineDraftComment {
  side?: CommentSide;
  startLine: number;
  endLine: number;
  quote: string;
  anchor: CommentAnchor;
}

export interface FileAnnotationMetadata<TDraft extends InlineDraftComment = InlineDraftComment> {
  thread?: CommentThreadData;
  draft?: TDraft;
}

export interface UseFileAnnotationRendererOptions {
  filePath: string;
  repliesByParentId: ReadonlyMap<string, ReviewComment[]>;
  highlightedCommentId: string | null;
  hideSideBadge?: boolean;
  defaultSide?: CommentSide;
  keyPrefix?: string;
  showSideInComposerLabel?: boolean;
  onClearDraft: () => void;
  onAddComment: (input: AddFileCommentInput) => Promise<void> | void;
  onUpdateComment: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDeleteComment: (id: string) => Promise<void> | void;
  onTriageComment?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
}

export function useFileAnnotationRenderer<TDraft extends InlineDraftComment = InlineDraftComment>({
  filePath,
  repliesByParentId,
  highlightedCommentId,
  hideSideBadge = false,
  defaultSide,
  keyPrefix,
  showSideInComposerLabel = false,
  onClearDraft,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onTriageComment,
}: UseFileAnnotationRendererOptions): (annotation: {
  metadata: FileAnnotationMetadata<TDraft>;
}) => ReactElement {
  const handlersRef = useRef({
    onClearDraft,
    onAddComment,
    onUpdateComment,
    onDeleteComment,
    onTriageComment,
  });
  handlersRef.current = {
    onClearDraft,
    onAddComment,
    onUpdateComment,
    onDeleteComment,
    onTriageComment,
  };

  return useCallback(
    (annotation: { metadata: FileAnnotationMetadata<TDraft> }) => {
      const { thread, draft: annotationDraft } = annotation.metadata;
      const anchorComment = thread?.comments[thread.comments.length - 1];
      const draftSide: CommentSide = annotationDraft?.side ?? defaultSide ?? 'additions';
      const draftSidePrefix = showSideInComposerLabel
        ? draftSide === 'additions'
          ? '+'
          : '\u2212'
        : '';

      return (
        <div>
          {thread ? (
            <CommentThread
              key={
                keyPrefix
                  ? `${keyPrefix}:${thread.lineNumber}`
                  : `${thread.side}:${thread.lineNumber}`
              }
              thread={thread}
              repliesByParentId={repliesByParentId}
              hideSideBadge={hideSideBadge}
              highlightedCommentId={highlightedCommentId}
              onTriage={
                handlersRef.current.onTriageComment
                  ? (id, action, body) =>
                      body !== undefined
                        ? handlersRef.current.onTriageComment?.(id, action, body)
                        : handlersRef.current.onTriageComment?.(id, action)
                  : undefined
              }
              onReply={async (body) => {
                if (!anchorComment) return;
                await handlersRef.current.onAddComment({
                  filePath,
                  side: defaultSide ?? thread.side,
                  lineNumber: anchorComment.resolvedLineNumber || anchorComment.lineNumber,
                  endLineNumber: anchorComment.resolvedEndLineNumber || anchorComment.endLineNumber,
                  quote: anchorComment.quote,
                  anchor: anchorComment.anchor,
                  body,
                });
              }}
              onResolveToggle={(id, resolved) =>
                handlersRef.current.onUpdateComment(id, { resolved })
              }
              onEdit={(id, body) => handlersRef.current.onUpdateComment(id, { body })}
              onDelete={(id) => handlersRef.current.onDeleteComment(id)}
            />
          ) : null}

          {annotationDraft ? (
            <CommentComposer
              key={
                keyPrefix
                  ? `${keyPrefix}-draft:${annotationDraft.startLine}:${annotationDraft.endLine}`
                  : `${draftSide}:${annotationDraft.startLine}:${annotationDraft.endLine}`
              }
              className={workspaceStyles.inlineComposerSlot}
              label={`Comment on ${draftSidePrefix}${formatLineSpan(
                annotationDraft.startLine,
                annotationDraft.endLine,
              )}`}
              placeholder="Leave a review comment on the selected lines\u2026"
              submitLabel="Add comment"
              onCancel={() => handlersRef.current.onClearDraft()}
              onSubmit={async (body) => {
                await handlersRef.current.onAddComment({
                  filePath,
                  side: draftSide,
                  lineNumber: annotationDraft.startLine,
                  endLineNumber:
                    annotationDraft.endLine > annotationDraft.startLine
                      ? annotationDraft.endLine
                      : undefined,
                  quote: annotationDraft.quote,
                  anchor: annotationDraft.anchor,
                  body,
                });
                handlersRef.current.onClearDraft();
              }}
            />
          ) : null}
        </div>
      );
    },
    [
      defaultSide,
      filePath,
      hideSideBadge,
      highlightedCommentId,
      keyPrefix,
      repliesByParentId,
      showSideInComposerLabel,
    ],
  );
}

export interface FileCommentStatusBadgesProps {
  comments: ReviewComment[];
  showTooltips?: boolean;
}

export function FileCommentStatusBadges({
  comments,
  showTooltips = false,
}: FileCommentStatusBadgesProps) {
  const proposedCount = useMemo(() => comments.filter(isProposedComment).length, [comments]);
  const openCount = useMemo(() => comments.filter(isActiveUnresolvedComment).length, [comments]);
  const eligible = useMemo(() => comments.filter(isRoundEligibleComment), [comments]);
  const allEligibleResolved =
    eligible.length > 0 && proposedCount === 0 && eligible.every((c) => c.resolved);
  const allAgentResolved = allEligibleResolved && eligible.every((c) => c.resolvedBy === 'agent');

  return (
    <>
      {proposedCount > 0 ? (
        <span className={`${commentStyles.badge} ${commentStyles.proposedBadge}`}>
          {proposedCount} proposed
        </span>
      ) : null}

      {openCount > 0 ? (
        <span
          className={`${workspaceStyles.pill} ${workspaceStyles.pillWarning}`}
          title={
            showTooltips ? `${openCount} unresolved / ${comments.length} total comments` : undefined
          }
        >
          {openCount} open
        </span>
      ) : allEligibleResolved ? (
        allAgentResolved ? (
          <span className={`${commentStyles.badge} ${commentStyles.agentResolvedBadge}`}>
            Agent resolved
          </span>
        ) : (
          <span
            className={`${workspaceStyles.pill} ${workspaceStyles.pillSuccess}`}
            title={showTooltips ? `${eligible.length} resolved comments` : undefined}
          >
            {eligible.length} resolved
          </span>
        )
      ) : null}
    </>
  );
}

export interface FileCommentsStripProps {
  filePath: string;
  comments: ReviewComment[];
  repliesByParentId: ReadonlyMap<string, ReviewComment[]>;
  highlightedCommentId: string | null;
  showComposer: boolean;
  onCloseComposer: () => void;
  onAddComment: (input: AddFileCommentInput) => Promise<void> | void;
  onUpdateComment: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDeleteComment: (id: string) => Promise<void> | void;
  onTriageComment?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
  renderMeta?: (comment: ReviewComment) => ReactNode;
}

export function FileCommentsStrip({
  filePath,
  comments,
  repliesByParentId,
  highlightedCommentId,
  showComposer,
  onCloseComposer,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onTriageComment,
  renderMeta = (comment) => renderCommentMeta(comment),
}: FileCommentsStripProps) {
  if (comments.length === 0 && !showComposer) {
    return null;
  }

  return (
    <div className={workspaceStyles.fileCommentsStrip}>
      {comments.length > 0 ? (
        <div className={workspaceStyles.simpleCommentList}>
          {comments.map((comment) => (
            <CommentItem
              key={comment.id}
              comment={comment}
              variant="card"
              isHighlighted={highlightedCommentId === comment.id}
              replies={repliesByParentId.get(comment.id)}
              onTriage={onTriageComment}
              meta={renderMeta(comment)}
              onUpdate={onUpdateComment}
              onDelete={onDeleteComment}
            />
          ))}
        </div>
      ) : null}

      {showComposer ? (
        <CommentComposer
          label={`File comment on ${filePath}`}
          placeholder="Leave a comment about this file as a whole\u2026"
          submitLabel="Add file comment"
          onCancel={onCloseComposer}
          onSubmit={async (body) => {
            await onAddComment({
              filePath,
              side: 'additions',
              lineNumber: 0,
              quote: '',
              anchor: { before: [], after: [] },
              body,
            });
            onCloseComposer();
          }}
        />
      ) : null}
    </div>
  );
}

export interface OrphanedCommentsBannerProps {
  comments: ReviewComment[];
  heading: string;
  expanded: boolean;
  onToggleExpanded: () => void;
  repliesByParentId: ReadonlyMap<string, ReviewComment[]>;
  highlightedCommentId: string | null;
  onUpdateComment: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDeleteComment: (id: string) => Promise<void> | void;
  onTriageComment?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
  renderMeta?: (comment: ReviewComment) => ReactNode;
}

export function OrphanedCommentsBanner({
  comments,
  heading,
  expanded,
  onToggleExpanded,
  repliesByParentId,
  highlightedCommentId,
  onUpdateComment,
  onDeleteComment,
  onTriageComment,
  renderMeta = (comment) => renderCommentMeta(comment, 'orphan'),
}: OrphanedCommentsBannerProps) {
  if (comments.length === 0) {
    return null;
  }

  return (
    <div className={workspaceStyles.orphanedBanner}>
      <div className={workspaceStyles.orphanedHeader}>
        <button
          type="button"
          className={workspaceStyles.orphanedTitleBtn}
          aria-expanded={expanded}
          onClick={onToggleExpanded}
        >
          <span className={workspaceStyles.chevron} aria-hidden="true">
            {expanded ? '\u25be' : '\u25b8'}
          </span>
          <span>{heading}</span>
        </button>
      </div>
      {expanded ? (
        <div className={workspaceStyles.orphanedList}>
          {comments.map((comment) => (
            <CommentItem
              key={comment.id}
              comment={comment}
              variant="orphan"
              isHighlighted={highlightedCommentId === comment.id}
              replies={repliesByParentId.get(comment.id)}
              onTriage={onTriageComment}
              meta={renderMeta(comment)}
              beforeBody={
                comment.quote ? (
                  <pre className={workspaceStyles.quotePre}>{comment.quote}</pre>
                ) : null
              }
              onUpdate={onUpdateComment}
              onDelete={onDeleteComment}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
