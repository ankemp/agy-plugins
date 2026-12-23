import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  PatchDiff,
  type DiffLineAnnotation,
  type SelectedLineRange,
} from '@pierre/diffs/react';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type CommentAnchor,
  type CommentSide,
  type CommitInfo,
  type DiffFileSummary,
  type DiffTheme,
  type DiffViewStyle,
  type FileDiffResponse,
  type ReviewComment,
  type ViewedEntry,
} from '../api/types';
import {
  extractQuoteAndAnchor,
  groupAnnotationsByLine,
  reanchorComments,
  type AnnotationLineGroup,
} from '../lib/anchor';
import {
  shouldAutoCollapse,
  shouldUseLazyLoading,
} from '../lib/autoCollapse';
import {
  DiffWorkerProvider,
  buildBaseDiffOptions,
} from '../lib/pierreConfig';
import { CommentThread } from './CommentThread';
import styles from './DiffWorkspace.module.css';

export interface ActiveBriefInfo {
  workerName: string;
  text: string;
  seq?: number;
  time?: string;
}

export interface AddCommentInput {
  filePath: string;
  side: CommentSide;
  lineNumber: number;
  endLineNumber?: number;
  quote: string;
  anchor: CommentAnchor;
  body: string;
}

export interface DiffWorkspaceProps {
  baseSha: string | null;
  files: DiffFileSummary[];
  patchesByKey: Record<string, FileDiffResponse | undefined>;
  loadingKeys: ReadonlySet<string>;
  onRequestPatch: (file: DiffFileSummary) => void;
  viewStyle: DiffViewStyle;
  theme: DiffTheme;
  comments: ReviewComment[];
  viewedMap: Record<string, ViewedEntry>;
  onToggleViewed: (file: DiffFileSummary, viewed: boolean) => void;
  onAddComment: (input: AddCommentInput) => Promise<void> | void;
  onUpdateComment: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDeleteComment: (id: string) => Promise<void> | void;
  activeFileKey: string | null;
  activeBrief: ActiveBriefInfo | null;
  contributingCommits: CommitInfo[];
  onJumpToPlan: (rosterName: string) => void;
}

interface DraftLineComment {
  side: CommentSide;
  startLine: number;
  endLine: number;
  quote: string;
  anchor: CommentAnchor;
  selectedRange: SelectedLineRange;
}

interface MergedAnnotationPayload {
  thread?: AnnotationLineGroup;
  draft?: DraftLineComment;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Action failed. Please try again.';
}

function formatLineSpan(start: number, end?: number): string {
  const hi = end ?? start;
  return hi > start ? `L${start}\u2013L${hi}` : `L${start}`;
}

function statusClass(status: DiffFileSummary['status']): string {
  switch (status) {
    case 'A':
      return styles.statusA;
    case 'M':
      return styles.statusM;
    case 'D':
      return styles.statusD;
    case 'R':
      return styles.statusR;
    case 'C':
      return styles.statusC;
    default:
      return styles.statusU;
  }
}

function fileCardDomId(selectionKey: string): string {
  return `diff-file-${encodeURIComponent(selectionKey)}`;
}

interface InlineCommentCardProps {
  comment: ReviewComment;
  showOrphanInfo?: boolean;
  onUpdate: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDelete: (id: string) => Promise<void> | void;
}

function InlineCommentCard({
  comment,
  showOrphanInfo = false,
  onUpdate,
  onDelete,
}: InlineCommentCardProps) {
  const [editing, setEditing] = useState(false);
  const [editBody, setEditBody] = useState(comment.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    const trimmed = editBody.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdate(comment.id, { body: trimmed });
      setEditing(false);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolve = async () => {
    setBusy(true);
    setError(null);
    try {
      await onUpdate(comment.id, { resolved: !comment.resolved });
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    setBusy(true);
    setError(null);
    try {
      await onDelete(comment.id);
      setConfirmDelete(false);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const cardClass = showOrphanInfo
    ? styles.orphanedCard
    : `${styles.simpleCommentCard} ${
        comment.resolved ? styles.simpleCommentCardResolved : ''
      }`;

  return (
    <div className={cardClass}>
      <div className={styles.simpleCommentMeta}>
        <div className={styles.metaLeft}>
          {showOrphanInfo ? (
            <span className={`${styles.pill} ${styles.pillWarning}`}>
              Was {comment.side === 'additions' ? '+' : '\u2212'}
              {formatLineSpan(comment.lineNumber, comment.endLineNumber)}
            </span>
          ) : null}
          {comment.roundId ? (
            <span className={`${styles.pill} ${styles.pillPurple}`}>
              {comment.roundId}
            </span>
          ) : null}
          {comment.resolved ? (
            <span className={`${styles.pill} ${styles.pillSuccess}`}>
              Resolved
            </span>
          ) : null}
        </div>

        {!editing ? (
          <div className={styles.panelActions}>
            <button
              type="button"
              className={styles.actionBtn}
              disabled={busy}
              onClick={() => void handleResolve()}
            >
              {comment.resolved ? 'Reopen' : 'Resolve'}
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              disabled={busy}
              onClick={() => {
                setError(null);
                setConfirmDelete(false);
                setEditBody(comment.body);
                setEditing(true);
              }}
            >
              Edit
            </button>
            {confirmDelete ? (
              <>
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                  disabled={busy}
                  onClick={() => void handleDelete()}
                >
                  Confirm
                </button>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </button>
            )}
          </div>
        ) : null}
      </div>

      {showOrphanInfo && comment.quote ? (
        <pre className={styles.quotePre}>{comment.quote}</pre>
      ) : null}

      {editing ? (
        <div className={styles.composerCard}>
          <textarea
            className={styles.composerTextarea}
            value={editBody}
            aria-label="Edit comment"
            disabled={busy}
            autoFocus
            onChange={(e) => setEditBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setEditing(false);
                setError(null);
              } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleSave();
              }
            }}
          />
          <div className={styles.composerFooter}>
            <span className={styles.composerHint}>Cmd/Ctrl+Enter to save</span>
            <div className={styles.composerActions}>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy || !editBody.trim()}
                onClick={() => void handleSave()}
              >
                {busy ? 'Saving\u2026' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <p className={styles.commentBody}>{comment.body}</p>
      )}

      {error ? (
        <div className={styles.errorText} role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}

interface CommentComposerProps {
  label: string;
  placeholder: string;
  submitLabel?: string;
  onSubmit: (body: string) => Promise<void> | void;
  onCancel: () => void;
  className?: string;
}

function CommentComposer({
  label,
  placeholder,
  submitLabel = 'Add comment',
  onSubmit,
  onCancel,
  className,
}: CommentComposerProps) {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    const trimmed = body.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      setBody('');
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <div className={`${styles.composerCard} ${className ?? ''}`}>
      <div className={styles.composerHeader}>{label}</div>
      <textarea
        className={styles.composerTextarea}
        placeholder={placeholder}
        aria-label={label}
        value={body}
        disabled={busy}
        autoFocus
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={handleKeyDown}
      />
      {error ? (
        <div className={styles.errorText} role="alert">
          {error}
        </div>
      ) : null}
      <div className={styles.composerFooter}>
        <span className={styles.composerHint}>
          Cmd/Ctrl+Enter to submit &middot; Esc to cancel
        </span>
        <div className={styles.composerActions}>
          <button
            type="button"
            className={styles.btn}
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy || !body.trim()}
            onClick={() => void handleSubmit()}
          >
            {busy ? 'Saving\u2026' : submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

interface FileDiffCardProps {
  baseSha: string | null;
  file: DiffFileSummary;
  patchResponse: FileDiffResponse | undefined;
  isLoading: boolean;
  isExpanded: boolean;
  isActive: boolean;
  isViewed: boolean;
  lazyMode: boolean;
  viewStyle: DiffViewStyle;
  theme: DiffTheme;
  fileComments: ReviewComment[];
  onToggleExpand: () => void;
  onRequestPatch: (file: DiffFileSummary) => void;
  onToggleViewed: (file: DiffFileSummary, viewed: boolean) => void;
  onAddComment: (input: AddCommentInput) => Promise<void> | void;
  onUpdateComment: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDeleteComment: (id: string) => Promise<void> | void;
}

function FileDiffCard({
  baseSha,
  file,
  patchResponse,
  isLoading,
  isExpanded,
  isActive,
  isViewed,
  lazyMode,
  viewStyle,
  theme,
  fileComments,
  onToggleExpand,
  onRequestPatch,
  onToggleViewed,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
}: FileDiffCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const autoRequestedRef = useRef<Set<string>>(new Set());
  const [fileComposerOpen, setFileComposerOpen] = useState(false);
  const [orphanedExpanded, setOrphanedExpanded] = useState(true);
  const [draft, setDraft] = useState<DraftLineComment | null>(null);

  const selectionKey = getFileSelectionKey(file);
  const patchKey = getFilePatchKey(baseSha, file);
  const collapseInfo = useMemo(() => shouldAutoCollapse(file), [file]);

  const patchText = patchResponse?.patch ?? null;
  const reanchored = useMemo(
    () => reanchorComments(fileComments, patchText),
    [fileComments, patchText],
  );
  // Don't falsely mark line comments as orphaned before the patch has loaded.
  const orphanedComments = patchResponse ? reanchored.orphaned : [];
  const pendingLineCommentCount = patchResponse ? 0 : reanchored.orphaned.length;
  const threadGroups = useMemo(
    () => groupAnnotationsByLine(reanchored.anchored),
    [reanchored.anchored],
  );

  // Lazy-load patch when expanded card scrolls near viewport.
  useEffect(() => {
    if (!lazyMode || !isExpanded || patchResponse || isLoading) return;
    if (autoRequestedRef.current.has(patchKey)) return;

    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          if (!autoRequestedRef.current.has(patchKey)) {
            autoRequestedRef.current.add(patchKey);
            onRequestPatch(file);
          }
          observer.disconnect();
        }
      },
      { rootMargin: '300px 0px' },
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [file, isExpanded, isLoading, lazyMode, onRequestPatch, patchKey, patchResponse]);

  const handleLineSelectionEnd = useCallback(
    (range: SelectedLineRange | null) => {
      if (!range || !patchResponse?.patch) return;

      const lo = Math.min(range.start, range.end);
      const hi = Math.max(range.start, range.end);
      const anchorSide: CommentSide =
        (range.start <= range.end
          ? (range.endSide ?? range.side)
          : (range.side ?? range.endSide)) ?? 'additions';

      const { quote, anchor } = extractQuoteAndAnchor(
        patchResponse.patch,
        anchorSide,
        lo,
        hi,
      );

      setDraft({
        side: anchorSide,
        startLine: lo,
        endLine: hi,
        quote,
        anchor,
        selectedRange: range,
      });
    },
    [patchResponse],
  );

  const diffOptions = useMemo(
    () =>
      buildBaseDiffOptions<MergedAnnotationPayload>(theme, viewStyle, {
        disableFileHeader: true,
        enableLineSelection: true,
        onLineSelectionEnd: handleLineSelectionEnd,
      }),
    [handleLineSelectionEnd, theme, viewStyle],
  );

  // Merge thread + active draft sharing the same (side, lineNumber) into one
  // slot annotation so light-DOM slot projection never collides.
  const lineAnnotations = useMemo<DiffLineAnnotation<MergedAnnotationPayload>[]>(
    () => {
      const merged = new Map<
        string,
        DiffLineAnnotation<MergedAnnotationPayload>
      >();

      for (const group of threadGroups) {
        const key = `${group.side}:${group.lineNumber}`;
        merged.set(key, {
          side: group.side,
          lineNumber: group.lineNumber,
          metadata: { thread: group },
        });
      }

      if (draft) {
        const key = `${draft.side}:${draft.endLine}`;
        const existing = merged.get(key);
        if (existing) {
          existing.metadata = { ...existing.metadata, draft };
        } else {
          merged.set(key, {
            side: draft.side,
            lineNumber: draft.endLine,
            metadata: { draft },
          });
        }
      }

      return Array.from(merged.values());
    },
    [draft, threadGroups],
  );

  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<MergedAnnotationPayload>) => {
      const { thread, draft: annotationDraft } = annotation.metadata;
      const anchorComment = thread?.comments[thread.comments.length - 1];

      return (
        <div>
          {thread ? (
            <CommentThread
              thread={thread}
              onReply={async (body) => {
                if (!anchorComment) return;
                await onAddComment({
                  filePath: file.path,
                  side: thread.side,
                  lineNumber:
                    anchorComment.resolvedLineNumber || anchorComment.lineNumber,
                  endLineNumber:
                    anchorComment.resolvedEndLineNumber ||
                    anchorComment.endLineNumber,
                  quote: anchorComment.quote,
                  anchor: anchorComment.anchor,
                  body,
                });
              }}
              onResolveToggle={(id, resolved) =>
                onUpdateComment(id, { resolved })
              }
              onEdit={(id, body) => onUpdateComment(id, { body })}
              onDelete={onDeleteComment}
            />
          ) : null}

          {annotationDraft ? (
            <CommentComposer
              className={styles.inlineComposerSlot}
              label={`Comment on ${
                annotationDraft.side === 'additions' ? '+' : '\u2212'
              }${formatLineSpan(
                annotationDraft.startLine,
                annotationDraft.endLine,
              )}`}
              placeholder="Leave a review comment on the selected lines\u2026"
              submitLabel="Add comment"
              onCancel={() => setDraft(null)}
              onSubmit={async (body) => {
                await onAddComment({
                  filePath: file.path,
                  side: annotationDraft.side,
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
    [file.path, onAddComment, onDeleteComment, onUpdateComment],
  );

  const unresolvedFileCount = useMemo(
    () => fileComments.filter((c) => !c.resolved).length,
    [fileComments],
  );

  const displayPath = file.oldPath
    ? `${file.oldPath} \u2192 ${file.path}`
    : file.path;

  const hasFileStrip = reanchored.fileLevel.length > 0 || fileComposerOpen;
  const hasOrphaned = orphanedComments.length > 0;
  const isBinary = file.isBinary || Boolean(patchResponse?.isBinary);

  return (
    <section
      ref={cardRef}
      id={fileCardDomId(selectionKey)}
      data-file-key={selectionKey}
      className={`${styles.fileCard} ${isActive ? styles.fileCardActive : ''}`}
      aria-label={file.path}
    >
      <div
        className={`${styles.fileHeader} ${
          isExpanded || hasFileStrip || hasOrphaned
            ? styles.fileHeaderExpanded
            : ''
        }`}
      >
        <div className={styles.fileHeaderLeft}>
          <button
            type="button"
            className={styles.expandBtn}
            aria-expanded={isExpanded}
            aria-label={
              isExpanded ? `Collapse ${file.path}` : `Expand ${file.path}`
            }
            onClick={() => {
              const nextExpanded = !isExpanded;
              onToggleExpand();
              if (nextExpanded && !patchResponse && !isLoading) {
                onRequestPatch(file);
              }
            }}
          >
            {isExpanded ? '\u25be' : '\u25b8'}
          </button>

          <span className={`${styles.statusBadge} ${statusClass(file.status)}`}>
            {file.status}
          </span>

          <span className={styles.filePath} title={displayPath}>
            {displayPath}
          </span>

          {file.worktreePath || file.workerName ? (
            <span
              className={`${styles.pill} ${styles.pillPrimary}`}
              title={file.worktreePath ?? 'Live worktree file'}
            >
              {file.workerName ? `wt: ${file.workerName}` : 'worktree'}
            </span>
          ) : null}

          {collapseInfo.reason ? (
            <span className={styles.pill}>{collapseInfo.reason}</span>
          ) : null}

          {fileComments.length > 0 ? (
            <span
              className={`${styles.pill} ${
                unresolvedFileCount > 0
                  ? styles.pillWarning
                  : styles.pillSuccess
              }`}
              title={`${unresolvedFileCount} unresolved / ${fileComments.length} total comments`}
            >
              {unresolvedFileCount > 0
                ? `${unresolvedFileCount} open`
                : `${fileComments.length} resolved`}
            </span>
          ) : null}
        </div>

        <div className={styles.fileHeaderRight}>
          {isBinary ? (
            <span className={styles.pill}>binary</span>
          ) : (
            <span className={styles.statCounts}>
              {file.additions > 0 ? (
                <span className={styles.addCount}>+{file.additions}</span>
              ) : null}
              {file.deletions > 0 ? (
                <span className={styles.delCount}>-{file.deletions}</span>
              ) : null}
            </span>
          )}

          <button
            type="button"
            className={styles.btn}
            onClick={() => setFileComposerOpen((prev) => !prev)}
          >
            Comment on File
          </button>

          <label className={styles.viewedLabel}>
            <input
              type="checkbox"
              className={styles.viewedCheckbox}
              checked={isViewed}
              onChange={(e) => onToggleViewed(file, e.target.checked)}
            />
            <span>Viewed</span>
          </label>
        </div>
      </div>

      {hasFileStrip ? (
        <div className={styles.fileCommentsStrip}>
          {reanchored.fileLevel.length > 0 ? (
            <div className={styles.simpleCommentList}>
              {reanchored.fileLevel.map((comment) => (
                <InlineCommentCard
                  key={comment.id}
                  comment={comment}
                  onUpdate={onUpdateComment}
                  onDelete={onDeleteComment}
                />
              ))}
            </div>
          ) : null}

          {fileComposerOpen ? (
            <CommentComposer
              label={`File comment on ${file.path}`}
              placeholder="Leave a comment about this file as a whole\u2026"
              submitLabel="Add file comment"
              onCancel={() => setFileComposerOpen(false)}
              onSubmit={async (body) => {
                await onAddComment({
                  filePath: file.path,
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
        <div className={styles.orphanedBanner}>
          <div className={styles.orphanedHeader}>
            <button
              type="button"
              className={styles.orphanedTitleBtn}
              aria-expanded={orphanedExpanded}
              onClick={() => setOrphanedExpanded((prev) => !prev)}
            >
              <span className={styles.chevron} aria-hidden="true">
                {orphanedExpanded ? '\u25be' : '\u25b8'}
              </span>
              <span>
                {orphanedComments.length} orphaned / modified{' '}
                {orphanedComments.length === 1 ? 'comment' : 'comments'}
              </span>
            </button>
          </div>
          {orphanedExpanded ? (
            <div className={styles.orphanedList}>
              {orphanedComments.map((comment) => (
                <InlineCommentCard
                  key={comment.id}
                  comment={comment}
                  showOrphanInfo
                  onUpdate={onUpdateComment}
                  onDelete={onDeleteComment}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {!patchResponse && pendingLineCommentCount > 0 ? (
        <div className={styles.diffNotice}>
          <span>
            {pendingLineCommentCount} line{' '}
            {pendingLineCommentCount === 1 ? 'comment' : 'comments'} &mdash;
            load diff to anchor inline.
          </span>
        </div>
      ) : null}

      {isExpanded ? (
        <div className={styles.diffBody}>
          {isBinary ? (
            <div className={styles.diffNotice}>
              <span>Binary file &mdash; inline diff preview is unavailable.</span>
            </div>
          ) : isLoading ? (
            <div className={styles.diffNotice}>
              <span>Loading diff for {file.path}&hellip;</span>
            </div>
          ) : !patchResponse ? (
            <div className={styles.diffNotice}>
              <span>
                {lazyMode
                  ? 'Diff deferred for large review. Scroll into view or load on demand.'
                  : 'Diff not loaded yet.'}
              </span>
              <button
                type="button"
                className={styles.btn}
                onClick={() => onRequestPatch(file)}
              >
                Load diff
              </button>
            </div>
          ) : !patchResponse.patch.trim() ? (
            <div className={styles.diffNotice}>
              <span>No textual changes to display.</span>
            </div>
          ) : (
            <>
              {patchResponse.truncated ? (
                <div className={styles.truncatedBanner}>
                  Diff output was truncated due to size limit.
                </div>
              ) : null}
              <PatchDiff<MergedAnnotationPayload>
                patch={patchResponse.patch}
                options={diffOptions}
                lineAnnotations={lineAnnotations}
                selectedLines={draft?.selectedRange ?? null}
                renderAnnotation={renderAnnotation}
              />
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

export function DiffWorkspace({
  baseSha,
  files,
  patchesByKey,
  loadingKeys,
  onRequestPatch,
  viewStyle,
  theme,
  comments,
  viewedMap,
  onToggleViewed,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  activeFileKey,
  activeBrief,
  contributingCommits,
  onJumpToPlan,
}: DiffWorkspaceProps) {
  const [generalExpanded, setGeneralExpanded] = useState(false);
  const [generalComposerOpen, setGeneralComposerOpen] = useState(false);
  const [scopeExpanded, setScopeExpanded] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<
    Record<string, boolean>
  >({});

  const lazyMode = useMemo(() => shouldUseLazyLoading(files), [files]);

  const generalComments = useMemo(
    () => comments.filter((c) => c.filePath === '' && c.lineNumber === 0),
    [comments],
  );
  const unresolvedGeneralCount = useMemo(
    () => generalComments.filter((c) => !c.resolved).length,
    [generalComments],
  );

  const commentsByFile = useMemo(() => {
    const map = new Map<string, ReviewComment[]>();
    for (const comment of comments) {
      if (!comment.filePath) continue;
      let list = map.get(comment.filePath);
      if (!list) {
        list = [];
        map.set(comment.filePath, list);
      }
      list.push(comment);
    }
    return map;
  }, [comments]);

  // Expand and scroll when activeFileKey changes (e.g. sidebar click / keyboard nav).
  const lastScrolledKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeFileKey || activeFileKey === lastScrolledKeyRef.current) return;
    lastScrolledKeyRef.current = activeFileKey;

    const target = files.find((f) => getFileSelectionKey(f) === activeFileKey);
    if (!target) return;

    setExpandedOverrides((prev) =>
      prev[activeFileKey] === true ? prev : { ...prev, [activeFileKey]: true },
    );

    const el = document.getElementById(fileCardDomId(activeFileKey));
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [activeFileKey, files]);

  const toggleFileExpanded = useCallback(
    (selectionKey: string, currentExpanded: boolean) => {
      setExpandedOverrides((prev) => ({
        ...prev,
        [selectionKey]: !currentExpanded,
      }));
    },
    [],
  );

  const hasScopeBanner = Boolean(activeBrief || contributingCommits.length > 0);
  const showGeneralBody = generalExpanded || generalComposerOpen;

  return (
    <DiffWorkerProvider>
      <div className={styles.workspace}>
        {/* General Review Comments Panel */}
        <section className={styles.panel} aria-label="General review comments">
          <div
            className={`${styles.panelHeader} ${
              showGeneralBody ? styles.panelHeaderExpanded : ''
            }`}
          >
            <button
              type="button"
              className={styles.panelTitleBtn}
              aria-expanded={showGeneralBody}
              onClick={() => setGeneralExpanded((prev) => !prev)}
            >
              <span className={styles.chevron} aria-hidden="true">
                {showGeneralBody ? '\u25be' : '\u25b8'}
              </span>
              <span>General Review Comments</span>
              <span
                className={`${styles.pill} ${
                  unresolvedGeneralCount > 0 ? styles.pillWarning : ''
                }`}
              >
                {generalComments.length}
                {unresolvedGeneralCount > 0
                  ? ` (${unresolvedGeneralCount} open)`
                  : ''}
              </span>
            </button>

            <div className={styles.panelActions}>
              <button
                type="button"
                className={styles.btn}
                onClick={() => {
                  setGeneralExpanded(true);
                  setGeneralComposerOpen(true);
                }}
              >
                Add General Comment
              </button>
            </div>
          </div>

          {showGeneralBody ? (
            <div className={styles.panelBody}>
              {generalComposerOpen ? (
                <CommentComposer
                  label="General review comment"
                  placeholder="Leave overall feedback applying to the whole review\u2026"
                  submitLabel="Add comment"
                  onCancel={() => setGeneralComposerOpen(false)}
                  onSubmit={async (body) => {
                    await onAddComment({
                      filePath: '',
                      side: 'additions',
                      lineNumber: 0,
                      quote: '',
                      anchor: { before: [], after: [] },
                      body,
                    });
                    setGeneralComposerOpen(false);
                  }}
                />
              ) : null}

              {generalComments.length === 0 && !generalComposerOpen ? (
                <div className={styles.composerHint}>
                  No general review comments yet.
                </div>
              ) : (
                <div className={styles.simpleCommentList}>
                  {generalComments.map((comment) => (
                    <InlineCommentCard
                      key={comment.id}
                      comment={comment}
                      onUpdate={onUpdateComment}
                      onDelete={onDeleteComment}
                    />
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </section>

        {/* Sticky Scope Banner (Wave / Worker / Provenance) */}
        {hasScopeBanner ? (
          <section className={styles.scopeBanner} aria-label="Scope details">
            <div
              className={`${styles.panelHeader} ${
                scopeExpanded ? styles.panelHeaderExpanded : ''
              }`}
            >
              <button
                type="button"
                className={styles.panelTitleBtn}
                aria-expanded={scopeExpanded}
                onClick={() => setScopeExpanded((prev) => !prev)}
              >
                <span className={styles.chevron} aria-hidden="true">
                  {scopeExpanded ? '\u25be' : '\u25b8'}
                </span>
                <span>
                  {activeBrief
                    ? `Worker brief: ${activeBrief.workerName}`
                    : 'Scope commits'}
                </span>
                {contributingCommits.length > 0 ? (
                  <span className={styles.pill}>
                    {contributingCommits.length}{' '}
                    {contributingCommits.length === 1 ? 'commit' : 'commits'}
                  </span>
                ) : null}
              </button>

              <div className={styles.panelActions}>
                {activeBrief ? (
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => onJumpToPlan(activeBrief.workerName)}
                  >
                    View in Plan
                  </button>
                ) : null}
              </div>
            </div>

            {scopeExpanded ? (
              <div className={styles.panelBody}>
                {activeBrief ? (
                  <pre className={styles.briefPre}>{activeBrief.text}</pre>
                ) : null}

                {contributingCommits.length > 0 ? (
                  <div className={styles.commitList}>
                    {contributingCommits.map((commit) => {
                      const provClass =
                        commit.provenance.kind === 'plan'
                          ? styles.pillPrimary
                          : commit.provenance.kind === 'review-followup'
                            ? styles.pillPurple
                            : styles.pillWarning;
                      return (
                        <div key={commit.sha} className={styles.commitRow}>
                          <span className={styles.commitSha}>
                            {commit.shortSha}
                          </span>
                          <span
                            className={styles.commitSubject}
                            title={commit.subject}
                          >
                            {commit.subject}
                          </span>
                          <span className={`${styles.pill} ${provClass}`}>
                            {commit.provenance.kind}
                          </span>
                          {commit.provenance.wave ? (
                            <span className={styles.pill}>
                              {commit.provenance.wave}
                            </span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {/* File Diff Cards */}
        {files.length === 0 ? (
          <div className={styles.emptyState}>
            No changed files in the current scope.
          </div>
        ) : (
          files.map((file) => {
            const selectionKey = getFileSelectionKey(file);
            const patchKey = getFilePatchKey(baseSha, file);
            const defaultExpanded = !shouldAutoCollapse(file).collapsed;
            const isExpanded =
              expandedOverrides[selectionKey] ?? defaultExpanded;
            const isViewed =
              viewedMap[file.path]?.shaOrHash === file.contentHash;
            const fileComments = commentsByFile.get(file.path) ?? [];

            return (
              <FileDiffCard
                key={selectionKey}
                baseSha={baseSha}
                file={file}
                patchResponse={patchesByKey[patchKey]}
                isLoading={loadingKeys.has(patchKey)}
                isExpanded={isExpanded}
                isActive={activeFileKey === selectionKey}
                isViewed={isViewed}
                lazyMode={lazyMode}
                viewStyle={viewStyle}
                theme={theme}
                fileComments={fileComments}
                onToggleExpand={() =>
                  toggleFileExpanded(selectionKey, isExpanded)
                }
                onRequestPatch={onRequestPatch}
                onToggleViewed={onToggleViewed}
                onAddComment={onAddComment}
                onUpdateComment={onUpdateComment}
                onDeleteComment={onDeleteComment}
              />
            );
          })
        )}
      </div>
    </DiffWorkerProvider>
  );
}
