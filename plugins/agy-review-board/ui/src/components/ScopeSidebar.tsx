import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  getFileSelectionKey,
  type DiffFileSummary,
  type PivotMode,
  type ReviewSnapshotDataResponse,
  type RoundPoint,
  type ScopeSelection,
} from '../api/types';
import { formatAutoCollapseLabel, shouldAutoCollapse } from '../lib/autoCollapse';
import { formatRoundStatus, statusBadgeKey } from '../lib/format';
import { isPreviewableRasterFile } from '../lib/imageFiles';
import {
  buildProvenanceGroups,
  buildWaveGroups,
  buildWorkerGroups,
  isSameScope,
  type ScopedViewResult,
} from '../lib/scope';
import styles from './ScopeSidebar.module.css';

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

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : 'none';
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
}: ScopeSidebarProps) {
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const [expandedBriefs, setExpandedBriefs] = useState<Set<string>>(() => new Set());
  const fileBtnRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const commentStatsByFile = useMemo(() => {
    const map = new Map<string, { total: number; unresolved: number }>();
    for (const comment of snapshot.comments) {
      if (!comment.filePath) continue;
      const prev = map.get(comment.filePath) ?? { total: 0, unresolved: 0 };
      prev.total += 1;
      if (!comment.resolved) prev.unresolved += 1;
      map.set(comment.filePath, prev);
    }
    return map;
  }, [snapshot.comments]);

  const waveGroups = useMemo(
    () => (pivot === 'wave' ? buildWaveGroups(snapshot) : []),
    [pivot, snapshot],
  );
  const workerGroups = useMemo(
    () => (pivot === 'worker' ? buildWorkerGroups(snapshot) : []),
    [pivot, snapshot],
  );
  const provenanceGroups = useMemo(
    () => (pivot === 'provenance' ? buildProvenanceGroups(snapshot) : []),
    [pivot, snapshot],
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

  const handleFileRowKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, fileKey: string) => {
      if (visibleFileKeys.length === 0) return;
      const idx = visibleFileKeys.indexOf(fileKey);
      if (idx === -1) return;

      let nextIdx = -1;
      if (e.key === 'ArrowDown') {
        nextIdx = Math.min(idx + 1, visibleFileKeys.length - 1);
      } else if (e.key === 'ArrowUp') {
        nextIdx = Math.max(idx - 1, 0);
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = visibleFileKeys.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      const nextKey = visibleFileKeys[nextIdx];
      fileBtnRefs.current.get(nextKey)?.focus();
    },
    [visibleFileKeys],
  );

  const viewedCount = useMemo(
    () =>
      visibleFiles.filter((file) => snapshot.viewed[file.path]?.shaOrHash === file.contentHash)
        .length,
    [snapshot.viewed, visibleFiles],
  );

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

  const activeRoundScope = selectedScope.kind === 'round' ? selectedScope : null;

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
            isViewed ? styles.fileRowViewed : ''
          }`}
          style={{ paddingLeft }}
        >
          <input
            type="checkbox"
            className={styles.viewedCheckbox}
            checked={isViewed}
            aria-label={`Mark ${file.path} as viewed`}
            onChange={(e) => onToggleViewed(file, e.target.checked)}
          />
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
            <span className={`${styles.statusBadge} ${styles[statusBadgeKey(file.status)]}`}>
              {file.status}
            </span>
            <span className={styles.fileName}>{node.name}</span>
            <span className={styles.fileIndicators}>
              {file.worktreePath ? (
                <span className={styles.worktreeTag} title="Live share worktree file">
                  wt
                </span>
              ) : null}
              {commentStats && commentStats.total > 0 ? (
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
          {viewedCount} / {visibleFiles.length} viewed
        </span>
        <span className={styles.statTotals}>
          <span className={styles.addCount}>+{snapshot.totalAdditions}</span>
          <span className={styles.delCount}>-{snapshot.totalDeletions}</span>
        </span>
      </div>

      <div className={styles.scrollArea}>
        {pivot === 'wave' ? (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <span>Waves</span>
              {selectedScope.kind !== 'all' ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope({ kind: 'all' })}
                >
                  Show all
                </button>
              ) : null}
            </div>
            {waveGroups.length === 0 ? (
              <div className={styles.emptyState}>No waves recorded yet.</div>
            ) : (
              <div className={styles.scopeList}>
                {waveGroups.map((group) => {
                  const waveScope: ScopeSelection = { kind: 'wave', waveId: group.id };
                  const active = isSameScope(selectedScope, waveScope);
                  return (
                    <div
                      key={group.id}
                      className={`${styles.scopeCard} ${active ? styles.scopeCardActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.scopeBtn}
                        aria-pressed={active}
                        onClick={() => onSelectScope(active ? { kind: 'all' } : waveScope)}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div className={styles.scopeTitleRow}>
                            <span className={styles.scopeTitle}>{group.title}</span>
                          </div>
                          <div className={styles.scopeSub}>
                            <span className={styles.mono}>{group.id}</span>
                            <span>{group.commits.length} commits</span>
                          </div>
                        </div>
                        <span className={styles.scopeMeta}>{group.files.length} files</span>
                      </button>
                    </div>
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
              {selectedScope.kind !== 'all' ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope({ kind: 'all' })}
                >
                  Show all
                </button>
              ) : null}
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
                    <div
                      key={worker.rosterName}
                      className={`${styles.scopeCard} ${active ? styles.scopeCardActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.scopeBtn}
                        aria-pressed={active}
                        onClick={() => onSelectScope(active ? { kind: 'all' } : workerScope)}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div className={styles.scopeTitleRow}>
                            <span className={`${styles.scopeTitle} ${styles.mono}`}>
                              {worker.rosterName}
                            </span>
                            {worker.isLive ? (
                              <span className={`${styles.pill} ${styles.pillLive}`}>live</span>
                            ) : null}
                          </div>
                          <div className={styles.scopeSub}>
                            {worker.wave ? <span>{worker.wave}</span> : null}
                            <span>{worker.commits.length} commits</span>
                          </div>
                        </div>
                        <span className={styles.scopeMeta}>{fileCount} files</span>
                      </button>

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
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}

        {pivot === 'provenance' ? (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <span>Provenance</span>
              {selectedScope.kind !== 'all' ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope({ kind: 'all' })}
                >
                  Show all
                </button>
              ) : null}
            </div>
            <div className={styles.scopeList}>
              {provenanceGroups.map((group) => {
                const provScope: ScopeSelection = { kind: 'provenance', bucket: group.id };
                const active = isSameScope(selectedScope, provScope);
                const badgeClass =
                  group.id === 'plan'
                    ? styles.pillPrimary
                    : group.id === 'review-followup'
                      ? styles.pillPurple
                      : group.id === 'one-off'
                        ? styles.pillWarning
                        : '';
                return (
                  <div
                    key={group.id}
                    className={`${styles.scopeCard} ${active ? styles.scopeCardActive : ''}`}
                  >
                    <button
                      type="button"
                      className={styles.scopeBtn}
                      aria-pressed={active}
                      onClick={() => onSelectScope(active ? { kind: 'all' } : provScope)}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className={styles.scopeTitleRow}>
                          <span className={`${styles.pill} ${badgeClass}`}>{group.label}</span>
                        </div>
                        {group.id !== 'uncommitted' ? (
                          <div className={styles.scopeSub}>
                            <span>{group.commitCount} commits</span>
                          </div>
                        ) : null}
                      </div>
                      <span className={styles.scopeMeta}>{group.files.length} files</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {pivot === 'round' ? (
          <div className={styles.section}>
            <div className={styles.sectionHeader}>
              <span>Review Rounds</span>
              {selectedScope.kind !== 'all' ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope({ kind: 'all' })}
                >
                  Clear
                </button>
              ) : null}
            </div>
            {snapshot.rounds.length === 0 ? (
              <div className={styles.emptyState}>No review rounds recorded yet.</div>
            ) : (
              <div className={styles.scopeList}>
                {snapshot.rounds.map((round) => {
                  const isActive = activeRoundScope?.roundId === round.roundId;
                  const activePoint: RoundPoint =
                    isActive && activeRoundScope
                      ? activeRoundScope.point
                      : round.postReviewSha
                        ? 'post'
                        : 'pre';
                  const defaultPoint: RoundPoint = round.postReviewSha ? 'post' : 'pre';

                  return (
                    <div
                      key={round.roundId}
                      className={`${styles.scopeCard} ${isActive ? styles.scopeCardActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.scopeBtn}
                        aria-pressed={isActive}
                        onClick={() =>
                          onSelectScope(
                            isActive
                              ? { kind: 'all' }
                              : { kind: 'round', roundId: round.roundId, point: defaultPoint },
                          )
                        }
                      >
                        <div style={{ minWidth: 0 }}>
                          <div className={styles.scopeTitleRow}>
                            <span className={`${styles.scopeTitle} ${styles.mono}`}>
                              {round.roundId}
                            </span>
                            <span className={styles.pill}>{formatRoundStatus(round.status)}</span>
                          </div>
                          <div className={styles.scopeSub}>
                            <span className={styles.mono}>
                              {shortSha(round.preReviewSha)}..{shortSha(round.postReviewSha)}
                            </span>
                          </div>
                        </div>
                        <span className={styles.scopeMeta}>{round.reportedShas.length} shas</span>
                      </button>
                      <div className={styles.roundToggleRow}>
                        <button
                          type="button"
                          className={`${styles.miniBtn} ${
                            isActive && activePoint === 'post' ? styles.miniBtnActive : ''
                          }`}
                          aria-pressed={isActive && activePoint === 'post'}
                          disabled={!round.postReviewSha}
                          onClick={() =>
                            onSelectScope({
                              kind: 'round',
                              roundId: round.roundId,
                              point: 'post',
                            })
                          }
                        >
                          post
                        </button>
                        <button
                          type="button"
                          className={`${styles.miniBtn} ${
                            isActive && activePoint === 'pre' ? styles.miniBtnActive : ''
                          }`}
                          aria-pressed={isActive && activePoint === 'pre'}
                          disabled={!round.preReviewSha}
                          onClick={() =>
                            onSelectScope({
                              kind: 'round',
                              roundId: round.roundId,
                              point: 'pre',
                            })
                          }
                        >
                          pre
                        </button>
                      </div>
                    </div>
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
      </div>
    </aside>
  );
});
