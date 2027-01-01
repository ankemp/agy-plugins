import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { parsePatchFiles, type FileDiffMetadata } from '@pierre/diffs';
import {
  FileDiff,
  useVirtualizer,
  Virtualizer,
  type DiffLineAnnotation,
  type FileDiffOptions,
  type SelectedLineRange,
} from '@pierre/diffs/react';
import {
  getFilePatchKey,
  getFileSelectionKey,
  type CommentAnchor,
  type CommentSeverity,
  type CommentSide,
  type CommitInfo,
  type ContextFileLoadState,
  type ContextFileSummary,
  type DiffFileSummary,
  type DiffTheme,
  type DiffViewStyle,
  type FileDiffResponse,
  type FileImageDiffState,
  type PatchKeyScope,
  type ReviewComment,
  type ReviewRound,
  type TriageAction,
  type TurnCompareMode,
  type TurnSummary,
  type ViewedEntry,
} from '../api/types';
import {
  extractQuoteAndAnchor,
  groupAnnotationsByLine,
  parsePatchLines,
  reanchorComments,
  splitTopLevelAndReplies,
  type AnnotationLineGroup,
} from '../lib/anchor';
import {
  formatAutoCollapseLabel,
  shouldAutoCollapse,
  shouldUseLazyLoading,
  type AutoCollapseReason,
} from '../lib/autoCollapse';
import {
  filterNavListByScope,
  filterVisibleTopLevelComments,
  hasTriageableComments as computeHasTriageableComments,
  type NavigableComment,
  type NavScope,
} from '../lib/commentNav';
import {
  areCommentArraysShallowEqual,
  formatTurnPrompt,
  getErrorMessage,
  isActiveUnresolvedComment,
  isDismissedComment,
  isProposedComment,
  isRoundEligibleComment,
  statusBadgeKey,
} from '../lib/format';
import { isPreviewableRasterFile, isToggleableSvgFile } from '../lib/imageFiles';
import { buildBaseDiffOptions } from '../lib/pierreConfig';
import { CommentComposer } from './CommentComposer';
import { CommentItem } from './CommentItem';
import commentStyles from './commentPrimitives.module.css';
import { CommentStepper } from './CommentStepper';
import { CommentThread } from './CommentThread';
import { ContextFileCard } from './ContextFileCard';
import controls from './controls.module.css';
import { DiffErrorBoundary } from './DiffErrorBoundary';
import styles from './DiffWorkspace.module.css';
import { ImageDiffViewer } from './ImageDiffViewer';
import statusBadges from './statusBadge.module.css';

export interface ActiveBriefInfo {
  workerName: string;
  text: string;
  seq?: number;
  time?: string;
}

export interface ActiveTurnInfo {
  turn: TurnSummary;
  mode: TurnCompareMode;
  onChangeMode: (mode: TurnCompareMode) => void;
  onSwitchToAll: () => void;
  linkedRound?: ReviewRound | null;
  loading?: boolean;
  error?: string | null;
  expiredHead?: boolean;
  fileCount?: number;
  totalAdditions?: number;
  totalDeletions?: number;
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
  allBranchFiles?: DiffFileSummary[];
  showMissingFileOrphans?: boolean;
  patchesByKey: Record<string, FileDiffResponse | undefined>;
  loadingKeys: ReadonlySet<string>;
  onRequestPatch: (file: DiffFileSummary) => void;
  onRequestPatches?: (files: DiffFileSummary[]) => void;
  imagesByKey?: Record<string, FileImageDiffState | undefined>;
  imageLoadingKeys?: ReadonlySet<string>;
  onRequestImage?: (file: DiffFileSummary, opts?: { force?: boolean }) => void;
  onRequestImages?: (files: DiffFileSummary[]) => void;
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
  onTriageComment?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
  onBulkTriageComments?: (
    action: 'approve' | 'dismiss',
    source?: string,
    severity?: CommentSeverity,
  ) => Promise<void> | void;
  contextFiles?: ContextFileSummary[];
  contextFilesByPath?: Record<string, ContextFileLoadState>;
  onRequestContextFile?: (filePath: string) => void;
  onRequestContextFiles?: (filePaths: string[]) => void;
  showDismissed?: boolean;
  onToggleShowDismissed?: () => void;
  activeSource?: string;
  onChangeActiveSource?: (source: string) => void;
  activeSeverity?: CommentSeverity | '';
  onChangeActiveSeverity?: (severity: CommentSeverity | '') => void;
  agentResolvedOnly?: boolean;
  onToggleAgentResolvedOnly?: () => void;
  allNavItems?: NavigableComment[];
  scopedNavItems?: NavigableComment[];
  navScope?: NavScope;
  onChangeNavScope?: (scope: NavScope) => void;
  activeCommentId?: string | null;
  highlightedCommentId?: string | null;
  commentJumpRequest?: { commentId: string; seq: number } | null;
  onPrevComment?: () => void;
  onNextComment?: () => void;
  showContextFiles?: boolean;
  activeFileKey: string | null;
  activeBrief: ActiveBriefInfo | null;
  activeTurn?: ActiveTurnInfo | null;
  canComment?: boolean;
  canToggleViewed?: boolean;
  patchKeyScope?: PatchKeyScope;
  emptyMessage?: string;
  contributingCommits: CommitInfo[];
  onJumpToPlan: (rosterName: string) => void;
}

export function normalizeSelectedLineRange(
  patch: string,
  range: SelectedLineRange,
): { side: CommentSide; startLine: number; endLine: number } {
  const startSide: CommentSide = range.side ?? range.endSide ?? 'additions';
  const endSide: CommentSide = range.endSide ?? range.side ?? 'additions';

  if (startSide !== endSide) {
    return {
      side: endSide,
      startLine: range.end,
      endLine: range.end,
    };
  }

  const parsed = parsePatchLines(patch);
  const sideMap = endSide === 'additions' ? parsed.additions : parsed.deletions;

  if (!sideMap.has(range.end)) {
    return {
      side: endSide,
      startLine: Math.min(range.start, range.end),
      endLine: Math.max(range.start, range.end),
    };
  }

  const step = range.start <= range.end ? -1 : 1;
  let bound = range.end;
  while (bound !== range.start) {
    const next = bound + step;
    if (!sideMap.has(next)) {
      break;
    }
    bound = next;
  }

  return {
    side: endSide,
    startLine: Math.min(bound, range.end),
    endLine: Math.max(bound, range.end),
  };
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

function formatLineSpan(start: number, end?: number): string {
  const hi = end ?? start;
  return hi > start ? `L${start}\u2013L${hi}` : `L${start}`;
}

function fileCardDomId(selectionKey: string): string {
  return `diff-file-${encodeURIComponent(selectionKey)}`;
}

function renderStandardCommentMeta(comment: ReviewComment, showOrphanInfo = false) {
  return (
    <>
      {showOrphanInfo ? (
        <span className={`${styles.pill} ${styles.pillWarning}`}>
          Was {comment.side === 'additions' ? '+' : '\u2212'}
          {formatLineSpan(comment.lineNumber, comment.endLineNumber)}
        </span>
      ) : null}
      {comment.roundId ? (
        <span className={`${styles.pill} ${styles.pillPurple}`}>{comment.roundId}</span>
      ) : null}
      {comment.resolved && comment.resolvedBy !== 'agent' ? (
        <span className={`${styles.pill} ${styles.pillSuccess}`}>Resolved</span>
      ) : null}
    </>
  );
}

const ALL_SEVERITIES: readonly CommentSeverity[] = ['critical', 'warning', 'suggestion', 'note'];
const IDLE_CONTEXT_LOAD_STATE: ContextFileLoadState = { status: 'idle' };
const NOOP_REQUEST_CONTEXT_FILE = (_filePath: string) => {};
const EMPTY_CONTEXT_FILES: ContextFileSummary[] = [];
const EMPTY_CONTEXT_FILES_BY_PATH: Record<string, ContextFileLoadState> = {};

const EMPTY_COMMENTS: ReviewComment[] = [];
const EMPTY_NAV_ITEMS: NavigableComment[] = [];
const EMPTY_IMAGES_BY_KEY: Record<string, FileImageDiffState | undefined> = {};
const EMPTY_LOADING_KEYS: ReadonlySet<string> = new Set();
const NOOP_VOID = () => {};
const NOOP_CHANGE_NAV_SCOPE = (_scope: NavScope) => {};
const MAX_JUMP_RAF_ATTEMPTS = 6;

interface DuckTypedVirtualObserver {
  top?: number;
  scale?: number;
  syncVirtualizedTop?: () => void;
  getLinePosition?: (
    lineNumber: number,
    side?: CommentSide,
  ) => { top: number; height: number } | undefined;
}

function escapeCommentId(commentId: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(commentId);
  }
  return commentId.replace(/["\\]/g, '\\$&');
}

function findCommentElement(commentId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-comment-id="${escapeCommentId(commentId)}"]`);
}

function centerElement(el: HTMLElement | null): void {
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ behavior: 'auto', block: 'center' });
  }
}

function hasZeroRenderedHeight(el: HTMLElement | null, referenceEl: HTMLElement | null): boolean {
  if (
    !el ||
    !referenceEl ||
    typeof el.getBoundingClientRect !== 'function' ||
    typeof referenceEl.getBoundingClientRect !== 'function'
  ) {
    return false;
  }
  return referenceEl.getBoundingClientRect().height > 0 && el.getBoundingClientRect().height === 0;
}

function scrollVirtualizedAnnotationIntoView(
  virtualizer: ReturnType<typeof useVirtualizer>,
  diffsContainerEl: Element | null,
  lineNumber: number,
  side: CommentSide,
  kind: 'diff' | 'file',
  onDoneFallback: () => void,
): boolean {
  if (!virtualizer || !diffsContainerEl || typeof virtualizer.scrollSpanIntoView !== 'function') {
    return false;
  }
  const maybeObservers = (virtualizer as unknown as { observers?: unknown }).observers;
  if (!(maybeObservers instanceof Map)) {
    return false;
  }
  const rawObserver = maybeObservers.get(diffsContainerEl);
  if (!rawObserver || typeof rawObserver !== 'object') {
    return false;
  }
  const observer = rawObserver as DuckTypedVirtualObserver;
  if (typeof observer.getLinePosition !== 'function') {
    return false;
  }

  virtualizer.scrollSpanIntoView({
    align: 'center',
    resolveSpan: () => {
      const pos =
        kind === 'diff'
          ? observer.getLinePosition?.(lineNumber, side)
          : observer.getLinePosition?.(lineNumber);
      if (!pos || !Number.isFinite(pos.top) || !Number.isFinite(pos.height)) {
        return undefined;
      }
      observer.syncVirtualizedTop?.();
      const originTop =
        typeof observer.top === 'number' && Number.isFinite(observer.top) ? observer.top : 0;
      const scale =
        typeof observer.scale === 'number' && Number.isFinite(observer.scale) && observer.scale > 0
          ? observer.scale
          : 1;
      return {
        top: originTop + pos.top * scale,
        height: Math.max(pos.height * scale, 1),
      };
    },
    onDone: (result: 'settled' | 'cancelled') => {
      if (result === 'settled') {
        onDoneFallback();
      }
    },
  });
  return true;
}

interface CommentJumpControllerProps {
  commentJumpRequest?: { commentId: string; seq: number } | null;
  allNavItems: NavigableComment[];
  files: DiffFileSummary[];
  baseSha: string | null;
  patchKeyScope?: PatchKeyScope;
  patchesByKey: Record<string, FileDiffResponse | undefined>;
  loadingKeys: ReadonlySet<string>;
  contextFilesByPath: Record<string, ContextFileLoadState>;
  onRequestPatch: (file: DiffFileSummary) => void;
  onRequestContextFile?: (filePath: string) => void;
  onExpandGeneral: () => void;
  onExpandMissingOrphans: () => void;
  onExpandFile: (selectionKey: string) => void;
  onBumpForceCodeMode: (selectionKey: string) => void;
  onBumpForceExpandOrphans: (selectionKey: string) => void;
  onBumpForceExpandContext: (ctxKey: string) => void;
  onBumpForceExpandContextOrphans: (ctxKey: string) => void;
}

function CommentJumpController({
  commentJumpRequest,
  allNavItems,
  files,
  baseSha,
  patchKeyScope,
  patchesByKey,
  loadingKeys,
  contextFilesByPath,
  onRequestPatch,
  onRequestContextFile,
  onExpandGeneral,
  onExpandMissingOrphans,
  onExpandFile,
  onBumpForceCodeMode,
  onBumpForceExpandOrphans,
  onBumpForceExpandContext,
  onBumpForceExpandContextOrphans,
}: CommentJumpControllerProps) {
  const virtualizer = useVirtualizer();
  const activeSeqRef = useRef<number | null>(null);
  const completedSeqRef = useRef<number | null>(null);
  const requestedExpansionSeqRef = useRef<Map<number, Set<string>>>(new Map());
  const requestedLoadSeqRef = useRef<Set<string>>(new Set());
  const rafIdRef = useRef<number | null>(null);
  const finishRafIdRef = useRef<number | null>(null);
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  useEffect(
    () => () => {
      activeSeqRef.current = null;
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafIdRef.current);
      }
      rafIdRef.current = null;
      if (finishRafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(finishRafIdRef.current);
      }
      finishRafIdRef.current = null;
      (virtualizerRef.current as { cancelScroll?: () => void } | null)?.cancelScroll?.();
    },
    [],
  );

  useEffect(() => {
    const cancelPendingRaf = () => {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafIdRef.current);
      }
      rafIdRef.current = null;
    };
    const cancelPendingFinish = () => {
      if (finishRafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(finishRafIdRef.current);
      }
      finishRafIdRef.current = null;
    };
    const cancelActiveScroll = () => {
      (virtualizerRef.current as { cancelScroll?: () => void } | null)?.cancelScroll?.();
    };

    if (!commentJumpRequest) {
      activeSeqRef.current = null;
      cancelPendingRaf();
      cancelPendingFinish();
      cancelActiveScroll();
      return;
    }

    const { commentId, seq } = commentJumpRequest;
    if (completedSeqRef.current === seq) {
      return;
    }

    if (activeSeqRef.current !== seq) {
      cancelPendingRaf();
      cancelPendingFinish();
      cancelActiveScroll();
      activeSeqRef.current = seq;
      requestedExpansionSeqRef.current.clear();
      requestedLoadSeqRef.current.clear();
    }

    const markExpandedOnce = (key: string): boolean => {
      let set = requestedExpansionSeqRef.current.get(seq);
      if (!set) {
        set = new Set();
        requestedExpansionSeqRef.current.set(seq, set);
      }
      if (set.has(key)) return false;
      set.add(key);
      return true;
    };

    const item = allNavItems.find((entry) => entry.comment.id === commentId);
    if (!item) {
      completedSeqRef.current = seq;
      return;
    }

    if (item.bucket === 'general') {
      if (markExpandedOnce('general')) onExpandGeneral();
    } else if (item.bucket === 'missing-orphan') {
      if (markExpandedOnce('missing-orphan')) onExpandMissingOrphans();
    } else if (
      item.bucket === 'file-level' ||
      item.bucket === 'file-orphan' ||
      item.bucket === 'file-inline'
    ) {
      const targetFile = item.fileKey
        ? files.find((f) => getFileSelectionKey(f) === item.fileKey)
        : undefined;
      if (!targetFile) {
        completedSeqRef.current = seq;
        return;
      }
      const selectionKey = getFileSelectionKey(targetFile);
      const patchKey = getFilePatchKey(baseSha, targetFile, patchKeyScope);

      if (markExpandedOnce(`file:${selectionKey}`)) {
        onExpandFile(selectionKey);
      }
      if (item.bucket === 'file-orphan' && markExpandedOnce(`file-orphan:${selectionKey}`)) {
        onBumpForceExpandOrphans(selectionKey);
      }
      if (
        item.bucket === 'file-inline' &&
        isToggleableSvgFile(targetFile) &&
        markExpandedOnce(`svg-code:${selectionKey}`)
      ) {
        onBumpForceCodeMode(selectionKey);
      }

      if (item.bucket === 'file-inline' && !patchesByKey[patchKey]) {
        const loadToken = `${seq}:${patchKey}`;
        if (!loadingKeys.has(patchKey) && !requestedLoadSeqRef.current.has(loadToken)) {
          requestedLoadSeqRef.current.add(loadToken);
          onRequestPatch(targetFile);
          return;
        }
        if (loadingKeys.has(patchKey)) {
          return;
        }
        // Finished loading without patch data -> fall back to file card.
        completedSeqRef.current = seq;
        centerElement(document.getElementById(fileCardDomId(selectionKey)));
        return;
      }
    } else if (
      item.bucket === 'context-level' ||
      item.bucket === 'context-orphan' ||
      item.bucket === 'context-inline'
    ) {
      const ctxKey = item.fileKey ?? `context:${item.filePath}`;
      if (markExpandedOnce(`ctx:${ctxKey}`)) {
        onBumpForceExpandContext(ctxKey);
      }
      if (item.bucket === 'context-orphan' && markExpandedOnce(`ctx-orphan:${ctxKey}`)) {
        onBumpForceExpandContextOrphans(ctxKey);
      }

      const loadState = contextFilesByPath[item.filePath];
      if (item.bucket === 'context-inline') {
        if (!loadState || loadState.status === 'idle') {
          const loadToken = `${seq}:${ctxKey}`;
          if (!requestedLoadSeqRef.current.has(loadToken)) {
            requestedLoadSeqRef.current.add(loadToken);
            onRequestContextFile?.(item.filePath);
            return;
          }
        }
        if (loadState?.status === 'loading') {
          return;
        }
        if (loadState?.status === 'error') {
          completedSeqRef.current = seq;
          centerElement(document.getElementById(fileCardDomId(ctxKey)));
          return;
        }
      }
    }

    let attempts = 0;
    const tryScroll = () => {
      if (activeSeqRef.current !== seq || completedSeqRef.current === seq) {
        return;
      }
      attempts += 1;
      const commentEl = findCommentElement(commentId);
      if (commentEl) {
        const cardEl = item.fileKey ? document.getElementById(fileCardDomId(item.fileKey)) : null;
        const slotEl = commentEl.closest('[slot]');
        const isUnslotted =
          slotEl !== null &&
          (slotEl.assignedSlot === null || hasZeroRenderedHeight(commentEl, cardEl));
        if (
          isUnslotted &&
          item.fileKey &&
          item.resolvedLine !== null &&
          (item.bucket === 'file-inline' || item.bucket === 'context-inline')
        ) {
          const diffsContainerEl = cardEl?.querySelector('diffs-container') ?? null;
          const handled = scrollVirtualizedAnnotationIntoView(
            virtualizer,
            diffsContainerEl,
            item.resolvedLine,
            item.side,
            item.bucket === 'file-inline' ? 'diff' : 'file',
            () => {
              if (activeSeqRef.current !== seq) return;
              const finishCenter = () => {
                finishRafIdRef.current = null;
                if (activeSeqRef.current !== seq) return;
                const liveCommentEl = findCommentElement(commentId);
                const liveCardEl = item.fileKey
                  ? document.getElementById(fileCardDomId(item.fileKey))
                  : null;
                if (liveCommentEl && !hasZeroRenderedHeight(liveCommentEl, liveCardEl)) {
                  centerElement(liveCommentEl);
                } else {
                  centerElement(liveCardEl ?? liveCommentEl);
                }
              };
              if (typeof requestAnimationFrame === 'function') {
                cancelPendingFinish();
                finishRafIdRef.current = requestAnimationFrame(finishCenter);
              } else {
                finishCenter();
              }
            },
          );
          if (!handled) {
            centerElement(cardEl ?? commentEl);
          }
        } else {
          centerElement(
            hasZeroRenderedHeight(commentEl, cardEl) ? (cardEl ?? commentEl) : commentEl,
          );
        }
        completedSeqRef.current = seq;
        rafIdRef.current = null;
        return;
      }

      if (attempts < MAX_JUMP_RAF_ATTEMPTS && typeof requestAnimationFrame === 'function') {
        rafIdRef.current = requestAnimationFrame(tryScroll);
        return;
      }

      if (item.fileKey) {
        centerElement(document.getElementById(fileCardDomId(item.fileKey)));
      }
      completedSeqRef.current = seq;
      rafIdRef.current = null;
    };

    if (typeof requestAnimationFrame === 'function') {
      rafIdRef.current = requestAnimationFrame(tryScroll);
    } else {
      tryScroll();
    }

    return cancelPendingRaf;
  }, [
    allNavItems,
    baseSha,
    commentJumpRequest,
    contextFilesByPath,
    files,
    loadingKeys,
    onBumpForceCodeMode,
    onBumpForceExpandContext,
    onBumpForceExpandContextOrphans,
    onBumpForceExpandOrphans,
    onExpandFile,
    onExpandGeneral,
    onExpandMissingOrphans,
    onRequestContextFile,
    onRequestPatch,
    patchKeyScope,
    patchesByKey,
    virtualizer,
  ]);

  return null;
}
const VIRTUALIZER_CONFIG = {
  overscrollSize: 1000,
  intersectionObserverMargin: 2500,
};
const MAX_PARSED_DIFF_CACHE = 80;
const PARSED_DIFF_CACHE = new Map<string, { patch: string; fileDiff: FileDiffMetadata }>();

function getCachedParsedDiff(patchKey: string, patch: string): FileDiffMetadata {
  const cached = PARSED_DIFF_CACHE.get(patchKey);
  if (cached && cached.patch === patch) {
    PARSED_DIFF_CACHE.delete(patchKey);
    PARSED_DIFF_CACHE.set(patchKey, cached);
    return cached.fileDiff;
  }

  const parsed = parsePatchFiles(patch, { cacheKeyPrefix: patchKey });
  if (parsed.length !== 1 || parsed[0].files.length !== 1) {
    throw new Error('FileDiff: Provided patch must contain exactly 1 file diff');
  }
  const fileDiff = parsed[0].files[0];
  if (PARSED_DIFF_CACHE.has(patchKey)) {
    PARSED_DIFF_CACHE.delete(patchKey);
  } else if (PARSED_DIFF_CACHE.size >= MAX_PARSED_DIFF_CACHE) {
    const oldestKey = PARSED_DIFF_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      PARSED_DIFF_CACHE.delete(oldestKey);
    }
  }
  PARSED_DIFF_CACHE.set(patchKey, { patch, fileDiff });
  return fileDiff;
}

function areFileSummaryEqual(a: DiffFileSummary, b: DiffFileSummary): boolean {
  if (a === b) return true;
  return (
    a.path === b.path &&
    a.oldPath === b.oldPath &&
    a.status === b.status &&
    a.additions === b.additions &&
    a.deletions === b.deletions &&
    a.isBinary === b.isBinary &&
    a.contentHash === b.contentHash &&
    a.hasUncommitted === b.hasUncommitted &&
    a.worktreePath === b.worktreePath &&
    a.workerName === b.workerName
  );
}

interface CachedFileDiffProps {
  patch: string;
  patchKey: string;
  options: FileDiffOptions<MergedAnnotationPayload, undefined>;
  lineAnnotations: DiffLineAnnotation<MergedAnnotationPayload>[];
  selectedLines: SelectedLineRange | null;
  renderAnnotation: (annotation: DiffLineAnnotation<MergedAnnotationPayload>) => ReactNode;
}

const CachedFileDiff = memo(function CachedFileDiff({
  patch,
  patchKey,
  options,
  lineAnnotations,
  selectedLines,
  renderAnnotation,
}: CachedFileDiffProps) {
  const parsedDiff = useMemo(() => getCachedParsedDiff(patchKey, patch), [patch, patchKey]);

  return (
    <FileDiff<MergedAnnotationPayload>
      fileDiff={parsedDiff}
      options={options}
      lineAnnotations={lineAnnotations}
      selectedLines={selectedLines}
      renderAnnotation={renderAnnotation}
    />
  );
});

function serializePatchKeyScope(scope?: PatchKeyScope): string {
  if (!scope) return '';
  return `${scope.branch ?? ''}|${scope.turnId ?? ''}|${scope.turnMode ?? ''}|${scope.headRef ?? ''}|${scope.includeUncommitted === false ? '0' : '1'}`;
}

function formatTurnTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

interface FileDiffCardProps {
  baseSha: string | null;
  patchKeyScope?: PatchKeyScope;
  canComment: boolean;
  canToggleViewed: boolean;
  file: DiffFileSummary;
  collapseReason: AutoCollapseReason | undefined;
  patchResponse: FileDiffResponse | undefined;
  isLoading: boolean;
  imageDiff?: FileImageDiffState;
  isImageLoading?: boolean;
  isExpanded: boolean;
  isActive: boolean;
  isViewed: boolean;
  highlightedCommentId?: string | null;
  forceCodeModeSeq?: number;
  forceExpandOrphansSeq?: number;
  lazyMode: boolean;
  viewStyle: DiffViewStyle;
  theme: DiffTheme;
  fileComments: ReviewComment[];
  fileReplies: ReviewComment[];
  onToggleExpand: (selectionKey: string, nextExpanded: boolean) => void;
  onRequestPatch: (file: DiffFileSummary) => void;
  onRequestImage?: (file: DiffFileSummary, opts?: { force?: boolean }) => void;
  registerObserveNode: (
    selectionKey: string,
    node: HTMLElement | null,
    kind?: 'patch' | 'image' | 'context',
  ) => void;
  onToggleViewed: (file: DiffFileSummary, viewed: boolean) => void;
  onAddComment: (input: AddCommentInput) => Promise<void> | void;
  onUpdateComment: (
    id: string,
    patch: { body?: string; resolved?: boolean },
  ) => Promise<void> | void;
  onDeleteComment: (id: string) => Promise<void> | void;
  onTriageComment?: (id: string, action: TriageAction, body?: string) => Promise<void> | void;
}

function areFileDiffCardPropsEqual(prev: FileDiffCardProps, next: FileDiffCardProps): boolean {
  return (
    prev.baseSha === next.baseSha &&
    prev.canComment === next.canComment &&
    prev.canToggleViewed === next.canToggleViewed &&
    prev.patchKeyScope?.branch === next.patchKeyScope?.branch &&
    prev.patchKeyScope?.turnId === next.patchKeyScope?.turnId &&
    prev.patchKeyScope?.turnMode === next.patchKeyScope?.turnMode &&
    prev.patchKeyScope?.headRef === next.patchKeyScope?.headRef &&
    prev.patchKeyScope?.includeUncommitted === next.patchKeyScope?.includeUncommitted &&
    areFileSummaryEqual(prev.file, next.file) &&
    prev.collapseReason === next.collapseReason &&
    prev.patchResponse === next.patchResponse &&
    prev.isLoading === next.isLoading &&
    prev.imageDiff === next.imageDiff &&
    prev.isImageLoading === next.isImageLoading &&
    prev.isExpanded === next.isExpanded &&
    prev.isActive === next.isActive &&
    prev.isViewed === next.isViewed &&
    prev.highlightedCommentId === next.highlightedCommentId &&
    prev.forceCodeModeSeq === next.forceCodeModeSeq &&
    prev.forceExpandOrphansSeq === next.forceExpandOrphansSeq &&
    prev.lazyMode === next.lazyMode &&
    prev.viewStyle === next.viewStyle &&
    prev.theme === next.theme &&
    (prev.fileComments === next.fileComments ||
      areCommentArraysShallowEqual(prev.fileComments, next.fileComments)) &&
    (prev.fileReplies === next.fileReplies ||
      areCommentArraysShallowEqual(prev.fileReplies, next.fileReplies)) &&
    prev.onToggleExpand === next.onToggleExpand &&
    prev.onRequestPatch === next.onRequestPatch &&
    prev.onRequestImage === next.onRequestImage &&
    prev.registerObserveNode === next.registerObserveNode &&
    prev.onToggleViewed === next.onToggleViewed &&
    prev.onAddComment === next.onAddComment &&
    prev.onUpdateComment === next.onUpdateComment &&
    prev.onDeleteComment === next.onDeleteComment &&
    prev.onTriageComment === next.onTriageComment
  );
}

const FileDiffCard = memo(function FileDiffCard({
  baseSha,
  patchKeyScope,
  canComment,
  canToggleViewed,
  file,
  collapseReason,
  patchResponse,
  isLoading,
  imageDiff,
  isImageLoading = false,
  isExpanded,
  isActive,
  isViewed,
  highlightedCommentId = null,
  forceCodeModeSeq = 0,
  forceExpandOrphansSeq = 0,
  lazyMode,
  viewStyle,
  theme,
  fileComments,
  fileReplies,
  onToggleExpand,
  onRequestPatch,
  onRequestImage,
  registerObserveNode,
  onToggleViewed,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onTriageComment,
}: FileDiffCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const [fileComposerOpen, setFileComposerOpen] = useState(false);
  const [orphanedExpanded, setOrphanedExpanded] = useState(true);
  const [draft, setDraft] = useState<DraftLineComment | null>(null);
  const [svgMode, setSvgMode] = useState<'preview' | 'code'>('preview');

  const selectionKey = getFileSelectionKey(file);
  const patchKey = getFilePatchKey(baseSha, file, patchKeyScope);
  const isRaster = isPreviewableRasterFile(file);
  const isToggleableSvg = isToggleableSvgFile(file);
  const showImagePreview = isRaster || (isToggleableSvg && svgMode === 'preview');
  const isNonImageBinary =
    (file.isBinary || Boolean(patchResponse?.isBinary)) && !isRaster && !isToggleableSvg;

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset SVG preview mode whenever file.path changes
  useEffect(() => {
    setSvgMode('preview');
  }, [file.path]);

  useEffect(() => {
    if (forceCodeModeSeq > 0) {
      setSvgMode('code');
    }
  }, [forceCodeModeSeq]);

  useEffect(() => {
    if (forceExpandOrphansSeq > 0) {
      setOrphanedExpanded(true);
    }
  }, [forceExpandOrphansSeq]);

  // Clear stale selection drafts whenever the underlying patch changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear stale selection draft whenever patchKey changes
  useEffect(() => {
    setDraft(null);
  }, [patchKey]);

  // Close open composers and drafts when switching to read-only mode.
  useEffect(() => {
    if (!canComment) {
      setFileComposerOpen(false);
      setDraft(null);
    }
  }, [canComment]);

  const patchText = patchResponse?.patch ?? null;
  const reanchored = useMemo(
    () => reanchorComments(fileComments, patchText),
    [fileComments, patchText],
  );
  const canLoadPatch = !isRaster && !isNonImageBinary;
  // Don't falsely mark line comments as orphaned before the patch has loaded.
  const orphanedComments = patchResponse || !canLoadPatch ? reanchored.orphaned : [];
  const pendingLineCommentCount = patchResponse || !canLoadPatch ? 0 : reanchored.orphaned.length;
  const svgHiddenLineCommentCount = patchResponse
    ? reanchored.anchored.length
    : pendingLineCommentCount;
  const threadGroups = useMemo(
    () => groupAnnotationsByLine(reanchored.anchored),
    [reanchored.anchored],
  );

  // Register expanded, unloaded cards with the workspace's shared IntersectionObserver.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-register observer whenever patchKey changes
  useEffect(() => {
    const el = cardRef.current;
    if (!isExpanded || isNonImageBinary || !el) {
      registerObserveNode(selectionKey, null);
      return;
    }
    if (showImagePreview) {
      if (imageDiff || isImageLoading) {
        registerObserveNode(selectionKey, null);
        return;
      }
      registerObserveNode(selectionKey, el, 'image');
      return () => registerObserveNode(selectionKey, null);
    }
    if (patchResponse || isLoading) {
      registerObserveNode(selectionKey, null);
      return;
    }
    registerObserveNode(selectionKey, el, 'patch');
    return () => registerObserveNode(selectionKey, null);
  }, [
    imageDiff,
    isExpanded,
    isImageLoading,
    isLoading,
    isNonImageBinary,
    patchKey,
    patchResponse,
    registerObserveNode,
    selectionKey,
    showImagePreview,
  ]);

  const handleLineSelectionEnd = useCallback(
    (range: SelectedLineRange | null) => {
      if (!canComment || !range || !patchResponse?.patch) return;

      const normalized = normalizeSelectedLineRange(patchResponse.patch, range);
      const { quote, anchor } = extractQuoteAndAnchor(
        patchResponse.patch,
        normalized.side,
        normalized.startLine,
        normalized.endLine,
      );

      setDraft({
        side: normalized.side,
        startLine: normalized.startLine,
        endLine: normalized.endLine,
        quote,
        anchor,
        selectedRange: range,
      });
    },
    [canComment, patchResponse],
  );

  const diffOptions = useMemo(
    () =>
      buildBaseDiffOptions<MergedAnnotationPayload>(theme, viewStyle, {
        disableFileHeader: true,
        enableLineSelection: canComment,
        onLineSelectionEnd: handleLineSelectionEnd,
      }),
    [canComment, handleLineSelectionEnd, theme, viewStyle],
  );

  // Merge thread + active draft sharing the same (side, lineNumber) into one
  // slot annotation so light-DOM slot projection never collides.
  const lineAnnotations = useMemo<DiffLineAnnotation<MergedAnnotationPayload>[]>(() => {
    const merged = new Map<string, DiffLineAnnotation<MergedAnnotationPayload>>();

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
  }, [draft, threadGroups]);

  const commentHandlersRef = useRef({
    onAddComment,
    onUpdateComment,
    onDeleteComment,
    onTriageComment,
  });
  commentHandlersRef.current = {
    onAddComment,
    onUpdateComment,
    onDeleteComment,
    onTriageComment,
  };

  const localRepliesByParentId = useMemo(() => {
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
  }, [fileReplies]);

  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<MergedAnnotationPayload>) => {
      const { thread, draft: annotationDraft } = annotation.metadata;
      const anchorComment = thread?.comments[thread.comments.length - 1];

      return (
        <div>
          {thread ? (
            <CommentThread
              key={`${thread.side}:${thread.lineNumber}`}
              thread={thread}
              repliesByParentId={localRepliesByParentId}
              highlightedCommentId={highlightedCommentId}
              onTriage={
                commentHandlersRef.current.onTriageComment
                  ? (id, action, body) =>
                      body !== undefined
                        ? commentHandlersRef.current.onTriageComment?.(id, action, body)
                        : commentHandlersRef.current.onTriageComment?.(id, action)
                  : undefined
              }
              onReply={async (body) => {
                if (!anchorComment) return;
                await commentHandlersRef.current.onAddComment({
                  filePath: file.path,
                  side: thread.side,
                  lineNumber: anchorComment.resolvedLineNumber || anchorComment.lineNumber,
                  endLineNumber: anchorComment.resolvedEndLineNumber || anchorComment.endLineNumber,
                  quote: anchorComment.quote,
                  anchor: anchorComment.anchor,
                  body,
                });
              }}
              onResolveToggle={(id, resolved) =>
                commentHandlersRef.current.onUpdateComment(id, { resolved })
              }
              onEdit={(id, body) => commentHandlersRef.current.onUpdateComment(id, { body })}
              onDelete={(id) => commentHandlersRef.current.onDeleteComment(id)}
            />
          ) : null}

          {annotationDraft ? (
            <CommentComposer
              key={`${annotationDraft.side}:${annotationDraft.startLine}:${annotationDraft.endLine}`}
              className={styles.inlineComposerSlot}
              label={`Comment on ${
                annotationDraft.side === 'additions' ? '+' : '\u2212'
              }${formatLineSpan(annotationDraft.startLine, annotationDraft.endLine)}`}
              placeholder="Leave a review comment on the selected lines\u2026"
              submitLabel="Add comment"
              onCancel={() => setDraft(null)}
              onSubmit={async (body) => {
                await commentHandlersRef.current.onAddComment({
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
    [file.path, highlightedCommentId, localRepliesByParentId],
  );

  const proposedFileCount = useMemo(
    () => fileComments.filter(isProposedComment).length,
    [fileComments],
  );
  const unresolvedFileCount = useMemo(
    () => fileComments.filter(isActiveUnresolvedComment).length,
    [fileComments],
  );
  const eligibleFileComments = useMemo(
    () => fileComments.filter(isRoundEligibleComment),
    [fileComments],
  );
  const allEligibleResolved =
    eligibleFileComments.length > 0 &&
    proposedFileCount === 0 &&
    eligibleFileComments.every((c) => c.resolved);
  const allAgentResolved =
    allEligibleResolved && eligibleFileComments.every((c) => c.resolvedBy === 'agent');

  const displayPath = file.oldPath ? `${file.oldPath} \u2192 ${file.path}` : file.path;

  const showFileComposer = canComment && fileComposerOpen;
  const hasFileStrip = reanchored.fileLevel.length > 0 || showFileComposer;
  const hasOrphaned = orphanedComments.length > 0;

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
          isExpanded || hasFileStrip || hasOrphaned ? styles.fileHeaderExpanded : ''
        }`}
      >
        <div className={styles.fileHeaderLeft}>
          <button
            type="button"
            className={styles.expandBtn}
            aria-expanded={isExpanded}
            aria-label={isExpanded ? `Collapse ${file.path}` : `Expand ${file.path}`}
            onClick={() => {
              const nextExpanded = !isExpanded;
              onToggleExpand(selectionKey, nextExpanded);
              if (nextExpanded) {
                if (showImagePreview) {
                  if (!imageDiff && !isImageLoading) {
                    onRequestImage?.(file);
                  }
                } else if (!isNonImageBinary && !patchResponse && !isLoading) {
                  onRequestPatch(file);
                }
              }
            }}
          >
            {isExpanded ? '\u25be' : '\u25b8'}
          </button>

          <span
            className={`${statusBadges.statusBadge} ${statusBadges[statusBadgeKey(file.status)]}`}
          >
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

          {collapseReason ? (
            <span className={styles.pill}>{formatAutoCollapseLabel(collapseReason)}</span>
          ) : null}

          {proposedFileCount > 0 ? (
            <span className={`${commentStyles.badge} ${commentStyles.proposedBadge}`}>
              {proposedFileCount} proposed
            </span>
          ) : null}

          {unresolvedFileCount > 0 ? (
            <span
              className={`${styles.pill} ${styles.pillWarning}`}
              title={`${unresolvedFileCount} unresolved / ${fileComments.length} total comments`}
            >
              {unresolvedFileCount} open
            </span>
          ) : allEligibleResolved ? (
            allAgentResolved ? (
              <span className={`${commentStyles.badge} ${commentStyles.agentResolvedBadge}`}>
                Agent resolved
              </span>
            ) : (
              <span
                className={`${styles.pill} ${styles.pillSuccess}`}
                title={`${eligibleFileComments.length} resolved comments`}
              >
                {eligibleFileComments.length} resolved
              </span>
            )
          ) : null}
        </div>

        <div className={styles.fileHeaderRight}>
          {isToggleableSvg ? (
            // biome-ignore lint/a11y/useSemanticElements: segmented control group styled with flexbox div
            <div className={controls.segmented} role="group" aria-label="SVG view mode">
              <button
                type="button"
                className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${
                  svgMode === 'preview' ? controls.segmentBtnActive : ''
                }`}
                aria-pressed={svgMode === 'preview'}
                onClick={() => {
                  if (!isExpanded) onToggleExpand(selectionKey, true);
                  setSvgMode('preview');
                  if (!imageDiff && !isImageLoading) {
                    onRequestImage?.(file);
                  }
                }}
              >
                Preview
              </button>
              <button
                type="button"
                className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${
                  svgMode === 'code' ? controls.segmentBtnActive : ''
                }`}
                aria-pressed={svgMode === 'code'}
                onClick={() => {
                  if (!isExpanded) onToggleExpand(selectionKey, true);
                  setSvgMode('code');
                  if (!patchResponse && !isLoading) {
                    onRequestPatch(file);
                  }
                }}
              >
                Code
              </button>
            </div>
          ) : null}

          {isRaster ? (
            <span className={styles.pill}>image</span>
          ) : isNonImageBinary ? (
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

          {canComment ? (
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm}`}
              onClick={() => setFileComposerOpen((prev) => !prev)}
            >
              Comment on File
            </button>
          ) : null}

          {canToggleViewed ? (
            <label className={styles.viewedLabel}>
              <input
                type="checkbox"
                className={styles.viewedCheckbox}
                checked={isViewed}
                onChange={(e) => onToggleViewed(file, e.target.checked)}
              />
              <span>Viewed</span>
            </label>
          ) : null}
        </div>
      </div>

      {hasFileStrip ? (
        <div className={styles.fileCommentsStrip}>
          {reanchored.fileLevel.length > 0 ? (
            <div className={styles.simpleCommentList}>
              {reanchored.fileLevel.map((comment) => (
                <CommentItem
                  key={comment.id}
                  comment={comment}
                  variant="card"
                  isHighlighted={highlightedCommentId === comment.id}
                  replies={localRepliesByParentId.get(comment.id)}
                  onTriage={onTriageComment}
                  meta={renderStandardCommentMeta(comment)}
                  onUpdate={onUpdateComment}
                  onDelete={onDeleteComment}
                />
              ))}
            </div>
          ) : null}

          {showFileComposer ? (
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
                <CommentItem
                  key={comment.id}
                  comment={comment}
                  variant="orphan"
                  isHighlighted={highlightedCommentId === comment.id}
                  replies={localRepliesByParentId.get(comment.id)}
                  onTriage={onTriageComment}
                  meta={renderStandardCommentMeta(comment, true)}
                  beforeBody={
                    comment.quote ? <pre className={styles.quotePre}>{comment.quote}</pre> : null
                  }
                  onUpdate={onUpdateComment}
                  onDelete={onDeleteComment}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {isToggleableSvg && svgMode === 'preview' && svgHiddenLineCommentCount > 0 ? (
        <div className={styles.diffNotice}>
          <span>
            {svgHiddenLineCommentCount} line{' '}
            {svgHiddenLineCommentCount === 1 ? 'comment' : 'comments'} &mdash; switch to Code to
            view inline.
          </span>
          <button
            type="button"
            className={`${controls.btn} ${controls.btnSm}`}
            onClick={() => {
              if (!isExpanded) onToggleExpand(selectionKey, true);
              setSvgMode('code');
              if (!patchResponse && !isLoading) {
                onRequestPatch(file);
              }
            }}
          >
            View Code
          </button>
        </div>
      ) : !patchResponse && pendingLineCommentCount > 0 ? (
        <div className={styles.diffNotice}>
          <span>
            {pendingLineCommentCount} line {pendingLineCommentCount === 1 ? 'comment' : 'comments'}{' '}
            &mdash; load diff to anchor inline.
          </span>
        </div>
      ) : null}

      {isExpanded ? (
        <div className={styles.diffBody}>
          {showImagePreview ? (
            <ImageDiffViewer
              filePath={file.path}
              fileStatus={file.status}
              viewStyle={viewStyle}
              imageDiff={imageDiff}
              isLoading={isImageLoading}
              onRetry={() => onRequestImage?.(file, { force: true })}
            />
          ) : isNonImageBinary || patchResponse?.isBinary ? (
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
                className={`${controls.btn} ${controls.btnSm}`}
                onClick={() => onRequestPatch(file)}
              >
                Load diff
              </button>
            </div>
          ) : patchResponse.notice === 'oversized' ? (
            <div className={styles.diffNotice}>
              <span>Diff exceeds the size limit for turn snapshot storage.</span>
            </div>
          ) : patchResponse.notice === 'expired' ? (
            <div className={styles.diffNotice}>
              <span>Turn snapshot blob is expired or no longer available.</span>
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
              <DiffErrorBoundary key={patchKey} filePath={file.path} rawPatch={patchResponse.patch}>
                <CachedFileDiff
                  patch={patchResponse.patch}
                  patchKey={patchKey}
                  options={diffOptions}
                  lineAnnotations={lineAnnotations}
                  selectedLines={draft?.selectedRange ?? null}
                  renderAnnotation={renderAnnotation}
                />
              </DiffErrorBoundary>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}, areFileDiffCardPropsEqual);

export function DiffWorkspace({
  baseSha,
  files,
  allBranchFiles,
  showMissingFileOrphans = true,
  patchesByKey,
  loadingKeys,
  onRequestPatch,
  onRequestPatches,
  imagesByKey = EMPTY_IMAGES_BY_KEY,
  imageLoadingKeys = EMPTY_LOADING_KEYS,
  onRequestImage,
  onRequestImages,
  viewStyle,
  theme,
  comments,
  viewedMap,
  onToggleViewed,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onTriageComment,
  onBulkTriageComments,
  contextFiles = EMPTY_CONTEXT_FILES,
  contextFilesByPath = EMPTY_CONTEXT_FILES_BY_PATH,
  onRequestContextFile,
  onRequestContextFiles,
  showDismissed,
  onToggleShowDismissed,
  activeSource: controlledActiveSource,
  onChangeActiveSource,
  activeSeverity: controlledActiveSeverity,
  onChangeActiveSeverity,
  agentResolvedOnly: controlledAgentResolvedOnly,
  onToggleAgentResolvedOnly,
  allNavItems = EMPTY_NAV_ITEMS,
  scopedNavItems = EMPTY_NAV_ITEMS,
  navScope = 'attention',
  onChangeNavScope,
  activeCommentId = null,
  highlightedCommentId = null,
  commentJumpRequest = null,
  onPrevComment,
  onNextComment,
  showContextFiles = true,
  activeFileKey,
  activeBrief,
  activeTurn = null,
  canComment = true,
  canToggleViewed = canComment,
  patchKeyScope,
  emptyMessage,
  contributingCommits,
  onJumpToPlan,
}: DiffWorkspaceProps) {
  const [generalExpanded, setGeneralExpanded] = useState(false);
  const [generalComposerOpen, setGeneralComposerOpen] = useState(false);
  const [scopeExpanded, setScopeExpanded] = useState(false);
  const [missingOrphansExpanded, setMissingOrphansExpanded] = useState(true);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [internalActiveSource, setInternalActiveSource] = useState('');
  const [internalActiveSeverity, setInternalActiveSeverity] = useState<CommentSeverity | ''>('');
  const [internalAgentResolvedOnly, setInternalAgentResolvedOnly] = useState(false);
  const [internalShowDismissed, setInternalShowDismissed] = useState(false);
  const [forceCodeModeSeqByKey, setForceCodeModeSeqByKey] = useState<Record<string, number>>({});
  const [forceExpandOrphansSeqByKey, setForceExpandOrphansSeqByKey] = useState<
    Record<string, number>
  >({});
  const [forceExpandContextSeqByKey, setForceExpandContextSeqByKey] = useState<
    Record<string, number>
  >({});
  const [forceExpandContextOrphansSeqByKey, setForceExpandContextOrphansSeqByKey] = useState<
    Record<string, number>
  >({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);

  const activeSource = controlledActiveSource ?? internalActiveSource;
  const activeSeverity = controlledActiveSeverity ?? internalActiveSeverity;
  const agentResolvedOnly = controlledAgentResolvedOnly ?? internalAgentResolvedOnly;

  const handleChangeActiveSource = useCallback(
    (source: string) => {
      if (onChangeActiveSource) {
        onChangeActiveSource(source);
      } else {
        setInternalActiveSource(source);
      }
    },
    [onChangeActiveSource],
  );

  const handleChangeActiveSeverity = useCallback(
    (severity: CommentSeverity | '') => {
      if (onChangeActiveSeverity) {
        onChangeActiveSeverity(severity);
      } else {
        setInternalActiveSeverity(severity);
      }
    },
    [onChangeActiveSeverity],
  );

  const handleToggleAgentResolvedOnly = useCallback(() => {
    if (onToggleAgentResolvedOnly) {
      onToggleAgentResolvedOnly();
    } else {
      setInternalAgentResolvedOnly((prev) => !prev);
    }
  }, [onToggleAgentResolvedOnly]);

  const effectiveShowDismissed = showDismissed ?? internalShowDismissed;
  const handleToggleDismissed = useCallback(() => {
    if (onToggleShowDismissed) {
      onToggleShowDismissed();
    } else {
      setInternalShowDismissed((prev) => !prev);
    }
  }, [onToggleShowDismissed]);

  const handleExpandGeneral = useCallback(() => setGeneralExpanded(true), []);
  const handleExpandMissingOrphans = useCallback(() => setMissingOrphansExpanded(true), []);
  const handleExpandFile = useCallback((selectionKey: string) => {
    setExpandedOverrides((prev) =>
      prev[selectionKey] === true ? prev : { ...prev, [selectionKey]: true },
    );
  }, []);
  const handleBumpForceCodeMode = useCallback((selectionKey: string) => {
    setForceCodeModeSeqByKey((prev) => ({
      ...prev,
      [selectionKey]: (prev[selectionKey] ?? 0) + 1,
    }));
  }, []);
  const handleBumpForceExpandOrphans = useCallback((selectionKey: string) => {
    setForceExpandOrphansSeqByKey((prev) => ({
      ...prev,
      [selectionKey]: (prev[selectionKey] ?? 0) + 1,
    }));
  }, []);
  const handleBumpForceExpandContext = useCallback((ctxKey: string) => {
    setForceExpandContextSeqByKey((prev) => ({
      ...prev,
      [ctxKey]: (prev[ctxKey] ?? 0) + 1,
    }));
  }, []);
  const handleBumpForceExpandContextOrphans = useCallback((ctxKey: string) => {
    setForceExpandContextOrphansSeqByKey((prev) => ({
      ...prev,
      [ctxKey]: (prev[ctxKey] ?? 0) + 1,
    }));
  }, []);

  const lazyMode = useMemo(() => shouldUseLazyLoading(files), [files]);

  const autoCollapseByKey = useMemo(() => {
    const map = new Map<string, ReturnType<typeof shouldAutoCollapse>>();
    for (const file of files) {
      map.set(getFileSelectionKey(file), shouldAutoCollapse(file));
    }
    return map;
  }, [files]);

  // Reactive scroll root for shared IntersectionObserver (undefined until ref attaches).
  const [scrollRoot, setScrollRoot] = useState<Element | null | undefined>(undefined);
  const setScrollAnchor = useCallback((el: Element | null) => {
    if (!el) return;
    const nextRoot = styles.virtualizerRoot ? el.closest(`.${styles.virtualizerRoot}`) : null;
    setScrollRoot((prev) => (prev === nextRoot ? prev : nextRoot));
  }, []);

  // Shared IntersectionObserver + 1-frame micro-batching for lazy patch/image/context loads.
  const observerRef = useRef<IntersectionObserver | null>(null);
  const observedNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const observedKindsRef = useRef<Map<string, 'patch' | 'image' | 'context'>>(new Map());
  const filesByKeyRef = useRef<Map<string, DiffFileSummary>>(new Map());
  const baseShaRef = useRef(baseSha);
  const patchKeyScopeRef = useRef(patchKeyScope);
  const scopeKey = `${baseSha ?? ''}\0${serializePatchKeyScope(patchKeyScope)}`;
  const prevScopeKeyRef = useRef(scopeKey);
  const patchesByKeyRef = useRef(patchesByKey);
  const loadingKeysRef = useRef(loadingKeys);
  const imagesByKeyRef = useRef(imagesByKey);
  const imageLoadingKeysRef = useRef(imageLoadingKeys);
  const contextFilesByPathRef = useRef(contextFilesByPath);
  const onRequestPatchRef = useRef(onRequestPatch);
  const onRequestPatchesRef = useRef(onRequestPatches);
  const onRequestImageRef = useRef(onRequestImage);
  const onRequestImagesRef = useRef(onRequestImages);
  const onRequestContextFileRef = useRef(onRequestContextFile);
  const onRequestContextFilesRef = useRef(onRequestContextFiles);
  const autoRequestedRef = useRef<Set<string>>(new Set());
  const everHadPatchRef = useRef<Set<string>>(new Set());
  const autoRequestedImageRef = useRef<Set<string>>(new Set());
  const everHadImageRef = useRef<Set<string>>(new Set());
  const autoRequestedContextRef = useRef<Set<string>>(new Set());
  const everHadContextRef = useRef<Set<string>>(new Set());
  const pendingPatchBatchRef = useRef<Map<string, DiffFileSummary>>(new Map());
  const pendingImageBatchRef = useRef<Map<string, DiffFileSummary>>(new Map());
  const pendingContextBatchRef = useRef<Set<string>>(new Set());
  const flushTimerRef = useRef<{ kind: 'raf' | 'timeout'; id: number } | null>(null);

  const getObserveChannel = useCallback((kind: 'patch' | 'image') => {
    if (kind === 'image') {
      return {
        cacheRef: imagesByKeyRef,
        loadingRef: imageLoadingKeysRef,
        autoRequestedRef: autoRequestedImageRef,
        everHadRef: everHadImageRef,
        pendingBatchRef: pendingImageBatchRef,
        requestBatch: (batch: DiffFileSummary[]) => {
          if (onRequestImagesRef.current) {
            onRequestImagesRef.current(batch);
          } else if (onRequestImageRef.current) {
            for (const file of batch) {
              onRequestImageRef.current(file);
            }
          }
        },
      };
    }
    return {
      cacheRef: patchesByKeyRef,
      loadingRef: loadingKeysRef,
      autoRequestedRef,
      everHadRef: everHadPatchRef,
      pendingBatchRef: pendingPatchBatchRef,
      requestBatch: (batch: DiffFileSummary[]) => {
        if (onRequestPatchesRef.current) {
          onRequestPatchesRef.current(batch);
        } else {
          for (const file of batch) {
            onRequestPatchRef.current(file);
          }
        }
      },
    };
  }, []);

  if (prevScopeKeyRef.current !== scopeKey) {
    prevScopeKeyRef.current = scopeKey;
    if (flushTimerRef.current !== null) {
      if (flushTimerRef.current.kind === 'raf' && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(flushTimerRef.current.id);
      } else {
        window.clearTimeout(flushTimerRef.current.id);
      }
      flushTimerRef.current = null;
    }
    for (const kind of ['patch', 'image'] as const) {
      const channel = getObserveChannel(kind);
      channel.pendingBatchRef.current.clear();
      channel.autoRequestedRef.current.clear();
      channel.everHadRef.current.clear();
    }
    pendingContextBatchRef.current.clear();
    autoRequestedContextRef.current.clear();
    everHadContextRef.current.clear();
  }
  baseShaRef.current = baseSha;
  patchKeyScopeRef.current = patchKeyScope;
  patchesByKeyRef.current = patchesByKey;
  loadingKeysRef.current = loadingKeys;
  imagesByKeyRef.current = imagesByKey;
  imageLoadingKeysRef.current = imageLoadingKeys;
  contextFilesByPathRef.current = contextFilesByPath;
  onRequestPatchRef.current = onRequestPatch;
  onRequestPatchesRef.current = onRequestPatches;
  onRequestImageRef.current = onRequestImage;
  onRequestImagesRef.current = onRequestImages;
  onRequestContextFileRef.current = onRequestContextFile;
  onRequestContextFilesRef.current = onRequestContextFiles;

  const filesByKey = useMemo(() => {
    const map = new Map<string, DiffFileSummary>();
    for (const file of files) {
      map.set(getFileSelectionKey(file), file);
    }
    return map;
  }, [files]);
  filesByKeyRef.current = filesByKey;

  // Clear autoRequested entries when a previously-loaded patch, image, or context file is evicted by LRU.
  useEffect(() => {
    const channels = [
      { cache: patchesByKey, loading: loadingKeys, channel: getObserveChannel('patch') },
      { cache: imagesByKey, loading: imageLoadingKeys, channel: getObserveChannel('image') },
    ];
    for (const file of files) {
      const patchKey = getFilePatchKey(baseSha, file, patchKeyScope);
      for (const { cache, loading, channel } of channels) {
        if (cache[patchKey]) {
          channel.everHadRef.current.add(patchKey);
        } else if (channel.everHadRef.current.has(patchKey) && !loading.has(patchKey)) {
          channel.everHadRef.current.delete(patchKey);
          channel.autoRequestedRef.current.delete(patchKey);
        }
      }
    }
    for (const cf of contextFiles) {
      const loadState = contextFilesByPath[cf.path];
      if (loadState?.status === 'loaded') {
        everHadContextRef.current.add(cf.path);
      } else if (everHadContextRef.current.has(cf.path) && loadState?.status !== 'loading') {
        everHadContextRef.current.delete(cf.path);
        autoRequestedContextRef.current.delete(cf.path);
      }
    }
  }, [
    baseSha,
    contextFiles,
    contextFilesByPath,
    files,
    getObserveChannel,
    imageLoadingKeys,
    imagesByKey,
    loadingKeys,
    patchKeyScope,
    patchesByKey,
  ]);

  const flushPendingBatch = useCallback(() => {
    flushTimerRef.current = null;
    for (const kind of ['patch', 'image'] as const) {
      const channel = getObserveChannel(kind);
      if (channel.pendingBatchRef.current.size === 0) continue;
      const batch = Array.from(channel.pendingBatchRef.current.values());
      channel.pendingBatchRef.current.clear();
      channel.requestBatch(batch);
    }
    if (pendingContextBatchRef.current.size > 0) {
      const paths = Array.from(pendingContextBatchRef.current);
      pendingContextBatchRef.current.clear();
      if (onRequestContextFilesRef.current) {
        onRequestContextFilesRef.current(paths);
      } else if (onRequestContextFileRef.current) {
        for (const path of paths) {
          onRequestContextFileRef.current(path);
        }
      }
    }
  }, [getObserveChannel]);

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(flushPendingBatch);
      flushTimerRef.current = { kind: 'raf', id };
    } else {
      const id = window.setTimeout(flushPendingBatch, 16);
      flushTimerRef.current = { kind: 'timeout', id };
    }
  }, [flushPendingBatch]);

  useEffect(() => {
    if (scrollRoot === undefined || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        let added = false;
        for (const entry of entries) {
          const selectionKey = entry.target.getAttribute('data-file-key');
          const contextPathAttr = entry.target.getAttribute('data-context-file');
          const kind = selectionKey
            ? (observedKindsRef.current.get(selectionKey) ??
              (contextPathAttr ? 'context' : 'patch'))
            : contextPathAttr
              ? 'context'
              : null;

          if (kind === 'context') {
            const contextPath =
              contextPathAttr ??
              (selectionKey?.startsWith('context:') ? selectionKey.slice('context:'.length) : null);
            if (!contextPath) continue;
            const loadState = contextFilesByPathRef.current[contextPath];
            const isCached = loadState?.status === 'loaded';
            const isInFlight = loadState?.status === 'loading';
            const isError = loadState?.status === 'error';

            if (!entry.isIntersecting) {
              if (!isCached && !isInFlight) {
                autoRequestedContextRef.current.delete(contextPath);
              }
              continue;
            }
            if (
              isCached ||
              isInFlight ||
              isError ||
              autoRequestedContextRef.current.has(contextPath)
            ) {
              continue;
            }
            autoRequestedContextRef.current.add(contextPath);
            pendingContextBatchRef.current.add(contextPath);
            added = true;
            continue;
          }

          if (!selectionKey || !kind) continue;
          const file = filesByKeyRef.current.get(selectionKey);
          if (!file) continue;
          const patchKey = getFilePatchKey(baseShaRef.current, file, patchKeyScopeRef.current);
          const channel = getObserveChannel(kind);
          const isCached = Boolean(channel.cacheRef.current[patchKey]);
          const isInFlight = channel.loadingRef.current.has(patchKey);

          if (!entry.isIntersecting) {
            if (!isCached && !isInFlight) {
              channel.autoRequestedRef.current.delete(patchKey);
            }
            continue;
          }
          if (isCached || isInFlight || channel.autoRequestedRef.current.has(patchKey)) {
            continue;
          }
          channel.autoRequestedRef.current.add(patchKey);
          channel.pendingBatchRef.current.set(selectionKey, file);
          added = true;
        }
        if (added) {
          scheduleFlush();
        }
      },
      { root: scrollRoot, rootMargin: '300px 0px' },
    );

    observerRef.current = observer;
    for (const el of observedNodesRef.current.values()) {
      observer.observe(el);
    }

    return () => {
      observer.disconnect();
      observerRef.current = null;
      if (flushTimerRef.current !== null) {
        if (flushTimerRef.current.kind === 'raf' && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(flushTimerRef.current.id);
        } else {
          window.clearTimeout(flushTimerRef.current.id);
        }
        flushTimerRef.current = null;
      }
      for (const kind of ['patch', 'image'] as const) {
        const channel = getObserveChannel(kind);
        for (const file of channel.pendingBatchRef.current.values()) {
          channel.autoRequestedRef.current.delete(
            getFilePatchKey(baseShaRef.current, file, patchKeyScopeRef.current),
          );
        }
        channel.pendingBatchRef.current.clear();
      }
      for (const path of pendingContextBatchRef.current) {
        autoRequestedContextRef.current.delete(path);
      }
      pendingContextBatchRef.current.clear();
    };
  }, [getObserveChannel, scheduleFlush, scrollRoot]);

  const registerObserveNode = useCallback(
    (
      selectionKey: string,
      node: HTMLElement | null,
      kind: 'patch' | 'image' | 'context' = 'patch',
    ) => {
      const prev = observedNodesRef.current.get(selectionKey);
      if (prev === node) {
        if (node) {
          observedKindsRef.current.set(selectionKey, kind);
        }
        return;
      }
      if (prev && observerRef.current) {
        observerRef.current.unobserve(prev);
      }
      if (node) {
        observedNodesRef.current.set(selectionKey, node);
        observedKindsRef.current.set(selectionKey, kind);
        observerRef.current?.observe(node);
      } else {
        observedNodesRef.current.delete(selectionKey);
        observedKindsRef.current.delete(selectionKey);
      }
    },
    [],
  );

  const { topLevel: topLevelComments, repliesByParentId } = useMemo(
    () => splitTopLevelAndReplies(comments),
    [comments],
  );

  const hasTriageableComments = useMemo(
    () => computeHasTriageableComments(topLevelComments),
    [topLevelComments],
  );

  const availableSources = useMemo(() => {
    const set = new Set<string>();
    for (const c of topLevelComments) {
      if (c.source) set.add(c.source);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [topLevelComments]);

  useEffect(() => {
    if (!hasTriageableComments) {
      if (activeSource) handleChangeActiveSource('');
      if (activeSeverity) handleChangeActiveSeverity('');
      if (agentResolvedOnly) handleToggleAgentResolvedOnly();
      return;
    }
    if (activeSource && !availableSources.includes(activeSource)) {
      handleChangeActiveSource('');
    }
  }, [
    activeSeverity,
    activeSource,
    agentResolvedOnly,
    availableSources,
    handleChangeActiveSeverity,
    handleChangeActiveSource,
    handleToggleAgentResolvedOnly,
    hasTriageableComments,
  ]);

  const allProposedCount = useMemo(
    () => topLevelComments.filter(isProposedComment).length,
    [topLevelComments],
  );

  const dismissedCount = useMemo(
    () => topLevelComments.filter(isDismissedComment).length,
    [topLevelComments],
  );

  const matchingProposedCount = useMemo(
    () =>
      topLevelComments.filter(
        (c) =>
          isProposedComment(c) &&
          (!activeSource || c.source === activeSource) &&
          (!activeSeverity || c.severity === activeSeverity),
      ).length,
    [activeSeverity, activeSource, topLevelComments],
  );

  const visibleTopLevelComments = useMemo(
    () =>
      filterVisibleTopLevelComments(
        topLevelComments,
        {
          activeSource,
          activeSeverity,
          agentResolvedOnly,
          showDismissed: effectiveShowDismissed,
        },
        hasTriageableComments,
      ),
    [
      activeSeverity,
      activeSource,
      agentResolvedOnly,
      effectiveShowDismissed,
      hasTriageableComments,
      topLevelComments,
    ],
  );

  const attentionCount = useMemo(
    () => filterNavListByScope(allNavItems, 'attention').length,
    [allNavItems],
  );

  const currentNavIndex = useMemo(() => {
    if (!activeCommentId || scopedNavItems.length === 0) return -1;
    return scopedNavItems.findIndex((item) => item.comment.id === activeCommentId);
  }, [activeCommentId, scopedNavItems]);

  const showStepper = canComment && allNavItems.length > 0;

  const handleBulkTriage = useCallback(
    async (action: 'approve' | 'dismiss') => {
      if (!onBulkTriageComments || matchingProposedCount === 0) return;
      setBulkBusy(true);
      setBulkError(null);
      try {
        await onBulkTriageComments(action, activeSource || undefined, activeSeverity || undefined);
      } catch (err) {
        setBulkError(getErrorMessage(err));
      } finally {
        setBulkBusy(false);
      }
    },
    [activeSeverity, activeSource, matchingProposedCount, onBulkTriageComments],
  );

  const generalComments = useMemo(
    () => visibleTopLevelComments.filter((c) => c.filePath === '' && c.lineNumber === 0),
    [visibleTopLevelComments],
  );
  const unresolvedGeneralCount = useMemo(
    () => generalComments.filter(isActiveUnresolvedComment).length,
    [generalComments],
  );

  const allBranchFilePathSet = useMemo(() => {
    const set = new Set<string>();
    for (const f of allBranchFiles ?? []) {
      set.add(f.path);
    }
    for (const f of files) {
      set.add(f.path);
    }
    return set;
  }, [allBranchFiles, files]);

  const existingContextFilePathSet = useMemo(() => {
    const set = new Set<string>();
    for (const cf of contextFiles) {
      if (cf.exists) set.add(cf.path);
    }
    return set;
  }, [contextFiles]);

  const missingFileComments = useMemo(() => {
    if (!showMissingFileOrphans) return [];
    return visibleTopLevelComments.filter(
      (c) =>
        c.filePath !== '' &&
        !allBranchFilePathSet.has(c.filePath) &&
        !existingContextFilePathSet.has(c.filePath),
    );
  }, [
    allBranchFilePathSet,
    existingContextFilePathSet,
    showMissingFileOrphans,
    visibleTopLevelComments,
  ]);

  const missingFileCommentsByPath = useMemo(() => {
    const map = new Map<string, ReviewComment[]>();
    for (const comment of missingFileComments) {
      let list = map.get(comment.filePath);
      if (!list) {
        list = [];
        map.set(comment.filePath, list);
      }
      list.push(comment);
    }
    return Array.from(map.entries());
  }, [missingFileComments]);

  const stableCommentsByFileRef = useRef<Map<string, ReviewComment[]>>(new Map());
  const commentsByFile = useMemo(() => {
    const grouped = new Map<string, ReviewComment[]>();
    for (const comment of visibleTopLevelComments) {
      if (!comment.filePath) continue;
      let list = grouped.get(comment.filePath);
      if (!list) {
        list = [];
        grouped.set(comment.filePath, list);
      }
      list.push(comment);
    }

    const prevMap = stableCommentsByFileRef.current;
    const nextMap = new Map<string, ReviewComment[]>();
    for (const [filePath, list] of grouped.entries()) {
      const prev = prevMap.get(filePath);
      if (prev && areCommentArraysShallowEqual(prev, list)) {
        nextMap.set(filePath, prev);
      } else {
        nextMap.set(filePath, list);
      }
    }
    stableCommentsByFileRef.current = nextMap;
    return nextMap;
  }, [visibleTopLevelComments]);

  const stableRepliesByFileRef = useRef<Map<string, ReviewComment[]>>(new Map());
  const repliesByFile = useMemo(() => {
    const grouped = new Map<string, ReviewComment[]>();
    for (const list of repliesByParentId.values()) {
      for (const reply of list) {
        if (!reply.filePath) continue;
        let fileList = grouped.get(reply.filePath);
        if (!fileList) {
          fileList = [];
          grouped.set(reply.filePath, fileList);
        }
        fileList.push(reply);
      }
    }

    const prevMap = stableRepliesByFileRef.current;
    const nextMap = new Map<string, ReviewComment[]>();
    for (const [filePath, list] of grouped.entries()) {
      const prev = prevMap.get(filePath);
      if (prev && areCommentArraysShallowEqual(prev, list)) {
        nextMap.set(filePath, prev);
      } else {
        nextMap.set(filePath, list);
      }
    }
    stableRepliesByFileRef.current = nextMap;
    return nextMap;
  }, [repliesByParentId]);

  const commentFilePathById = useMemo(() => {
    const map = new Map<string, string>();
    for (const comment of visibleTopLevelComments) {
      if (comment.filePath) {
        map.set(comment.id, comment.filePath);
      }
      const replies = repliesByParentId.get(comment.id);
      if (replies) {
        for (const reply of replies) {
          const replyFilePath = reply.filePath || comment.filePath;
          if (replyFilePath) {
            map.set(reply.id, replyFilePath);
          }
        }
      }
    }
    return map;
  }, [repliesByParentId, visibleTopLevelComments]);

  const highlightedCommentFilePath =
    canComment && highlightedCommentId
      ? (commentFilePathById.get(highlightedCommentId) ?? null)
      : null;

  const currentDiffFilePathSet = useMemo(() => new Set(files.map((f) => f.path)), [files]);

  const visibleContextFiles = useMemo(() => {
    if (!showContextFiles || contextFiles.length === 0) return [];
    return contextFiles.filter((cf) => {
      if (!cf.exists || currentDiffFilePathSet.has(cf.path)) return false;
      const list = commentsByFile.get(cf.path);
      return Boolean(list && list.length > 0);
    });
  }, [commentsByFile, contextFiles, currentDiffFilePathSet, showContextFiles]);

  // Expand and scroll when activeFileKey changes (e.g. sidebar click / keyboard nav).
  const lastScrolledKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeFileKey) {
      lastScrolledKeyRef.current = null;
      return;
    }
    if (activeFileKey === lastScrolledKeyRef.current) return;

    const isDiffTarget = files.some((f) => getFileSelectionKey(f) === activeFileKey);
    const isContextTarget = visibleContextFiles.some(
      (cf) => `context:${cf.path}` === activeFileKey,
    );
    if (!isDiffTarget && !isContextTarget) return;

    lastScrolledKeyRef.current = activeFileKey;

    if (isDiffTarget) {
      setExpandedOverrides((prev) =>
        prev[activeFileKey] === true ? prev : { ...prev, [activeFileKey]: true },
      );
    }

    const el = document.getElementById(fileCardDomId(activeFileKey));
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }, [activeFileKey, files, visibleContextFiles]);

  const toggleFileExpanded = useCallback((selectionKey: string, nextExpanded: boolean) => {
    setExpandedOverrides((prev) =>
      prev[selectionKey] === nextExpanded ? prev : { ...prev, [selectionKey]: nextExpanded },
    );
  }, []);

  const hasScopeBanner = Boolean(activeBrief || contributingCommits.length > 0);
  const showGeneralBody = generalExpanded || generalComposerOpen;

  return (
    <div className={styles.workspaceShell}>
      {/* Sticky Comment Navigation & AI Findings Triage Bar */}
      {(canComment && hasTriageableComments) || showStepper ? (
        <div className={styles.stickyUtilityBar}>
          {canComment && hasTriageableComments ? (
            <section className={styles.triageBar} aria-label="AI findings triage">
              <div className={styles.triageBarLeft}>
                <span className={styles.triageTitle}>AI Findings</span>
                <span className={`${commentStyles.badge} ${commentStyles.proposedBadge}`}>
                  {allProposedCount} proposed
                </span>

                {availableSources.length > 0 ? (
                  <select
                    className={styles.triageSelect}
                    aria-label="Filter by source"
                    value={activeSource}
                    onChange={(e) => handleChangeActiveSource(e.target.value)}
                  >
                    <option value="">All sources</option>
                    {availableSources.map((src) => (
                      <option key={src} value={src}>
                        {src}
                      </option>
                    ))}
                  </select>
                ) : null}

                <select
                  className={styles.triageSelect}
                  aria-label="Filter by severity"
                  value={activeSeverity}
                  onChange={(e) =>
                    handleChangeActiveSeverity(e.target.value as CommentSeverity | '')
                  }
                >
                  <option value="">All severities</option>
                  {ALL_SEVERITIES.map((sev) => (
                    <option key={sev} value={sev}>
                      {sev}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  className={`${styles.triageChip} ${
                    agentResolvedOnly ? styles.triageChipAgentActive : ''
                  }`}
                  aria-pressed={agentResolvedOnly}
                  onClick={handleToggleAgentResolvedOnly}
                >
                  Agent resolved only
                </button>

                <button
                  type="button"
                  className={`${styles.triageChip} ${
                    effectiveShowDismissed ? styles.triageChipActive : ''
                  }`}
                  aria-pressed={effectiveShowDismissed}
                  onClick={handleToggleDismissed}
                >
                  Show dismissed{dismissedCount > 0 ? ` (${dismissedCount})` : ''}
                </button>
              </div>

              <div className={styles.triageBarRight}>
                {showStepper ? (
                  <CommentStepper
                    scopedCount={scopedNavItems.length}
                    totalCount={allNavItems.length}
                    attentionCount={attentionCount}
                    currentIndex={currentNavIndex}
                    navScope={navScope}
                    onChangeNavScope={onChangeNavScope ?? NOOP_CHANGE_NAV_SCOPE}
                    onPrev={onPrevComment ?? NOOP_VOID}
                    onNext={onNextComment ?? NOOP_VOID}
                  />
                ) : null}
                <button
                  type="button"
                  className={`${controls.btn} ${controls.btnSm}`}
                  disabled={!onBulkTriageComments || bulkBusy || matchingProposedCount === 0}
                  onClick={() => void handleBulkTriage('dismiss')}
                >
                  Dismiss All{matchingProposedCount > 0 ? ` (${matchingProposedCount})` : ''}
                </button>
                <button
                  type="button"
                  className={`${controls.btn} ${controls.btnSm} ${controls.btnPrimary}`}
                  disabled={!onBulkTriageComments || bulkBusy || matchingProposedCount === 0}
                  onClick={() => void handleBulkTriage('approve')}
                >
                  Approve All{matchingProposedCount > 0 ? ` (${matchingProposedCount})` : ''}
                </button>
              </div>

              {bulkError ? (
                <div className={styles.errorText} role="alert" style={{ width: '100%' }}>
                  {bulkError}
                </div>
              ) : null}
            </section>
          ) : showStepper ? (
            <div className={styles.stepperBar}>
              <CommentStepper
                scopedCount={scopedNavItems.length}
                totalCount={allNavItems.length}
                attentionCount={attentionCount}
                currentIndex={currentNavIndex}
                navScope={navScope}
                onChangeNavScope={onChangeNavScope ?? NOOP_CHANGE_NAV_SCOPE}
                onPrev={onPrevComment ?? NOOP_VOID}
                onNext={onNextComment ?? NOOP_VOID}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <Virtualizer
        className={styles.virtualizerRoot}
        contentClassName={styles.workspace}
        config={VIRTUALIZER_CONFIG}
      >
        <div ref={setScrollAnchor} className={styles.scrollAnchor} aria-hidden="true" />

        <CommentJumpController
          commentJumpRequest={commentJumpRequest}
          allNavItems={allNavItems}
          files={files}
          baseSha={baseSha}
          patchKeyScope={patchKeyScope}
          patchesByKey={patchesByKey}
          loadingKeys={loadingKeys}
          contextFilesByPath={contextFilesByPath}
          onRequestPatch={onRequestPatch}
          onRequestContextFile={onRequestContextFile}
          onExpandGeneral={handleExpandGeneral}
          onExpandMissingOrphans={handleExpandMissingOrphans}
          onExpandFile={handleExpandFile}
          onBumpForceCodeMode={handleBumpForceCodeMode}
          onBumpForceExpandOrphans={handleBumpForceExpandOrphans}
          onBumpForceExpandContext={handleBumpForceExpandContext}
          onBumpForceExpandContextOrphans={handleBumpForceExpandContextOrphans}
        />

        {/* Turn Prompt Header */}
        {activeTurn ? (
          <section className={styles.panel} aria-label="Turn details">
            <div className={`${styles.panelHeader} ${styles.panelHeaderExpanded}`}>
              <div className={styles.turnHeaderMeta}>
                <span className={styles.turnIndex}>#{activeTurn.turn.index}</span>
                {activeTurn.linkedRound ? (
                  <span className={`${styles.pill} ${styles.pillPurple}`}>
                    Review #{activeTurn.linkedRound.index}
                  </span>
                ) : null}
                <span
                  className={styles.turnTimestamp}
                  title={activeTurn.turn.endedAt || activeTurn.turn.startedAt}
                >
                  {formatTurnTimestamp(activeTurn.turn.endedAt || activeTurn.turn.startedAt)}
                </span>
                {typeof activeTurn.fileCount === 'number' ? (
                  <span className={styles.turnTimestamp}>
                    {activeTurn.fileCount} {activeTurn.fileCount === 1 ? 'file' : 'files'}
                  </span>
                ) : null}
                {typeof activeTurn.totalAdditions === 'number' &&
                typeof activeTurn.totalDeletions === 'number' ? (
                  <span className={styles.statCounts}>
                    <span className={styles.addCount}>+{activeTurn.totalAdditions}</span>
                    <span className={styles.delCount}>-{activeTurn.totalDeletions}</span>
                  </span>
                ) : null}
              </div>

              <div className={styles.panelActions}>
                {/* biome-ignore lint/a11y/useSemanticElements: segmented control group styled with flexbox div */}
                <div className={controls.segmented} role="group" aria-label="Turn compare mode">
                  <button
                    type="button"
                    className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${
                      activeTurn.mode === 'turn' ? controls.segmentBtnActive : ''
                    }`}
                    aria-pressed={activeTurn.mode === 'turn'}
                    onClick={() => activeTurn.onChangeMode('turn')}
                  >
                    This turn
                  </button>
                  <button
                    type="button"
                    className={`${controls.segmentBtn} ${controls.segmentBtnSm} ${
                      activeTurn.mode === 'since' ? controls.segmentBtnActive : ''
                    }`}
                    aria-pressed={activeTurn.mode === 'since'}
                    onClick={() => activeTurn.onChangeMode('since')}
                  >
                    Since #{activeTurn.turn.index} &rarr; now
                  </button>
                </div>
              </div>
            </div>

            <div className={styles.panelBody}>
              <pre className={styles.turnPromptPre}>
                {formatTurnPrompt(activeTurn.turn.prompt, { preserveWhitespace: true })}
              </pre>

              {activeTurn.loading ? (
                <div className={styles.composerHint}>Loading turn diff&hellip;</div>
              ) : null}

              {activeTurn.error ? (
                <div className={styles.turnBannerError} role="alert">
                  {activeTurn.error}
                </div>
              ) : null}

              {activeTurn.expiredHead ? (
                <div className={styles.turnBannerWarning} role="status">
                  Base commit for this turn was pruned by git gc; committed diffs may be incomplete.
                </div>
              ) : null}

              {!canComment ? (
                <div className={styles.turnReadOnlyBar}>
                  <span>Historical turn snapshot is read-only.</span>
                  <button
                    type="button"
                    className={`${controls.btn} ${controls.btnSm}`}
                    onClick={activeTurn.onSwitchToAll}
                  >
                    Switch to All to comment
                  </button>
                </div>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* General Review Comments Panel */}
        {canComment ? (
          <section className={styles.panel} aria-label="General review comments">
            <div
              className={`${styles.panelHeader} ${showGeneralBody ? styles.panelHeaderExpanded : ''}`}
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
                  className={`${styles.pill} ${unresolvedGeneralCount > 0 ? styles.pillWarning : ''}`}
                >
                  {generalComments.length}
                  {unresolvedGeneralCount > 0 ? ` (${unresolvedGeneralCount} open)` : ''}
                </span>
              </button>

              <div className={styles.panelActions}>
                <button
                  type="button"
                  className={`${controls.btn} ${controls.btnSm}`}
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
                  <div className={styles.composerHint}>No general review comments yet.</div>
                ) : (
                  <div className={styles.simpleCommentList}>
                    {generalComments.map((comment) => (
                      <CommentItem
                        key={comment.id}
                        comment={comment}
                        variant="card"
                        isHighlighted={highlightedCommentId === comment.id}
                        replies={repliesByParentId.get(comment.id)}
                        onTriage={onTriageComment}
                        meta={renderStandardCommentMeta(comment)}
                        onUpdate={onUpdateComment}
                        onDelete={onDeleteComment}
                      />
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Scope Banner (Wave / Worker / Provenance) */}
        {hasScopeBanner ? (
          <section className={styles.panel} aria-label="Scope details">
            <div
              className={`${styles.panelHeader} ${scopeExpanded ? styles.panelHeaderExpanded : ''}`}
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
                  {activeBrief ? `Worker brief: ${activeBrief.workerName}` : 'Scope commits'}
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
                    className={`${controls.btn} ${controls.btnSm}`}
                    onClick={() => onJumpToPlan(activeBrief.workerName)}
                  >
                    View in Plan
                  </button>
                ) : null}
              </div>
            </div>

            {scopeExpanded ? (
              <div className={styles.panelBody}>
                {activeBrief ? <pre className={styles.briefPre}>{activeBrief.text}</pre> : null}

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
                          <span className={styles.commitSha}>{commit.shortSha}</span>
                          <span className={styles.commitSubject} title={commit.subject}>
                            {commit.subject}
                          </span>
                          <span className={`${styles.pill} ${provClass}`}>
                            {commit.provenance.kind}
                          </span>
                          {commit.provenance.wave ? (
                            <span className={styles.pill}>{commit.provenance.wave}</span>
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

        {/* Reverted / Removed File Orphaned Comments */}
        {missingFileComments.length > 0 ? (
          <section
            className={styles.orphanedSection}
            aria-label="Orphaned Comments (Removed / Reverted Files)"
          >
            <div className={styles.orphanedSectionHeader}>
              <button
                type="button"
                className={styles.orphanedTitleBtn}
                aria-expanded={missingOrphansExpanded}
                onClick={() => setMissingOrphansExpanded((prev) => !prev)}
              >
                <span className={styles.chevron} aria-hidden="true">
                  {missingOrphansExpanded ? '\u25be' : '\u25b8'}
                </span>
                <span>Orphaned Comments (Removed / Reverted Files)</span>
                <span className={`${styles.pill} ${styles.pillWarning}`}>
                  {missingFileComments.length}
                </span>
              </button>
            </div>

            {missingOrphansExpanded ? (
              <div className={styles.panelBody}>
                {missingFileCommentsByPath.map(([filePath, list]) => (
                  <div key={filePath} className={styles.orphanedFileGroup}>
                    <div className={styles.orphanedFilePath}>{filePath}</div>
                    {list.map((comment) => (
                      <CommentItem
                        key={comment.id}
                        comment={comment}
                        variant="orphan"
                        isHighlighted={highlightedCommentId === comment.id}
                        replies={repliesByParentId.get(comment.id)}
                        onTriage={onTriageComment}
                        meta={renderStandardCommentMeta(comment, true)}
                        beforeBody={
                          comment.quote ? (
                            <pre className={styles.quotePre}>{comment.quote}</pre>
                          ) : null
                        }
                        onUpdate={onUpdateComment}
                        onDelete={onDeleteComment}
                      />
                    ))}
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {/* File Diff Cards */}
        {files.length === 0 && visibleContextFiles.length === 0 ? (
          <div className={styles.emptyState}>
            {emptyMessage ?? 'No changed files in the current scope.'}
          </div>
        ) : (
          files.map((file) => {
            const selectionKey = getFileSelectionKey(file);
            const patchKey = getFilePatchKey(baseSha, file, patchKeyScope);
            const collapseInfo = autoCollapseByKey.get(selectionKey);
            const defaultExpanded = !collapseInfo?.collapsed;
            const isExpanded = expandedOverrides[selectionKey] ?? defaultExpanded;
            const isViewed = viewedMap[file.path]?.shaOrHash === file.contentHash;
            const fileComments = canComment
              ? (commentsByFile.get(file.path) ?? EMPTY_COMMENTS)
              : EMPTY_COMMENTS;
            const fileReplies = canComment
              ? (repliesByFile.get(file.path) ?? EMPTY_COMMENTS)
              : EMPTY_COMMENTS;
            const cardHighlightedCommentId =
              highlightedCommentFilePath === file.path && fileComments.length > 0
                ? highlightedCommentId
                : null;

            return (
              <FileDiffCard
                key={selectionKey}
                baseSha={baseSha}
                patchKeyScope={patchKeyScope}
                canComment={canComment}
                canToggleViewed={canToggleViewed}
                file={file}
                collapseReason={collapseInfo?.reason}
                patchResponse={patchesByKey[patchKey]}
                isLoading={loadingKeys.has(patchKey)}
                imageDiff={imagesByKey[patchKey]}
                isImageLoading={imageLoadingKeys.has(patchKey)}
                isExpanded={isExpanded}
                isActive={activeFileKey === selectionKey}
                isViewed={isViewed}
                highlightedCommentId={cardHighlightedCommentId}
                forceCodeModeSeq={forceCodeModeSeqByKey[selectionKey] ?? 0}
                forceExpandOrphansSeq={forceExpandOrphansSeqByKey[selectionKey] ?? 0}
                lazyMode={lazyMode}
                viewStyle={viewStyle}
                theme={theme}
                fileComments={fileComments}
                fileReplies={fileReplies}
                onToggleExpand={toggleFileExpanded}
                onRequestPatch={onRequestPatch}
                onRequestImage={onRequestImage}
                registerObserveNode={registerObserveNode}
                onToggleViewed={onToggleViewed}
                onAddComment={onAddComment}
                onUpdateComment={onUpdateComment}
                onDeleteComment={onDeleteComment}
                onTriageComment={onTriageComment}
              />
            );
          })
        )}

        {/* Outside Diff (Context) File Cards */}
        {canComment && visibleContextFiles.length > 0 ? (
          <section className={styles.contextSection} aria-label="Outside Diff (Context)">
            <div className={styles.contextSectionHeader}>
              <span>Outside Diff (Context)</span>
              <span className={styles.pill}>{visibleContextFiles.length}</span>
            </div>
            {visibleContextFiles.map((cf) => {
              const ctxKey = `context:${cf.path}`;
              const cardHighlightedCommentId =
                highlightedCommentFilePath === cf.path ? highlightedCommentId : null;
              return (
                <ContextFileCard
                  key={ctxKey}
                  domId={fileCardDomId(ctxKey)}
                  summary={cf}
                  loadState={contextFilesByPath[cf.path] ?? IDLE_CONTEXT_LOAD_STATE}
                  onRequestLoad={onRequestContextFile ?? NOOP_REQUEST_CONTEXT_FILE}
                  registerObserveNode={registerObserveNode}
                  theme={theme}
                  comments={commentsByFile.get(cf.path) ?? EMPTY_COMMENTS}
                  fileReplies={repliesByFile.get(cf.path) ?? EMPTY_COMMENTS}
                  canComment={canComment}
                  isActive={activeFileKey === ctxKey}
                  highlightedCommentId={cardHighlightedCommentId}
                  forceExpandSeq={forceExpandContextSeqByKey[ctxKey] ?? 0}
                  forceExpandOrphansSeq={forceExpandContextOrphansSeqByKey[ctxKey] ?? 0}
                  onAddComment={onAddComment}
                  onUpdateComment={onUpdateComment}
                  onDeleteComment={onDeleteComment}
                  onTriageComment={onTriageComment}
                />
              );
            })}
          </section>
        ) : null}
      </Virtualizer>
    </div>
  );
}
