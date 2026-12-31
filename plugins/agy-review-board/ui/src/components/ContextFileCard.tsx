import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  File,
  type FileContents,
  type LineAnnotation,
  type SelectedLineRange,
} from '@pierre/diffs/react';
import type {
  AnchoredComment,
  CommentAnchor,
  CommentSide,
  ContextFileLoadState,
  ContextFileSummary,
  DiffTheme,
  ReviewComment,
  TriageAction,
} from '../api/types';
import { extractRawQuoteAndAnchor, reanchorRawFileComments } from '../lib/anchor';
import {
  areCommentArraysShallowEqual,
  isActiveUnresolvedComment,
  isProposedComment,
  isRoundEligibleComment,
} from '../lib/format';
import { buildBaseFileOptions } from '../lib/pierreConfig';
import { CommentComposer } from './CommentComposer';
import { CommentItem } from './CommentItem';
import commentStyles from './commentPrimitives.module.css';
import { CommentThread, type CommentThreadData } from './CommentThread';
import styles from './ContextFileCard.module.css';
import controls from './controls.module.css';
import { DiffErrorBoundary } from './DiffErrorBoundary';
import workspaceStyles from './DiffWorkspace.module.css';

export type { ContextFileLoadState } from '../api/types';

export interface ContextAddCommentInput {
  filePath: string;
  side: CommentSide;
  lineNumber: number;
  endLineNumber?: number;
  quote: string;
  anchor: CommentAnchor;
  body: string;
}

export interface ContextFileCardProps {
  domId: string;
  summary: ContextFileSummary;
  loadState: ContextFileLoadState;
  onRequestLoad: (filePath: string) => void;
  registerObserveNode?: (
    selectionKey: string,
    node: HTMLElement | null,
    kind?: 'patch' | 'image' | 'context',
  ) => void;
  theme: DiffTheme;
  comments: ReviewComment[];
  fileReplies?: ReviewComment[];
  repliesByParentId?: ReadonlyMap<string, ReviewComment[]>;
  canComment: boolean;
  isActive: boolean;
  highlightedCommentId?: string | null;
  forceExpandSeq?: number;
  forceExpandOrphansSeq?: number;
  onAddComment: (input: ContextAddCommentInput) => Promise<void> | void;
  onUpdateComment: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDeleteComment: (id: string) => Promise<void> | void;
  onTriageComment?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
}

const EMPTY_REPLIES_MAP: ReadonlyMap<string, ReviewComment[]> = new Map();

function areContextFileCardPropsEqual(
  prev: ContextFileCardProps,
  next: ContextFileCardProps,
): boolean {
  return (
    prev.domId === next.domId &&
    prev.summary.path === next.summary.path &&
    prev.summary.exists === next.summary.exists &&
    prev.summary.isBinary === next.summary.isBinary &&
    prev.summary.sizeBytes === next.summary.sizeBytes &&
    (prev.loadState === next.loadState ||
      (prev.loadState.status === next.loadState.status &&
        prev.loadState.data === next.loadState.data &&
        prev.loadState.error === next.loadState.error)) &&
    prev.theme === next.theme &&
    prev.canComment === next.canComment &&
    prev.isActive === next.isActive &&
    prev.highlightedCommentId === next.highlightedCommentId &&
    prev.forceExpandSeq === next.forceExpandSeq &&
    prev.forceExpandOrphansSeq === next.forceExpandOrphansSeq &&
    (prev.comments === next.comments ||
      areCommentArraysShallowEqual(prev.comments, next.comments)) &&
    (prev.fileReplies === next.fileReplies ||
      (prev.fileReplies !== undefined &&
        next.fileReplies !== undefined &&
        areCommentArraysShallowEqual(prev.fileReplies, next.fileReplies))) &&
    prev.repliesByParentId === next.repliesByParentId &&
    prev.onRequestLoad === next.onRequestLoad &&
    prev.registerObserveNode === next.registerObserveNode &&
    prev.onAddComment === next.onAddComment &&
    prev.onUpdateComment === next.onUpdateComment &&
    prev.onDeleteComment === next.onDeleteComment &&
    prev.onTriageComment === next.onTriageComment
  );
}

interface DraftRawLineComment {
  startLine: number;
  endLine: number;
  quote: string;
  anchor: CommentAnchor;
  selectedRange: SelectedLineRange;
}

interface ContextLineAnnotationPayload {
  thread?: CommentThreadData;
  draft?: DraftRawLineComment;
}

function formatLineSpan(start: number, end?: number): string {
  const hi = end ?? start;
  return hi > start ? `L${start}\u2013L${hi}` : `L${start}`;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function renderContextCommentMeta(comment: ReviewComment, showLine = false) {
  return (
    <>
      {showLine && comment.lineNumber > 0 ? (
        <span className={`${workspaceStyles.pill} ${workspaceStyles.pillWarning}`}>
          {formatLineSpan(comment.lineNumber, comment.endLineNumber)}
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

export const ContextFileCard = memo(function ContextFileCard({
  domId,
  summary,
  loadState,
  onRequestLoad,
  registerObserveNode,
  theme,
  comments,
  fileReplies,
  repliesByParentId,
  canComment,
  isActive,
  highlightedCommentId = null,
  forceExpandSeq = 0,
  forceExpandOrphansSeq = 0,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onTriageComment,
}: ContextFileCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState(true);
  const [fileComposerOpen, setFileComposerOpen] = useState(false);
  const [orphanedExpanded, setOrphanedExpanded] = useState(true);
  const [draft, setDraft] = useState<DraftRawLineComment | null>(null);

  const selectionKey = `context:${summary.path}`;

  useEffect(() => {
    if (isActive) {
      setExpanded(true);
      if (loadState.status === 'idle') {
        onRequestLoad(summary.path);
      }
    }
  }, [isActive, loadState.status, onRequestLoad, summary.path]);

  const prevForceExpandSeqRef = useRef(0);
  const loadStateStatusRef = useRef(loadState.status);
  loadStateStatusRef.current = loadState.status;
  const onRequestLoadRef = useRef(onRequestLoad);
  onRequestLoadRef.current = onRequestLoad;

  useEffect(() => {
    if (forceExpandSeq <= 0 || forceExpandSeq === prevForceExpandSeqRef.current) return;
    prevForceExpandSeqRef.current = forceExpandSeq;
    setExpanded(true);
    if (loadStateStatusRef.current === 'idle') {
      onRequestLoadRef.current(summary.path);
    }
  }, [forceExpandSeq, summary.path]);

  useEffect(() => {
    if (forceExpandOrphansSeq > 0) {
      setOrphanedExpanded(true);
    }
  }, [forceExpandOrphansSeq]);

  useEffect(() => {
    if (registerObserveNode) {
      const el = cardRef.current;
      if (!expanded || isActive || loadState.status !== 'idle' || !el) {
        registerObserveNode(selectionKey, null);
        return;
      }
      registerObserveNode(selectionKey, el, 'context');
      return () => registerObserveNode(selectionKey, null);
    }
    if (expanded && loadState.status === 'idle') {
      onRequestLoad(summary.path);
    }
  }, [
    expanded,
    isActive,
    loadState.status,
    onRequestLoad,
    registerObserveNode,
    selectionKey,
    summary.path,
  ]);

  const data = loadState.status === 'loaded' ? loadState.data : undefined;
  const contents =
    data && !data.isBinary && !data.truncated && !data.missing ? data.contents : null;

  const reanchored = useMemo(
    () => reanchorRawFileComments(comments, contents),
    [comments, contents],
  );

  const threadGroups = useMemo<CommentThreadData[]>(() => {
    const groups = new Map<number, AnchoredComment[]>();
    for (const comment of reanchored.anchored) {
      const lineNumber = comment.resolvedEndLineNumber;
      let list = groups.get(lineNumber);
      if (!list) {
        list = [];
        groups.set(lineNumber, list);
      }
      list.push(comment);
    }
    return Array.from(groups.entries())
      .sort(([a], [b]) => a - b)
      .map(([lineNumber, list]) => ({
        side: 'additions' as const,
        lineNumber,
        comments: list,
      }));
  }, [reanchored.anchored]);

  const lineAnnotations = useMemo<LineAnnotation<ContextLineAnnotationPayload>[]>(() => {
    const merged = new Map<number, LineAnnotation<ContextLineAnnotationPayload>>();

    for (const group of threadGroups) {
      merged.set(group.lineNumber, {
        lineNumber: group.lineNumber,
        metadata: { thread: group },
      });
    }

    if (draft) {
      const existing = merged.get(draft.endLine);
      if (existing) {
        existing.metadata = { ...existing.metadata, draft };
      } else {
        merged.set(draft.endLine, {
          lineNumber: draft.endLine,
          metadata: { draft },
        });
      }
    }

    return Array.from(merged.values());
  }, [draft, threadGroups]);

  const contentsRef = useRef(contents);
  contentsRef.current = contents;

  const handleLineSelectionEnd = useCallback((range: SelectedLineRange | null) => {
    const currentContents = contentsRef.current;
    if (!range || currentContents === null) {
      return;
    }
    const startLine = Math.min(range.start, range.end);
    const endLine = Math.max(range.start, range.end);
    const { quote, anchor } = extractRawQuoteAndAnchor(currentContents, startLine, endLine);
    setDraft({
      startLine,
      endLine,
      quote,
      anchor,
      selectedRange: { start: startLine, end: endLine },
    });
  }, []);

  const fileOptions = useMemo(
    () =>
      buildBaseFileOptions<ContextLineAnnotationPayload>(theme, {
        disableFileHeader: true,
        enableLineSelection: canComment,
        onLineSelectionEnd: handleLineSelectionEnd,
      }),
    [canComment, handleLineSelectionEnd, theme],
  );

  const fileContents = useMemo<FileContents | null>(() => {
    if (contents === null) return null;
    return {
      name: summary.path,
      contents,
    };
  }, [contents, summary.path]);

  const handlersRef = useRef({
    onAddComment,
    onUpdateComment,
    onDeleteComment,
    onTriageComment,
  });
  handlersRef.current = {
    onAddComment,
    onUpdateComment,
    onDeleteComment,
    onTriageComment,
  };

  const localRepliesByParentId = useMemo<ReadonlyMap<string, ReviewComment[]>>(() => {
    if (!fileReplies) {
      return repliesByParentId ?? EMPTY_REPLIES_MAP;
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
  }, [fileReplies, repliesByParentId]);

  const renderAnnotation = useCallback(
    (annotation: LineAnnotation<ContextLineAnnotationPayload>) => {
      const { thread, draft: annotationDraft } = annotation.metadata;
      const anchorComment = thread?.comments[thread.comments.length - 1];

      return (
        <div>
          {thread ? (
            <CommentThread
              key={`ctx:${thread.lineNumber}`}
              thread={thread}
              repliesByParentId={localRepliesByParentId}
              hideSideBadge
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
                  filePath: summary.path,
                  side: 'additions',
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
              key={`ctx-draft:${annotationDraft.startLine}:${annotationDraft.endLine}`}
              className={workspaceStyles.inlineComposerSlot}
              label={`Comment on ${formatLineSpan(annotationDraft.startLine, annotationDraft.endLine)}`}
              placeholder="Leave a review comment on the selected lines\u2026"
              submitLabel="Add comment"
              onCancel={() => setDraft(null)}
              onSubmit={async (body) => {
                await handlersRef.current.onAddComment({
                  filePath: summary.path,
                  side: 'additions',
                  lineNumber: annotationDraft.startLine,
                  endLineNumber:
                    annotationDraft.endLine > annotationDraft.startLine
                      ? annotationDraft.endLine
                      : undefined,
                  quote: annotationDraft.quote,
                  anchor: annotationDraft.anchor,
                  body,
                });
                setDraft(null);
              }}
            />
          ) : null}
        </div>
      );
    },
    [highlightedCommentId, localRepliesByParentId, summary.path],
  );

  const proposedCount = useMemo(() => comments.filter(isProposedComment).length, [comments]);
  const openCount = useMemo(() => comments.filter(isActiveUnresolvedComment).length, [comments]);
  const eligible = useMemo(() => comments.filter(isRoundEligibleComment), [comments]);
  const allEligibleResolved =
    eligible.length > 0 && proposedCount === 0 && eligible.every((c) => c.resolved);
  const allAgentResolved = allEligibleResolved && eligible.every((c) => c.resolvedBy === 'agent');

  const showFileComposer = canComment && fileComposerOpen;
  const hasFileStrip = reanchored.fileLevel.length > 0 || showFileComposer;
  const hasOrphaned = reanchored.orphaned.length > 0;
  const sizeLabel = formatFileSize(data?.sizeBytes ?? summary.sizeBytes);

  return (
    <section
      ref={cardRef}
      id={domId}
      data-file-key={selectionKey}
      data-context-file={summary.path}
      className={`${styles.card} ${isActive ? styles.cardActive : ''}`}
      aria-label={`${summary.path} (outside diff)`}
    >
      <div
        className={`${styles.header} ${
          expanded || hasFileStrip || hasOrphaned ? styles.headerExpanded : ''
        }`}
      >
        <div className={styles.headerLeft}>
          <button
            type="button"
            className={styles.expandBtn}
            aria-expanded={expanded}
            aria-label={expanded ? `Collapse ${summary.path}` : `Expand ${summary.path}`}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? '\u25be' : '\u25b8'}
          </button>

          <span className={styles.contextBadge}>Context</span>

          <span className={styles.filePath} title={summary.path}>
            {summary.path}
          </span>

          {proposedCount > 0 ? (
            <span className={`${commentStyles.badge} ${commentStyles.proposedBadge}`}>
              {proposedCount} proposed
            </span>
          ) : null}

          {openCount > 0 ? (
            <span className={`${workspaceStyles.pill} ${workspaceStyles.pillWarning}`}>
              {openCount} open
            </span>
          ) : allEligibleResolved ? (
            allAgentResolved ? (
              <span className={`${commentStyles.badge} ${commentStyles.agentResolvedBadge}`}>
                Agent resolved
              </span>
            ) : (
              <span className={`${workspaceStyles.pill} ${workspaceStyles.pillSuccess}`}>
                {eligible.length} resolved
              </span>
            )
          ) : null}
        </div>

        <div className={styles.headerRight}>
          {sizeLabel ? <span className={styles.sizeLabel}>{sizeLabel}</span> : null}
          {canComment ? (
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm}`}
              onClick={() => setFileComposerOpen((prev) => !prev)}
            >
              Comment on File
            </button>
          ) : null}
        </div>
      </div>

      {hasFileStrip ? (
        <div className={workspaceStyles.fileCommentsStrip}>
          {reanchored.fileLevel.length > 0 ? (
            <div className={workspaceStyles.simpleCommentList}>
              {reanchored.fileLevel.map((comment) => (
                <CommentItem
                  key={comment.id}
                  comment={comment}
                  variant="card"
                  isHighlighted={highlightedCommentId === comment.id}
                  replies={localRepliesByParentId.get(comment.id)}
                  onTriage={onTriageComment}
                  meta={renderContextCommentMeta(comment)}
                  onUpdate={onUpdateComment}
                  onDelete={onDeleteComment}
                />
              ))}
            </div>
          ) : null}

          {showFileComposer ? (
            <CommentComposer
              label={`File comment on ${summary.path}`}
              placeholder="Leave a comment about this file as a whole\u2026"
              submitLabel="Add file comment"
              onCancel={() => setFileComposerOpen(false)}
              onSubmit={async (body) => {
                await onAddComment({
                  filePath: summary.path,
                  side: 'additions',
                  lineNumber: 0,
                  quote: '',
                  anchor: { before: [], after: [] },
                  body,
                });
                setFileComposerOpen(false);
              }}
            />
          ) : null}
        </div>
      ) : null}

      {hasOrphaned ? (
        <div className={workspaceStyles.orphanedBanner}>
          <div className={workspaceStyles.orphanedHeader}>
            <button
              type="button"
              className={workspaceStyles.orphanedTitleBtn}
              aria-expanded={orphanedExpanded}
              onClick={() => setOrphanedExpanded((prev) => !prev)}
            >
              <span className={workspaceStyles.chevron} aria-hidden="true">
                {orphanedExpanded ? '\u25be' : '\u25b8'}
              </span>
              <span>
                {contents !== null
                  ? `${reanchored.orphaned.length} unanchored / modified ${
                      reanchored.orphaned.length === 1 ? 'comment' : 'comments'
                    }`
                  : `${reanchored.orphaned.length} attached ${
                      reanchored.orphaned.length === 1 ? 'comment' : 'comments'
                    }`}
              </span>
            </button>
          </div>
          {orphanedExpanded ? (
            <div className={workspaceStyles.orphanedList}>
              {reanchored.orphaned.map((comment) => (
                <CommentItem
                  key={comment.id}
                  comment={comment}
                  variant="orphan"
                  isHighlighted={highlightedCommentId === comment.id}
                  replies={localRepliesByParentId.get(comment.id)}
                  onTriage={onTriageComment}
                  meta={renderContextCommentMeta(comment, true)}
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
      ) : null}

      {expanded ? (
        <div className={styles.body}>
          {loadState.status === 'idle' || loadState.status === 'loading' ? (
            <div className={styles.notice}>
              <span>Loading {summary.path}&hellip;</span>
            </div>
          ) : loadState.status === 'error' ? (
            <div className={`${styles.notice} ${styles.errorNotice}`} role="alert">
              <span>{loadState.error || `Failed to load ${summary.path}.`}</span>
              <button
                type="button"
                className={`${controls.btn} ${controls.btnSm}`}
                onClick={() => onRequestLoad(summary.path)}
              >
                Retry
              </button>
            </div>
          ) : data?.missing ? (
            <div className={`${styles.notice} ${styles.warningNotice}`}>
              <span>This file no longer exists on disk. Attached comments remain editable.</span>
            </div>
          ) : data?.isBinary ? (
            <div className={styles.notice}>
              <span>Binary file &mdash; inline preview is unavailable.</span>
            </div>
          ) : data?.truncated ? (
            <div className={`${styles.notice} ${styles.warningNotice}`}>
              <span>
                File exceeds 1 MiB preview limit &mdash; inline preview is unavailable. Attached
                comments remain editable.
              </span>
            </div>
          ) : fileContents !== null && fileContents.contents.length === 0 ? (
            <div className={styles.notice}>
              <span>File is empty.</span>
            </div>
          ) : fileContents !== null ? (
            <DiffErrorBoundary
              key={`ctx:${summary.path}:${data?.sizeBytes ?? summary.sizeBytes}`}
              filePath={summary.path}
              rawPatch={fileContents.contents}
            >
              <File<ContextLineAnnotationPayload>
                file={fileContents}
                options={fileOptions}
                lineAnnotations={lineAnnotations}
                selectedLines={draft?.selectedRange ?? null}
                renderAnnotation={renderAnnotation}
              />
            </DiffErrorBoundary>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}, areContextFileCardPropsEqual);
