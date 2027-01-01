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
import { areCommentArraysShallowEqual } from '../lib/format';
import { buildBaseFileOptions } from '../lib/pierreConfig';
import type { CommentThreadData } from './CommentThread';
import controls from './controls.module.css';
import { DiffErrorBoundary } from './DiffErrorBoundary';
import workspaceStyles from './DiffWorkspace.module.css';
import {
  FileCommentsStrip,
  FileCommentStatusBadges,
  OrphanedCommentsBanner,
  renderCommentMeta,
  useFileAnnotationRenderer,
  useRepliesByParentId,
} from './FileCardComments';
import styles from './ContextFileCard.module.css';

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

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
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

  const localRepliesByParentId = useRepliesByParentId(fileReplies, repliesByParentId);

  const renderAnnotation = useFileAnnotationRenderer<DraftRawLineComment>({
    filePath: summary.path,
    repliesByParentId: localRepliesByParentId,
    highlightedCommentId,
    hideSideBadge: true,
    defaultSide: 'additions',
    keyPrefix: 'ctx',
    showSideInComposerLabel: false,
    onClearDraft: () => setDraft(null),
    onAddComment,
    onUpdateComment,
    onDeleteComment,
    onTriageComment,
  });

  const showFileComposer = canComment && fileComposerOpen;
  const hasFileStrip = reanchored.fileLevel.length > 0 || showFileComposer;
  const hasOrphaned = reanchored.orphaned.length > 0;
  const sizeLabel = formatFileSize(data?.sizeBytes ?? summary.sizeBytes);
  const orphanedHeading =
    contents !== null
      ? `${reanchored.orphaned.length} unanchored / modified ${
          reanchored.orphaned.length === 1 ? 'comment' : 'comments'
        }`
      : `${reanchored.orphaned.length} attached ${
          reanchored.orphaned.length === 1 ? 'comment' : 'comments'
        }`;

  return (
    <section
      ref={cardRef}
      id={domId}
      data-file-key={selectionKey}
      data-context-file={summary.path}
      className={`${workspaceStyles.fileCard} ${isActive ? workspaceStyles.fileCardActive : ''}`}
      aria-label={`${summary.path} (outside diff)`}
    >
      <div
        className={`${workspaceStyles.fileHeader} ${
          expanded || hasFileStrip || hasOrphaned ? workspaceStyles.fileHeaderExpanded : ''
        }`}
      >
        <div className={workspaceStyles.fileHeaderLeft}>
          <button
            type="button"
            className={workspaceStyles.expandBtn}
            aria-expanded={expanded}
            aria-label={expanded ? `Collapse ${summary.path}` : `Expand ${summary.path}`}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? '\u25be' : '\u25b8'}
          </button>

          <span className={styles.contextBadge}>Context</span>

          <span className={workspaceStyles.filePath} title={summary.path}>
            {summary.path}
          </span>

          <FileCommentStatusBadges comments={comments} />
        </div>

        <div className={workspaceStyles.fileHeaderRight}>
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

      <FileCommentsStrip
        filePath={summary.path}
        comments={reanchored.fileLevel}
        repliesByParentId={localRepliesByParentId}
        highlightedCommentId={highlightedCommentId}
        showComposer={showFileComposer}
        onCloseComposer={() => setFileComposerOpen(false)}
        onAddComment={onAddComment}
        onUpdateComment={onUpdateComment}
        onDeleteComment={onDeleteComment}
        onTriageComment={onTriageComment}
      />

      <OrphanedCommentsBanner
        comments={reanchored.orphaned}
        heading={orphanedHeading}
        expanded={orphanedExpanded}
        onToggleExpanded={() => setOrphanedExpanded((prev) => !prev)}
        repliesByParentId={localRepliesByParentId}
        highlightedCommentId={highlightedCommentId}
        onUpdateComment={onUpdateComment}
        onDeleteComment={onDeleteComment}
        onTriageComment={onTriageComment}
        renderMeta={(comment) => renderCommentMeta(comment, 'line')}
      />

      {expanded ? (
        <div className={workspaceStyles.diffBody}>
          {loadState.status === 'idle' || loadState.status === 'loading' ? (
            <div className={workspaceStyles.diffNotice}>
              <span>Loading {summary.path}&hellip;</span>
            </div>
          ) : loadState.status === 'error' ? (
            <div className={`${workspaceStyles.diffNotice} ${styles.errorNotice}`} role="alert">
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
            <div className={`${workspaceStyles.diffNotice} ${styles.warningNotice}`}>
              <span>This file no longer exists on disk. Attached comments remain editable.</span>
            </div>
          ) : data?.isBinary ? (
            <div className={workspaceStyles.diffNotice}>
              <span>Binary file &mdash; inline preview is unavailable.</span>
            </div>
          ) : data?.truncated ? (
            <div className={`${workspaceStyles.diffNotice} ${styles.warningNotice}`}>
              <span>
                File exceeds 1 MiB preview limit &mdash; inline preview is unavailable. Attached
                comments remain editable.
              </span>
            </div>
          ) : fileContents !== null && fileContents.contents.length === 0 ? (
            <div className={workspaceStyles.diffNotice}>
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
