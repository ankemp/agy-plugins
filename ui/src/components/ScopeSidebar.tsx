import { useMemo, useState } from 'react';
import {
  getFileSelectionKey,
  type CommitInfo,
  type DiffFileSummary,
  type PivotMode,
  type ReviewSnapshotDataResponse,
  type RoundPoint,
} from '../api/types';
import { shouldAutoCollapse } from '../lib/autoCollapse';
import styles from './ScopeSidebar.module.css';

export interface ScopeSidebarProps {
  pivot: PivotMode;
  snapshot: ReviewSnapshotDataResponse;
  selectedScopeId: string | null;
  onSelectScope: (scopeId: string | null) => void;
  selectedFileKey: string | null;
  onSelectFile: (fileKey: string) => void;
  onToggleViewed: (file: DiffFileSummary, viewed: boolean) => void;
  onJumpToPlanSection: (rosterName: string) => void;
}

export function formatRoundScopeId(roundId: string, point: RoundPoint): string {
  return `${roundId}:${point}`;
}

export function parseRoundScopeId(
  scopeId: string | null,
): { roundId: string; point: RoundPoint | null } | null {
  if (!scopeId) return null;
  const idx = scopeId.lastIndexOf(':');
  if (idx > 0) {
    const suffix = scopeId.slice(idx + 1);
    if (suffix === 'post' || suffix === 'pre') {
      return { roundId: scopeId.slice(0, idx), point: suffix };
    }
  }
  return { roundId: scopeId, point: null };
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

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : 'none';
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

function filterFilesByCommits(
  allFiles: DiffFileSummary[],
  commits: CommitInfo[],
): DiffFileSummary[] {
  const pathSet = new Set<string>();
  for (const commit of commits) {
    for (const filePath of commit.files) {
      pathSet.add(filePath);
    }
  }
  return allFiles.filter((file) => pathSet.has(file.path));
}

export function ScopeSidebar({
  pivot,
  snapshot,
  selectedScopeId,
  onSelectScope,
  selectedFileKey,
  onSelectFile,
  onToggleViewed,
  onJumpToPlanSection,
}: ScopeSidebarProps) {
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const [expandedBriefs, setExpandedBriefs] = useState<Set<string>>(() => new Set());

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

  const waveGroups = useMemo(() => {
    const map = new Map<
      string,
      { id: string; title: string; commits: CommitInfo[]; files: DiffFileSummary[] }
    >();

    for (const thread of snapshot.swarm?.threads ?? []) {
      map.set(thread.id, {
        id: thread.id,
        title: thread.title || thread.id,
        commits: [],
        files: [],
      });
    }

    for (const commit of snapshot.commits) {
      const waveId = commit.provenance.wave;
      if (!waveId) continue;
      let group = map.get(waveId);
      if (!group) {
        group = { id: waveId, title: waveId, commits: [], files: [] };
        map.set(waveId, group);
      }
      group.commits.push(commit);
    }

    for (const group of map.values()) {
      group.files = filterFilesByCommits(snapshot.files, group.commits);
    }

    const unassignedCommits = snapshot.commits.filter((c) => !c.provenance.wave);
    if (unassignedCommits.length > 0) {
      map.set('__unassigned__', {
        id: '__unassigned__',
        title: 'Unassigned commits',
        commits: unassignedCommits,
        files: filterFilesByCommits(snapshot.files, unassignedCommits),
      });
    }

    return Array.from(map.values());
  }, [snapshot.commits, snapshot.files, snapshot.swarm]);

  const workerGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        rosterName: string;
        commits: CommitInfo[];
        worktreeFiles: DiffFileSummary[];
        isLive: boolean;
        wave: string | null;
      }
    >();

    for (const commit of snapshot.commits) {
      const task = commit.provenance.task;
      if (!task) continue;
      let group = map.get(task);
      if (!group) {
        group = {
          rosterName: task,
          commits: [],
          worktreeFiles: [],
          isLive: false,
          wave: commit.provenance.wave,
        };
        map.set(task, group);
      }
      group.commits.push(commit);
      if (!group.wave && commit.provenance.wave) {
        group.wave = commit.provenance.wave;
      }
    }

    for (const wt of snapshot.worktrees) {
      let group = map.get(wt.workerName);
      if (!group) {
        group = {
          rosterName: wt.workerName,
          commits: [],
          worktreeFiles: [],
          isLive: true,
          wave: wt.wave,
        };
        map.set(wt.workerName, group);
      }
      group.isLive = true;
      group.worktreeFiles = wt.files;
      if (!group.wave && wt.wave) {
        group.wave = wt.wave;
      }
    }

    return Array.from(map.values());
  }, [snapshot.commits, snapshot.worktrees]);

  const provenanceGroups = useMemo(() => {
    const planCommits = snapshot.commits.filter((c) => c.provenance.kind === 'plan');
    const followupCommits = snapshot.commits.filter(
      (c) => c.provenance.kind === 'review-followup',
    );
    const oneOffCommits = snapshot.commits.filter((c) => c.provenance.kind === 'one-off');
    const uncommittedFiles = snapshot.files.filter((f) => f.hasUncommitted);

    return [
      {
        id: 'plan',
        label: 'Plan',
        commitCount: planCommits.length,
        files: filterFilesByCommits(snapshot.files, planCommits),
      },
      {
        id: 'review-followup',
        label: 'Review Follow-up',
        commitCount: followupCommits.length,
        files: filterFilesByCommits(snapshot.files, followupCommits),
      },
      {
        id: 'one-off',
        label: 'One-off / Unplanned',
        commitCount: oneOffCommits.length,
        files: filterFilesByCommits(snapshot.files, oneOffCommits),
      },
      {
        id: 'uncommitted',
        label: 'Uncommitted',
        commitCount: 0,
        files: uncommittedFiles,
      },
    ];
  }, [snapshot.commits, snapshot.files]);

  const visibleFiles = useMemo((): DiffFileSummary[] => {
    if (!selectedScopeId || pivot === 'all' || pivot === 'round') {
      return snapshot.files;
    }
    if (pivot === 'wave') {
      return waveGroups.find((g) => g.id === selectedScopeId)?.files ?? snapshot.files;
    }
    if (pivot === 'worker') {
      const worker = workerGroups.find((g) => g.rosterName === selectedScopeId);
      if (!worker) return snapshot.files;
      if (worker.isLive && worker.worktreeFiles.length > 0 && worker.commits.length === 0) {
        return worker.worktreeFiles;
      }
      const landed = filterFilesByCommits(snapshot.files, worker.commits);
      return worker.worktreeFiles.length > 0 ? [...worker.worktreeFiles, ...landed] : landed;
    }
    if (pivot === 'provenance') {
      return (
        provenanceGroups.find((g) => g.id === selectedScopeId)?.files ?? snapshot.files
      );
    }
    return snapshot.files;
  }, [pivot, provenanceGroups, selectedScopeId, snapshot.files, waveGroups, workerGroups]);

  const tree = useMemo(() => buildDirectoryTree(visibleFiles), [visibleFiles]);
  const allFolderKeys = useMemo(() => collectFolderKeys(tree), [tree]);

  const viewedCount = useMemo(
    () =>
      visibleFiles.filter(
        (file) => snapshot.viewed[file.path]?.shaOrHash === file.contentHash,
      ).length,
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

  const parsedRoundScope = pivot === 'round' ? parseRoundScopeId(selectedScopeId) : null;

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
      if (collapseInfo.reason) titleParts.push(`(${collapseInfo.reason})`);
      if (file.workerName) titleParts.push(`worktree: ${file.workerName}`);

      return (
        <div
          key={`file:${node.key}`}
          role="button"
          tabIndex={0}
          className={`${styles.fileRow} ${isSelected ? styles.fileRowSelected : ''} ${
            isViewed ? styles.fileRowViewed : ''
          }`}
          style={{ paddingLeft }}
          title={titleParts.join(' ')}
          onClick={() => onSelectFile(node.key)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectFile(node.key);
            }
          }}
        >
          <input
            type="checkbox"
            className={styles.viewedCheckbox}
            checked={isViewed}
            aria-label={`Mark ${file.path} as viewed`}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => onToggleViewed(file, e.target.checked)}
          />
          <span className={`${styles.statusBadge} ${statusClass(file.status)}`}>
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
            {file.isBinary ? (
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
              {selectedScopeId ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope(null)}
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
                  const active = selectedScopeId === group.id;
                  return (
                    <div
                      key={group.id}
                      className={`${styles.scopeCard} ${active ? styles.scopeCardActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.scopeBtn}
                        onClick={() => onSelectScope(active ? null : group.id)}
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
              {selectedScopeId ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope(null)}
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
                  const active = selectedScopeId === worker.rosterName;
                  const brief = snapshot.swarm?.briefs?.[worker.rosterName];
                  const briefExpanded = expandedBriefs.has(worker.rosterName);
                  const fileCount =
                    worker.isLive && worker.worktreeFiles.length > 0 && worker.commits.length === 0
                      ? worker.worktreeFiles.length
                      : new Set([
                          ...worker.worktreeFiles.map((f) => f.path),
                          ...filterFilesByCommits(snapshot.files, worker.commits).map((f) => f.path),
                        ]).size;

                  return (
                    <div
                      key={worker.rosterName}
                      className={`${styles.scopeCard} ${active ? styles.scopeCardActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.scopeBtn}
                        onClick={() => onSelectScope(active ? null : worker.rosterName)}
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
              {selectedScopeId ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope(null)}
                >
                  Show all
                </button>
              ) : null}
            </div>
            <div className={styles.scopeList}>
              {provenanceGroups.map((group) => {
                const active = selectedScopeId === group.id;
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
                      onClick={() => onSelectScope(active ? null : group.id)}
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
              {selectedScopeId ? (
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => onSelectScope(null)}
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
                  const isActive = parsedRoundScope?.roundId === round.roundId;
                  const activePoint: RoundPoint =
                    isActive && parsedRoundScope?.point
                      ? parsedRoundScope.point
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
                        onClick={() =>
                          onSelectScope(
                            isActive ? null : formatRoundScopeId(round.roundId, defaultPoint),
                          )
                        }
                      >
                        <div style={{ minWidth: 0 }}>
                          <div className={styles.scopeTitleRow}>
                            <span className={`${styles.scopeTitle} ${styles.mono}`}>
                              {round.roundId}
                            </span>
                            <span className={styles.pill}>{round.status}</span>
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
                          disabled={!round.postReviewSha}
                          onClick={() => onSelectScope(formatRoundScopeId(round.roundId, 'post'))}
                        >
                          post
                        </button>
                        <button
                          type="button"
                          className={`${styles.miniBtn} ${
                            isActive && activePoint === 'pre' ? styles.miniBtnActive : ''
                          }`}
                          disabled={!round.preReviewSha}
                          onClick={() => onSelectScope(formatRoundScopeId(round.roundId, 'pre'))}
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
}
