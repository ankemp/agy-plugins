import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  getFileSelectionKey,
  type CommentSeverity,
  type ContextFileSummary,
  type DiffFileSummary,
  type PivotMode,
  type ReviewSnapshotDataResponse,
  type ScopeSelection,
} from '../api/types';
import { formatAutoCollapseLabel, shouldAutoCollapse } from '../lib/autoCollapse';
import {
  filterVisibleTopLevelComments,
  hasTriageableComments,
  sortCommentsForSidebar,
  type NavigableComment,
  type SidebarCommentSort,
} from '../lib/commentNav';
import {
  formatTurnPrompt,
  isActiveUnresolvedComment,
  isDismissedComment,
  isProposedComment,
  isTopLevelComment,
  statusBadgeKey,
} from '../lib/format';
import { isPreviewableRasterFile } from '../lib/imageFiles';
import {
  buildWaveGroups,
  buildWorkerGroups,
  filterTurnsForScope,
  isSameScope,
  type ScopedViewResult,
} from '../lib/scope';
import { useRovingTablist } from '../lib/useRovingTablist';
import commentStyles from './commentPrimitives.module.css';
import styles from './ScopeSidebar.module.css';
import statusBadges from './statusBadge.module.css';

export interface TurnsFilterProps {
  activeConversationId: string | null;
  scopeAllChats: boolean;
  onToggleScopeAllChats: () => void;
  showNoEditTurns: boolean;
  onToggleShowNoEditTurns: () => void;
}

export interface TurnCachedStats {
  fileCount: number;
  totalAdditions: number;
  totalDeletions: number;
}

export interface ScopeSidebarProps {
  pivot: PivotMode;
  snapshot: ReviewSnapshotDataResponse;
  scopedView: ScopedViewResult;
  selectedScope: ScopeSelection;
  onSelectScope: (scope: ScopeSelection) => void;
  selectedFileKey: string | null;
  onSelectFile: (fileKey: string) => void;
  onToggleViewed: (file: DiffFileSummary, viewed: boolean) => void;
  onJumpToPlanSection: (rosterName: string) => void;
  turnsFilter?: TurnsFilterProps;
  canToggleViewed?: boolean;
  turnStatsById?: Record<string, TurnCachedStats>;
  contextFiles?: ContextFileSummary[];
  showDismissed?: boolean;
  activeSource?: string;
  activeSeverity?: CommentSeverity | '';
  agentResolvedOnly?: boolean;
  navComments?: NavigableComment[];
  canComment?: boolean;
  activeCommentId?: string | null;
  onSelectComment?: (commentId: string) => void;
}

type SidebarTab = 'files' | 'comments';

const SIDEBAR_TAB_IDS: readonly SidebarTab[] = ['files', 'comments'];

function formatCommentLocation(item: NavigableComment): string {
  if (item.bucket === 'general' || !item.filePath) {
    return 'General';
  }
  const normalized = item.filePath.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  const baseName = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  if (item.resolvedLine !== null && item.resolvedLine > 0) {
    const sidePrefix = item.bucket === 'file-inline' && item.side === 'deletions' ? '\u2212' : '';
    return `${baseName}:${sidePrefix}L${item.resolvedLine}`;
  }
  return baseName;
}

function commentSeverityClass(severity: string): string {
  switch (severity) {
    case 'critical':
      return commentStyles.severityCritical;
    case 'warning':
      return commentStyles.severityWarning;
    case 'suggestion':
      return commentStyles.severitySuggestion;
    default:
      return commentStyles.severityNote;
  }
}

interface TreeFolderNode {
  kind: 'folder';
  key: string;
  name: string;
  children: TreeNode[];
}

interface TreeFileNode {
  kind: 'file';
  key: string;
  name: string;
  file: DiffFileSummary;
}

type TreeNode = TreeFolderNode | TreeFileNode;

function buildDirectoryTree(files: DiffFileSummary[]): TreeNode[] {
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: DiffFileSummary[];
  }

  const root: MutableDir = {
    name: '',
    path: '',
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const normalized = file.path.replaceAll('\\', '/');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length <= 1) {
      root.files.push(file);
      continue;
    }

    let cursor = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      const nextPath = cursor.path ? `${cursor.path}/${seg}` : seg;
      let child = cursor.dirs.get(seg);
      if (!child) {
        child = { name: seg, path: nextPath, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, child);
      }
      cursor = child;
    }
    cursor.files.push(file);
  }

  function compactDir(dir: MutableDir): TreeFolderNode {
    let cur = dir;
    let label = dir.name;
    // Compact single-child directory chains with no direct files (GitHub-style).
    while (cur.files.length === 0 && cur.dirs.size === 1) {
      const onlyChild = cur.dirs.values().next().value;
      if (!onlyChild) break;
      label = `${label}/${onlyChild.name}`;
      cur = onlyChild;
    }

    const folderChildren = Array.from(cur.dirs.values())
      .map(compactDir)
      .sort((a, b) => a.name.localeCompare(b.name));

    const fileChildren: TreeFileNode[] = cur.files
      .map((file) => {
        const normalized = file.path.replaceAll('\\', '/');
        const slash = normalized.lastIndexOf('/');
        return {
          kind: 'file' as const,
          key: getFileSelectionKey(file),
          name: slash >= 0 ? normalized.slice(slash + 1) : normalized,
          file,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      kind: 'folder',
      key: cur.path,
      name: label,
      children: [...folderChildren, ...fileChildren],
    };
  }

  const rootFolders = Array.from(root.dirs.values())
    .map(compactDir)
    .sort((a, b) => a.name.localeCompare(b.name));
  const rootFiles: TreeFileNode[] = root.files
    .map((file) => ({
      kind: 'file' as const,
      key: getFileSelectionKey(file),
      name: file.path,
      file,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return [...rootFolders, ...rootFiles];
}

function collectFolderKeys(nodes: TreeNode[]): string[] {
  const keys: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'folder') {
      keys.push(node.key);
      keys.push(...collectFolderKeys(node.children));
    }
  }
  return keys;
}

function collectVisibleFileKeys(nodes: TreeNode[], collapsedFolders: Set<string>): string[] {
  const keys: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'folder') {
      if (!collapsedFolders.has(node.key)) {
        keys.push(...collectVisibleFileKeys(node.children, collapsedFolders));
      }
    } else {
      keys.push(node.key);
    }
  }
  return keys;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

interface ScopeCardProps {
  active: boolean;
  onToggle: () => void;
  titleRow: ReactNode;
  subtitle?: ReactNode;
  meta: ReactNode;
  children?: ReactNode;
}

function ScopeCard({ active, onToggle, titleRow, subtitle, meta, children }: ScopeCardProps) {
  return (
    <div className={`${styles.scopeCard} ${active ? styles.scopeCardActive : ''}`}>
      <button type="button" className={styles.scopeBtn} aria-pressed={active} onClick={onToggle}>
        <div style={{ minWidth: 0 }}>
          <div className={styles.scopeTitleRow}>{titleRow}</div>
          {subtitle ? <div className={styles.scopeSub}>{subtitle}</div> : null}
        </div>
        <span className={styles.scopeMeta}>{meta}</span>
      </button>
      {children}
    </div>
  );
}

export const ScopeSidebar = memo(function ScopeSidebar({
  pivot,
  snapshot,
  scopedView,
  selectedScope,
  onSelectScope,
  selectedFileKey,
  onSelectFile,
  onToggleViewed,
  onJumpToPlanSection,
  turnsFilter,
  canToggleViewed = true,
  turnStatsById,
  contextFiles,
  showDismissed = false,
  activeSource = '',
  activeSeverity = '',
  agentResolvedOnly = false,
  navComments,
  canComment = true,
  activeCommentId = null,
  onSelectComment,
}: ScopeSidebarProps) {
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('files');
  const [commentSort, setCommentSort] = useState<SidebarCommentSort>('file');
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const [expandedBriefs, setExpandedBriefs] = useState<Set<string>>(() => new Set());
  const fileBtnRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const { getTabProps } = useRovingTablist<SidebarTab>({
    ids: SIDEBAR_TAB_IDS,
    activeId: sidebarTab,
    onSelect: setSidebarTab,
  });

  const sortedNavComments = useMemo(
    () => sortCommentsForSidebar(navComments ?? [], commentSort),
    [commentSort, navComments],
  );
  const navCommentsCount = canComment ? (navComments?.length ?? 0) : 0;

  const commentStatsByFile = useMemo(() => {
    const topLevelComments = snapshot.comments.filter(isTopLevelComment);
    const hasTriageable = hasTriageableComments(topLevelComments);
    const visibleComments = filterVisibleTopLevelComments(
      topLevelComments,
      { showDismissed, activeSource, activeSeverity, agentResolvedOnly },
      hasTriageable,
    );
    const map = new Map<string, { total: number; unresolved: number; proposed: number }>();
    for (const comment of visibleComments) {
      if (!comment.filePath) continue;
      const prev = map.get(comment.filePath) ?? { total: 0, unresolved: 0, proposed: 0 };
      prev.total += 1;
      if (isActiveUnresolvedComment(comment)) prev.unresolved += 1;
      if (isProposedComment(comment)) prev.proposed += 1;
      map.set(comment.filePath, prev);
    }
    return map;
  }, [activeSeverity, activeSource, agentResolvedOnly, showDismissed, snapshot.comments]);

  const effectiveContextFiles = contextFiles ?? snapshot.contextFiles ?? [];
  const visibleContextFiles = useMemo(() => {
    if (pivot !== 'all' || effectiveContextFiles.length === 0) return [];
    const diffPathSet = new Set(snapshot.files.map((f) => f.path));
    return effectiveContextFiles.filter((cf) => {
      if (!cf.exists || diffPathSet.has(cf.path)) return false;
      const stats = commentStatsByFile.get(cf.path);
      return Boolean(stats && stats.total > 0);
    });
  }, [commentStatsByFile, effectiveContextFiles, pivot, snapshot.files]);

  const roundIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of snapshot.rounds) {
      map.set(r.roundId, r.index);
    }
    return map;
  }, [snapshot.rounds]);

  const waveGroups = useMemo(
    () => (pivot === 'wave' ? buildWaveGroups(snapshot) : []),
    [pivot, snapshot],
  );
  const workerGroups = useMemo(
    () => (pivot === 'worker' ? buildWorkerGroups(snapshot) : []),
    [pivot, snapshot],
  );
  const turnFilterResult = useMemo(
    () =>
      pivot === 'turns'
        ? filterTurnsForScope(snapshot.turns, {
            activeConversationId: turnsFilter?.activeConversationId ?? snapshot.conversationId,
            scopeAllChats: turnsFilter?.scopeAllChats ?? false,
            showNoEditTurns: turnsFilter?.showNoEditTurns ?? false,
          })
        : null,
    [
      pivot,
      snapshot.conversationId,
      snapshot.turns,
      turnsFilter?.activeConversationId,
      turnsFilter?.scopeAllChats,
      turnsFilter?.showNoEditTurns,
    ],
  );

  const visibleFiles = useMemo(
    (): DiffFileSummary[] => (scopedView.isValid ? scopedView.files : snapshot.files),
    [scopedView.files, scopedView.isValid, snapshot.files],
  );

  const tree = useMemo(() => buildDirectoryTree(visibleFiles), [visibleFiles]);
  const allFolderKeys = useMemo(() => collectFolderKeys(tree), [tree]);
  const visibleFileKeys = useMemo(
    () => collectVisibleFileKeys(tree, collapsedFolders),
    [collapsedFolders, tree],
  );
  const allVisibleNavKeys = useMemo(
    () => [...visibleFileKeys, ...visibleContextFiles.map((cf) => `context:${cf.path}`)],
    [visibleContextFiles, visibleFileKeys],
  );

  const handleFileRowKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, fileKey: string) => {
      if (allVisibleNavKeys.length === 0) return;
      const idx = allVisibleNavKeys.indexOf(fileKey);
      if (idx === -1) return;

      let nextIdx = -1;
      if (e.key === 'ArrowDown') {
        nextIdx = Math.min(idx + 1, allVisibleNavKeys.length - 1);
      } else if (e.key === 'ArrowUp') {
        nextIdx = Math.max(idx - 1, 0);
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = allVisibleNavKeys.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      const nextKey = allVisibleNavKeys[nextIdx];
      fileBtnRefs.current.get(nextKey)?.focus();
    },
    [allVisibleNavKeys],
  );

  const viewedCount = useMemo(
    () =>
      visibleFiles.filter((file) => snapshot.viewed[file.path]?.shaOrHash === file.contentHash)
        .length,
    [snapshot.viewed, visibleFiles],
  );

  const visibleLineTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of visibleFiles) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  }, [visibleFiles]);

  const toggleFolder = (key: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleBrief = (rosterName: string) => {
    setExpandedBriefs((prev) => {
      const next = new Set(prev);
      if (next.has(rosterName)) next.delete(rosterName);
      else next.add(rosterName);
      return next;
    });
  };

  const renderResetScopeButton = (label: string) =>
    selectedScope.kind !== 'all' ? (
      <button
        type="button"
        className={styles.linkBtn}
        onClick={() => onSelectScope({ kind: 'all' })}
      >
        {label}
      </button>
    ) : null;

  function renderTreeNodes(nodes: TreeNode[], depth: number) {
    return nodes.map((node) => {
      const paddingLeft = 8 + depth * 12;
      if (node.kind === 'folder') {
        const isCollapsed = collapsedFolders.has(node.key);
        return (
          <div key={`dir:${node.key}`}>
            <button
              type="button"
              className={styles.folderRow}
              style={{ paddingLeft }}
              aria-expanded={!isCollapsed}
              onClick={() => toggleFolder(node.key)}
            >
              <span className={styles.chevron} aria-hidden="true">
                {isCollapsed ? '▸' : '▾'}
              </span>
              <span className={styles.folderName} title={node.key}>
                {node.name}
              </span>
            </button>
            {!isCollapsed ? renderTreeNodes(node.children, depth + 1) : null}
          </div>
        );
      }

      const file = node.file;
      const isSelected = selectedFileKey === node.key;
      const isViewed = snapshot.viewed[file.path]?.shaOrHash === file.contentHash;
      const commentStats = commentStatsByFile.get(file.path);
      const collapseInfo = shouldAutoCollapse(file);
      const titleParts = [file.oldPath ? `${file.oldPath} → ${file.path}` : file.path];
      if (collapseInfo.reason) titleParts.push(`(${formatAutoCollapseLabel(collapseInfo.reason)})`);
      if (file.workerName) titleParts.push(`worktree: ${file.workerName}`);

      return (
        <div
          key={`file:${node.key}`}
          className={`${styles.fileRow} ${isSelected ? styles.fileRowSelected : ''} ${
            canToggleViewed && isViewed ? styles.fileRowViewed : ''
          }`}
          style={{ paddingLeft }}
        >
          {canToggleViewed ? (
            <input
              type="checkbox"
              className={styles.viewedCheckbox}
              checked={isViewed}
              aria-label={`Mark ${file.path} as viewed`}
              onChange={(e) => onToggleViewed(file, e.target.checked)}
            />
          ) : null}
          <button
            type="button"
            ref={(el) => {
              if (el) {
                fileBtnRefs.current.set(node.key, el);
              } else {
                fileBtnRefs.current.delete(node.key);
              }
            }}
            className={styles.fileSelectBtn}
            title={titleParts.join(' ')}
            aria-current={isSelected ? 'true' : undefined}
            onClick={() => onSelectFile(node.key)}
            onKeyDown={(e) => handleFileRowKeyDown(e, node.key)}
          >
            <span
              className={`${statusBadges.statusBadge} ${statusBadges.statusBadgeSm} ${
                statusBadges[statusBadgeKey(file.status)]
              }`}
            >
              {file.status}
            </span>
            <span className={styles.fileName}>{node.name}</span>
            <span className={styles.fileIndicators}>
              {file.worktreePath ? (
                <span className={styles.worktreeTag} title="Live share worktree file">
                  wt
                </span>
              ) : null}
              {commentStats && commentStats.proposed > 0 ? (
                <span
                  className={styles.proposedBadge}
                  title={`${commentStats.proposed} proposed ${commentStats.proposed === 1 ? 'finding' : 'findings'}`}
                >
                  {commentStats.proposed} proposed
                </span>
              ) : null}
              {commentStats &&
              (commentStats.unresolved > 0 ||
                (commentStats.total > 0 && commentStats.proposed === 0)) ? (
                <span
                  className={`${styles.commentBadge} ${
                    commentStats.unresolved === 0 ? styles.commentBadgeResolved : ''
                  }`}
                  title={`${commentStats.unresolved} unresolved / ${commentStats.total} total comments`}
                >
                  {commentStats.unresolved > 0 ? commentStats.unresolved : commentStats.total}
                </span>
              ) : null}
              {isPreviewableRasterFile(file) ? (
                <span>img</span>
              ) : file.isBinary ? (
                <span>bin</span>
              ) : (
                <>
                  {file.additions > 0 ? (
                    <span className={styles.addCount}>+{file.additions}</span>
                  ) : null}
                  {file.deletions > 0 ? (
                    <span className={styles.delCount}>-{file.deletions}</span>
                  ) : null}
                </>
              )}
            </span>
          </button>
        </div>
      );
    });
  }

  return (
    <aside className={styles.sidebar} aria-label="Review scope and file tree">
      <div className={styles.summary}>
        <span>
          {canToggleViewed
            ? `${viewedCount} / ${visibleFiles.length} viewed`
            : `${visibleFiles.length} ${visibleFiles.length === 1 ? 'file' : 'files'}`}
        </span>
        <span className={styles.statTotals}>
          <span className={styles.addCount}>+{visibleLineTotals.additions}</span>
          <span className={styles.delCount}>-{visibleLineTotals.deletions}</span>
        </span>
      </div>

      <div className={styles.sidebarTabs} role="tablist" aria-label="Sidebar view">
        <button
          type="button"
          role="tab"
          aria-selected={sidebarTab === 'files'}
          className={`${styles.sidebarTab} ${sidebarTab === 'files' ? styles.sidebarTabActive : ''}`}
          onClick={() => setSidebarTab('files')}
          {...getTabProps('files')}
        >
          Files
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sidebarTab === 'comments'}
          className={`${styles.sidebarTab} ${
            sidebarTab === 'comments' ? styles.sidebarTabActive : ''
          }`}
          onClick={() => setSidebarTab('comments')}
          {...getTabProps('comments')}
        >
          {canComment ? `Comments (${navCommentsCount})` : 'Comments'}
        </button>
      </div>

      <div
        className={styles.scrollArea}
        role="tabpanel"
        aria-label={sidebarTab === 'files' ? 'Files' : 'Comments'}
      >
        {sidebarTab === 'comments' ? (
          <div className={styles.commentsTabPanel}>
            {!canComment ? (
              <div className={styles.emptyState}>
                Comments are only available in the active branch view.
              </div>
            ) : (
              <>
                <div className={styles.commentSortBar}>
                  <span>Sort</span>
                  <div className={styles.commentSortGroup}>
                    <button
                      type="button"
                      className={`${styles.miniBtn} ${
                        commentSort === 'file' ? styles.miniBtnActive : ''
                      }`}
                      aria-pressed={commentSort === 'file'}
                      onClick={() => setCommentSort('file')}
                    >
                      File
                    </button>
                    <button
                      type="button"
                      className={`${styles.miniBtn} ${
                        commentSort === 'severity' ? styles.miniBtnActive : ''
                      }`}
                      aria-pressed={commentSort === 'severity'}
                      onClick={() => setCommentSort('severity')}
                    >
                      Severity
                    </button>
                  </div>
                </div>
                {sortedNavComments.length === 0 ? (
                  <div className={styles.emptyState}>No comments in the current scope.</div>
                ) : (
                  <div className={styles.commentNavList}>
                    {sortedNavComments.map((item) => {
                      const c = item.comment;
                      const isActive = activeCommentId === c.id;
                      const isProposed = isProposedComment(c);
                      const isDismissed = isDismissedComment(c);
                      const isAgentResolved = Boolean(c.resolved && c.resolvedBy === 'agent');
                      const location = formatCommentLocation(item);
                      const snippet = c.body.replace(/\s+/g, ' ').trim();
                      return (
                        <button
                          key={c.id}
                          type="button"
                          data-sidebar-comment-id={c.id}
                          aria-current={isActive ? 'true' : undefined}
                          className={`${styles.commentNavRow} ${
                            isActive ? styles.commentNavRowActive : ''
                          }`}
                          onClick={() => onSelectComment?.(c.id)}
                        >
                          <div className={styles.commentNavMeta}>
                            <span
                              className={styles.commentNavLocation}
                              title={item.filePath || 'General'}
                            >
                              {location}
                            </span>
                            <span className={styles.commentNavBadges}>
                              {isProposed ? (
                                <span
                                  className={`${commentStyles.badge} ${commentStyles.proposedBadge}`}
                                >
                                  Proposed
                                </span>
                              ) : isDismissed ? (
                                <span
                                  className={`${commentStyles.badge} ${commentStyles.dismissedBadge}`}
                                >
                                  Dismissed
                                </span>
                              ) : isAgentResolved ? (
                                <span
                                  className={`${commentStyles.badge} ${commentStyles.agentResolvedBadge}`}
                                >
                                  Agent resolved
                                </span>
                              ) : c.resolved ? (
                                <span className={`${styles.pill}`}>Resolved</span>
                              ) : null}
                              {c.severity ? (
                                <span
                                  className={`${commentStyles.badge} ${commentSeverityClass(c.severity)}`}
                                >
                                  {c.severity}
                                </span>
                              ) : null}
                            </span>
                          </div>
                          <span className={styles.commentNavSnippet}>{snippet}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          <>
            {pivot === 'turns' && turnFilterResult ? (
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span>Turns</span>
                  {turnFilterResult.canToggleChatScope && turnsFilter ? (
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={turnsFilter.onToggleScopeAllChats}
                    >
                      {turnFilterResult.effectiveAllChats ? 'Show this chat' : 'Show all chats'}
                    </button>
                  ) : null}
                </div>

                {snapshot.turns.length === 0 ? (
                  <div className={styles.emptyState}>
                    No turns recorded yet. Turns appear automatically after your next prompt
                    modifies files.
                  </div>
                ) : turnFilterResult.visibleTurns.length === 0 ? (
                  <div className={styles.emptyState}>Only no-edit turns recorded so far.</div>
                ) : (
                  <div className={styles.scopeList}>
                    {turnFilterResult.visibleTurns.map((turn) => {
                      const active =
                        selectedScope.kind === 'turn' && selectedScope.turnId === turn.turnId;
                      const roundIndex = turn.roundId
                        ? roundIndexById.get(turn.roundId)
                        : undefined;
                      const relTime = formatRelativeTime(turn.endedAt || turn.startedAt);
                      const mode =
                        active && selectedScope.kind === 'turn' ? selectedScope.mode : 'turn';
                      const cachedStats = turnStatsById?.[turn.turnId];
                      return (
                        <ScopeCard
                          key={turn.turnId}
                          active={active}
                          onToggle={() =>
                            onSelectScope({
                              kind: 'turn',
                              turnId: turn.turnId,
                              mode,
                            })
                          }
                          titleRow={
                            <>
                              <span className={styles.turnNum}>#{turn.index}</span>
                              {turn.roundId ? (
                                <span className={`${styles.pill} ${styles.pillPurple}`}>
                                  Review #{roundIndex ?? turn.roundId}
                                </span>
                              ) : null}
                              {relTime ? <span className={styles.turnTime}>{relTime}</span> : null}
                            </>
                          }
                          subtitle={
                            <span className={styles.turnPrompt}>
                              {formatTurnPrompt(turn.prompt)}
                            </span>
                          }
                          meta={
                            <>
                              <span>
                                {turn.changedFileCount}{' '}
                                {turn.changedFileCount === 1 ? 'file' : 'files'}
                              </span>
                              {cachedStats ? (
                                <span className={styles.statTotals}>
                                  <span className={styles.addCount}>
                                    +{cachedStats.totalAdditions}
                                  </span>
                                  <span className={styles.delCount}>
                                    -{cachedStats.totalDeletions}
                                  </span>
                                </span>
                              ) : null}
                              {turn.hasImages ? (
                                <span className={styles.imgBadge} title="Includes image changes">
                                  img
                                </span>
                              ) : null}
                            </>
                          }
                        />
                      );
                    })}
                  </div>
                )}

                {turnsFilter &&
                (turnFilterResult.hiddenNoEditCount > 0 ||
                  (turnsFilter.showNoEditTurns &&
                    turnFilterResult.visibleTurns.some((t) => t.changedFileCount === 0))) ? (
                  <div className={styles.turnsFooter}>
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={turnsFilter.onToggleShowNoEditTurns}
                    >
                      {turnsFilter.showNoEditTurns
                        ? 'Hide no-edit turns'
                        : `Show ${turnFilterResult.hiddenNoEditCount} no-edit ${turnFilterResult.hiddenNoEditCount === 1 ? 'turn' : 'turns'}`}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {pivot === 'wave' ? (
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span>Waves</span>
                  {renderResetScopeButton('Show all')}
                </div>
                {waveGroups.length === 0 ? (
                  <div className={styles.emptyState}>No waves recorded yet.</div>
                ) : (
                  <div className={styles.scopeList}>
                    {waveGroups.map((group) => {
                      const waveScope: ScopeSelection = { kind: 'wave', waveId: group.id };
                      const active = isSameScope(selectedScope, waveScope);
                      return (
                        <ScopeCard
                          key={group.id}
                          active={active}
                          onToggle={() => onSelectScope(active ? { kind: 'all' } : waveScope)}
                          titleRow={<span className={styles.scopeTitle}>{group.title}</span>}
                          subtitle={
                            <>
                              <span className={styles.mono}>{group.id}</span>
                              <span>{group.commits.length} commits</span>
                            </>
                          }
                          meta={`${group.files.length} files`}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {pivot === 'worker' ? (
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span>Workers</span>
                  {renderResetScopeButton('Show all')}
                </div>
                {workerGroups.length === 0 ? (
                  <div className={styles.emptyState}>No workers or live worktrees found.</div>
                ) : (
                  <div className={styles.scopeList}>
                    {workerGroups.map((worker) => {
                      const workerScope: ScopeSelection = {
                        kind: 'worker',
                        workerName: worker.rosterName,
                      };
                      const active = isSameScope(selectedScope, workerScope);
                      const brief = snapshot.swarm?.briefs?.[worker.rosterName];
                      const briefExpanded = expandedBriefs.has(worker.rosterName);
                      const fileCount = worker.files.length;

                      return (
                        <ScopeCard
                          key={worker.rosterName}
                          active={active}
                          onToggle={() => onSelectScope(active ? { kind: 'all' } : workerScope)}
                          titleRow={
                            <>
                              <span className={`${styles.scopeTitle} ${styles.mono}`}>
                                {worker.rosterName}
                              </span>
                              {worker.isLive ? (
                                <span className={`${styles.pill} ${styles.pillLive}`}>live</span>
                              ) : null}
                            </>
                          }
                          subtitle={
                            <>
                              {worker.wave ? <span>{worker.wave}</span> : null}
                              <span>{worker.commits.length} commits</span>
                            </>
                          }
                          meta={`${fileCount} files`}
                        >
                          <div className={styles.workerActions}>
                            {brief ? (
                              <button
                                type="button"
                                className={styles.linkBtn}
                                aria-expanded={briefExpanded}
                                onClick={() => toggleBrief(worker.rosterName)}
                              >
                                {briefExpanded ? 'Hide brief' : 'Show brief'}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className={styles.linkBtn}
                              onClick={() => onJumpToPlanSection(worker.rosterName)}
                            >
                              Jump to Plan
                            </button>
                          </div>

                          {brief && briefExpanded ? (
                            <pre className={styles.briefBox}>{brief.text}</pre>
                          ) : null}
                        </ScopeCard>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            <div className={styles.treeHeader}>
              <span>Files ({visibleFiles.length})</span>
              {allFolderKeys.length > 0 ? (
                <span className={styles.treeActions}>
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => setCollapsedFolders(new Set())}
                  >
                    Expand
                  </button>
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => setCollapsedFolders(new Set(allFolderKeys))}
                  >
                    Collapse
                  </button>
                </span>
              ) : null}
            </div>

            {visibleFiles.length === 0 ? (
              <div className={styles.emptyState}>No changed files in this scope.</div>
            ) : (
              renderTreeNodes(tree, 0)
            )}

            {visibleContextFiles.length > 0 ? (
              <section className={styles.contextSection} aria-label="Outside Diff (Context)">
                <div className={styles.treeHeader}>
                  <span>Outside Diff (Context)</span>
                  <span>{visibleContextFiles.length}</span>
                </div>
                {visibleContextFiles.map((cf) => {
                  const ctxKey = `context:${cf.path}`;
                  const isSelected = selectedFileKey === ctxKey;
                  const stats = commentStatsByFile.get(cf.path);
                  const normalized = cf.path.replaceAll('\\', '/');
                  const slash = normalized.lastIndexOf('/');
                  const baseName = slash >= 0 ? normalized.slice(slash + 1) : normalized;
                  return (
                    <div
                      key={ctxKey}
                      className={`${styles.fileRow} ${isSelected ? styles.fileRowSelected : ''}`}
                      style={{ paddingLeft: 8 }}
                    >
                      <button
                        ref={(el) => {
                          if (el) {
                            fileBtnRefs.current.set(ctxKey, el);
                          } else {
                            fileBtnRefs.current.delete(ctxKey);
                          }
                        }}
                        type="button"
                        className={styles.fileSelectBtn}
                        title={cf.path}
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => onSelectFile(ctxKey)}
                        onKeyDown={(e) => handleFileRowKeyDown(e, ctxKey)}
                      >
                        <span className={styles.contextBadge}>ctx</span>
                        <span className={styles.fileName}>{baseName}</span>
                        <span className={styles.fileIndicators}>
                          {stats && stats.proposed > 0 ? (
                            <span
                              className={styles.proposedBadge}
                              title={`${stats.proposed} proposed ${stats.proposed === 1 ? 'finding' : 'findings'}`}
                            >
                              {stats.proposed} proposed
                            </span>
                          ) : null}
                          {stats &&
                          (stats.unresolved > 0 || (stats.total > 0 && stats.proposed === 0)) ? (
                            <span
                              className={`${styles.commentBadge} ${
                                stats.unresolved === 0 ? styles.commentBadgeResolved : ''
                              }`}
                              title={`${stats.unresolved} unresolved / ${stats.total} total comments`}
                            >
                              {stats.unresolved > 0 ? stats.unresolved : stats.total}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </section>
            ) : null}
          </>
        )}
      </div>
    </aside>
  );
});
