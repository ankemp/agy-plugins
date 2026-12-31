import {
  getFilePatchKey,
  getFileSelectionKey,
  type CommentSeverity,
  type ContextFileLoadState,
  type ContextFileSummary,
  type DiffFileSummary,
  type FileDiffResponse,
  type PatchKeyScope,
  type ReviewComment,
} from '../api/types';
import { reanchorComments, reanchorRawFileComments } from './anchor';
import {
  isActiveUnresolvedComment,
  isDismissedComment,
  isProposedComment,
  isTopLevelComment,
} from './format';
import { isPreviewableRasterFile } from './imageFiles';

export type NavScope = 'attention' | 'all';
export type SidebarCommentSort = 'file' | 'severity';

export interface CommentFilters {
  activeSource: string;
  activeSeverity: CommentSeverity | '';
  agentResolvedOnly: boolean;
  showDismissed: boolean;
}

export interface NavigableComment {
  comment: ReviewComment;
  bucket:
    | 'general'
    | 'missing-orphan'
    | 'file-level'
    | 'file-orphan'
    | 'file-inline'
    | 'context-level'
    | 'context-orphan'
    | 'context-inline';
  fileKey: string | null;
  filePath: string;
  resolvedLine: number | null;
  side: 'additions' | 'deletions';
}

export interface BuildCommentNavListParams {
  canComment: boolean;
  visibleComments: readonly ReviewComment[];
  files: readonly DiffFileSummary[];
  allBranchFilePaths: ReadonlySet<string>;
  contextFiles: readonly ContextFileSummary[];
  showMissingFileOrphans: boolean;
  showContextFiles: boolean;
  patchesByKey: Record<string, FileDiffResponse | undefined>;
  contextFilesByPath: Record<string, ContextFileLoadState | undefined>;
  baseSha: string | null;
  patchKeyScope?: PatchKeyScope;
}

const SEVERITY_RANK: Record<CommentSeverity, number> = {
  critical: 0,
  warning: 1,
  suggestion: 2,
  note: 3,
};

function compareSide(a: 'additions' | 'deletions', b: 'additions' | 'deletions'): number {
  if (a === b) return 0;
  return a === 'deletions' ? -1 : 1;
}

export function hasTriageableComments(topLevelComments: readonly ReviewComment[]): boolean {
  return topLevelComments.some(
    (comment) =>
      isProposedComment(comment) ||
      isDismissedComment(comment) ||
      Boolean(comment.resolved && comment.resolvedBy === 'agent'),
  );
}

export function filterVisibleTopLevelComments(
  topLevelComments: readonly ReviewComment[],
  filters: CommentFilters,
  hasTriageable: boolean,
): ReviewComment[] {
  return topLevelComments.filter((comment) => {
    if (isDismissedComment(comment) && !filters.showDismissed) return false;
    if (!hasTriageable) return true;
    if (filters.agentResolvedOnly && !(comment.resolved && comment.resolvedBy === 'agent')) {
      return false;
    }
    if (filters.activeSource || filters.activeSeverity) {
      const isAiImported = Boolean(
        comment.triageStatus || comment.source || comment.author === 'agent',
      );
      if (isAiImported) {
        if (filters.activeSource && comment.source !== filters.activeSource) return false;
        if (filters.activeSeverity && comment.severity !== filters.activeSeverity) return false;
      }
    }
    return true;
  });
}

export function buildCommentNavList(params: BuildCommentNavListParams): NavigableComment[] {
  if (!params.canComment) return [];

  const {
    visibleComments,
    files,
    allBranchFilePaths,
    contextFiles,
    showMissingFileOrphans,
    showContextFiles,
    patchesByKey,
    contextFilesByPath,
    baseSha,
    patchKeyScope,
  } = params;

  const topLevel = visibleComments.filter(isTopLevelComment);
  const existingContextPaths = new Set<string>();
  for (const cf of contextFiles) {
    if (cf.exists) existingContextPaths.add(cf.path);
  }

  const byId = new Map<string, ReviewComment>();
  const generalComments: ReviewComment[] = [];
  const missingOrphans: ReviewComment[] = [];
  const commentsByPath = new Map<string, ReviewComment[]>();

  for (const comment of topLevel) {
    byId.set(comment.id, comment);
    if (!comment.filePath) {
      generalComments.push(comment);
      continue;
    }
    let list = commentsByPath.get(comment.filePath);
    if (!list) {
      list = [];
      commentsByPath.set(comment.filePath, list);
    }
    list.push(comment);

    if (!allBranchFilePaths.has(comment.filePath) && !existingContextPaths.has(comment.filePath)) {
      missingOrphans.push(comment);
    }
  }

  const result: NavigableComment[] = [];
  const emittedCommentIds = new Set<string>();
  const pushNavItem = (item: NavigableComment) => {
    if (emittedCommentIds.has(item.comment.id)) return;
    emittedCommentIds.add(item.comment.id);
    result.push(item);
  };

  for (const comment of generalComments) {
    pushNavItem({
      comment,
      bucket: 'general',
      fileKey: null,
      filePath: '',
      resolvedLine: null,
      side: comment.side,
    });
  }

  if (showMissingFileOrphans) {
    for (const comment of missingOrphans) {
      pushNavItem({
        comment,
        bucket: 'missing-orphan',
        fileKey: null,
        filePath: comment.filePath,
        resolvedLine: comment.lineNumber > 0 ? comment.lineNumber : null,
        side: comment.side,
      });
    }
  }

  const diffFilePaths = new Set<string>();
  for (const file of files) {
    if (diffFilePaths.has(file.path)) continue;
    diffFilePaths.add(file.path);
    const fileComments = commentsByPath.get(file.path);
    if (!fileComments || fileComments.length === 0) continue;

    const fileKey = getFileSelectionKey(file);
    const patchKey = getFilePatchKey(baseSha, file, patchKeyScope);
    const patchResponse = patchesByKey[patchKey];

    if (patchResponse === undefined && !file.isBinary && !isPreviewableRasterFile(file)) {
      const fileLevel: ReviewComment[] = [];
      const inline: ReviewComment[] = [];
      for (const comment of fileComments) {
        if (comment.lineNumber <= 0) {
          fileLevel.push(comment);
        } else {
          inline.push(comment);
        }
      }
      inline.sort((a, b) => a.lineNumber - b.lineNumber || compareSide(a.side, b.side));

      for (const comment of fileLevel) {
        pushNavItem({
          comment,
          bucket: 'file-level',
          fileKey,
          filePath: file.path,
          resolvedLine: null,
          side: comment.side,
        });
      }
      for (const comment of inline) {
        pushNavItem({
          comment,
          bucket: 'file-inline',
          fileKey,
          filePath: file.path,
          resolvedLine: comment.lineNumber,
          side: comment.side,
        });
      }
      continue;
    }

    const reanchored = reanchorComments(fileComments, patchResponse?.patch || null);
    for (const comment of reanchored.fileLevel) {
      pushNavItem({
        comment,
        bucket: 'file-level',
        fileKey,
        filePath: file.path,
        resolvedLine: null,
        side: comment.side,
      });
    }
    for (const comment of reanchored.orphaned) {
      pushNavItem({
        comment,
        bucket: 'file-orphan',
        fileKey,
        filePath: file.path,
        resolvedLine: comment.lineNumber > 0 ? comment.lineNumber : null,
        side: comment.side,
      });
    }
    const sortedAnchored = [...reanchored.anchored].sort(
      (a, b) => a.resolvedEndLineNumber - b.resolvedEndLineNumber || compareSide(a.side, b.side),
    );
    for (const item of sortedAnchored) {
      pushNavItem({
        comment: byId.get(item.id) ?? item,
        bucket: 'file-inline',
        fileKey,
        filePath: file.path,
        resolvedLine: item.resolvedEndLineNumber,
        side: item.side,
      });
    }
  }

  if (showContextFiles) {
    for (const cf of contextFiles) {
      if (!cf.exists || diffFilePaths.has(cf.path)) continue;
      const fileComments = commentsByPath.get(cf.path);
      if (!fileComments || fileComments.length === 0) continue;

      const fileKey = `context:${cf.path}`;
      const loadState = contextFilesByPath[cf.path];

      if (loadState?.status !== 'loaded') {
        const fileLevel: ReviewComment[] = [];
        const inline: ReviewComment[] = [];
        for (const comment of fileComments) {
          if (comment.lineNumber <= 0) {
            fileLevel.push(comment);
          } else {
            inline.push(comment);
          }
        }
        inline.sort((a, b) => a.lineNumber - b.lineNumber);

        for (const comment of fileLevel) {
          pushNavItem({
            comment,
            bucket: 'context-level',
            fileKey,
            filePath: cf.path,
            resolvedLine: null,
            side: comment.side,
          });
        }
        for (const comment of inline) {
          pushNavItem({
            comment,
            bucket: 'context-inline',
            fileKey,
            filePath: cf.path,
            resolvedLine: comment.lineNumber,
            side: comment.side,
          });
        }
        continue;
      }

      const data = loadState.data;
      const contents =
        data && !data.isBinary && !data.truncated && !data.missing ? data.contents : null;
      const reanchored = reanchorRawFileComments(fileComments, contents);
      for (const comment of reanchored.fileLevel) {
        pushNavItem({
          comment,
          bucket: 'context-level',
          fileKey,
          filePath: cf.path,
          resolvedLine: null,
          side: comment.side,
        });
      }
      for (const comment of reanchored.orphaned) {
        pushNavItem({
          comment,
          bucket: 'context-orphan',
          fileKey,
          filePath: cf.path,
          resolvedLine: comment.lineNumber > 0 ? comment.lineNumber : null,
          side: comment.side,
        });
      }
      const sortedAnchored = [...reanchored.anchored].sort(
        (a, b) => a.resolvedEndLineNumber - b.resolvedEndLineNumber,
      );
      for (const item of sortedAnchored) {
        pushNavItem({
          comment: byId.get(item.id) ?? item,
          bucket: 'context-inline',
          fileKey,
          filePath: cf.path,
          resolvedLine: item.resolvedEndLineNumber,
          side: item.side,
        });
      }
    }
  }

  return result;
}

export function filterNavListByScope(
  items: readonly NavigableComment[],
  scope: NavScope,
): NavigableComment[] {
  if (scope === 'all') return [...items];
  return items.filter(
    (item) => isProposedComment(item.comment) || isActiveUnresolvedComment(item.comment),
  );
}

function getSeverityRank(severity: CommentSeverity | undefined): number {
  if (severity && severity in SEVERITY_RANK) {
    return SEVERITY_RANK[severity];
  }
  return 4;
}

export function sortCommentsForSidebar(
  items: readonly NavigableComment[],
  sort: SidebarCommentSort,
): NavigableComment[] {
  if (sort === 'file') return [...items];
  return [...items].sort(
    (a, b) => getSeverityRank(a.comment.severity) - getSeverityRank(b.comment.severity),
  );
}

export function resolveNextNavComment(
  items: readonly NavigableComment[],
  currentId: string | null,
  direction: 'next' | 'prev',
): NavigableComment | null {
  if (items.length === 0) return null;
  const idx = currentId ? items.findIndex((item) => item.comment.id === currentId) : -1;
  if (idx === -1) {
    return direction === 'next' ? items[0] : items[items.length - 1];
  }
  const offset = direction === 'next' ? 1 : -1;
  return items[(idx + offset + items.length) % items.length];
}

export function resolveAutoAdvanceTarget(
  itemsBeforeTriage: readonly NavigableComment[],
  triagedCommentId: string,
): NavigableComment | null {
  const len = itemsBeforeTriage.length;
  if (len === 0) return null;
  const startIdx = itemsBeforeTriage.findIndex((item) => item.comment.id === triagedCommentId);
  const base = startIdx >= 0 ? startIdx + 1 : 0;
  for (let offset = 0; offset < len; offset += 1) {
    const candidate = itemsBeforeTriage[(base + offset) % len];
    if (candidate.comment.id === triagedCommentId) continue;
    if (isProposedComment(candidate.comment)) return candidate;
  }
  return null;
}
