import {
  getFileSelectionKey,
  type CommitInfo,
  type DiffFileSummary,
  type LiveWorktreeInfo,
  type PivotMode,
  type ReviewSnapshotDataResponse,
  type ScopeSelection,
  type TurnSummary,
} from '../api/types';

export interface WaveGroup {
  id: string;
  title: string;
  commits: CommitInfo[];
  worktrees: LiveWorktreeInfo[];
  files: DiffFileSummary[];
}

export interface WorkerGroup {
  rosterName: string;
  commits: CommitInfo[];
  worktreeFiles: DiffFileSummary[];
  files: DiffFileSummary[];
  isLive: boolean;
  wave: string | null;
}

export interface TurnFilterOptions {
  activeConversationId: string | null;
  scopeAllChats: boolean;
  showNoEditTurns: boolean;
}

export interface TurnFilterResult {
  visibleTurns: TurnSummary[];
  hiddenNoEditCount: number;
  hasOtherConversations: boolean;
  effectiveAllChats: boolean;
  canToggleChatScope: boolean;
}

export interface ScopedViewResult {
  files: DiffFileSummary[];
  contributingCommits: CommitInfo[];
  activeBrief: {
    workerName: string;
    text: string;
    seq: number;
    time: string;
  } | null;
  isValid: boolean;
}

const UNASSIGNED_WAVE_ID = '__unassigned__';
const UNASSIGNED_WAVE_TITLE = 'Unassigned commits';

function stampWorktreeFiles(wt: LiveWorktreeInfo): DiffFileSummary[] {
  return wt.files.map((file) => ({
    ...file,
    worktreePath: file.worktreePath ?? wt.worktreePath,
    workerName: file.workerName ?? wt.workerName,
  }));
}

function mergeDedupedFiles(
  worktreeFiles: DiffFileSummary[],
  landedFiles: DiffFileSummary[],
): DiffFileSummary[] {
  const seen = new Set<string>();
  const merged: DiffFileSummary[] = [];

  for (const file of worktreeFiles) {
    const key = getFileSelectionKey(file);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(file);
    }
  }
  for (const file of landedFiles) {
    const key = getFileSelectionKey(file);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(file);
    }
  }

  return merged;
}

export function filterFilesByCommits(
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

export function buildWaveGroups(snapshot: ReviewSnapshotDataResponse): WaveGroup[] {
  const map = new Map<string, WaveGroup>();

  for (const thread of snapshot.swarm?.threads ?? []) {
    map.set(thread.id, {
      id: thread.id,
      title: thread.title || thread.id,
      commits: [],
      worktrees: [],
      files: [],
    });
  }

  for (const commit of snapshot.commits) {
    const waveId = commit.provenance.wave;
    if (!waveId) continue;
    let group = map.get(waveId);
    if (!group) {
      group = {
        id: waveId,
        title: waveId,
        commits: [],
        worktrees: [],
        files: [],
      };
      map.set(waveId, group);
    }
    group.commits.push(commit);
  }

  for (const wt of snapshot.worktrees) {
    if (!wt.wave) continue;
    let group = map.get(wt.wave);
    if (!group) {
      group = {
        id: wt.wave,
        title: wt.wave,
        commits: [],
        worktrees: [],
        files: [],
      };
      map.set(wt.wave, group);
    }
    group.worktrees.push(wt);
  }

  for (const group of map.values()) {
    const wtFiles = group.worktrees.flatMap(stampWorktreeFiles);
    const landedFiles = filterFilesByCommits(snapshot.files, group.commits);
    group.files = mergeDedupedFiles(wtFiles, landedFiles);
  }

  const unassignedCommits = snapshot.commits.filter((c) => !c.provenance.wave);
  const unassignedWorktrees = snapshot.worktrees.filter((wt) => !wt.wave);
  if (unassignedCommits.length > 0 || unassignedWorktrees.length > 0) {
    const wtFiles = unassignedWorktrees.flatMap(stampWorktreeFiles);
    const landedFiles = filterFilesByCommits(snapshot.files, unassignedCommits);
    map.set(UNASSIGNED_WAVE_ID, {
      id: UNASSIGNED_WAVE_ID,
      title: UNASSIGNED_WAVE_TITLE,
      commits: unassignedCommits,
      worktrees: unassignedWorktrees,
      files: mergeDedupedFiles(wtFiles, landedFiles),
    });
  }

  return Array.from(map.values());
}

export function buildWorkerGroups(snapshot: ReviewSnapshotDataResponse): WorkerGroup[] {
  const map = new Map<string, WorkerGroup>();

  for (const commit of snapshot.commits) {
    const task = commit.provenance.task;
    if (!task) continue;
    let group = map.get(task);
    if (!group) {
      group = {
        rosterName: task,
        commits: [],
        worktreeFiles: [],
        files: [],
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
        files: [],
        isLive: true,
        wave: wt.wave,
      };
      map.set(wt.workerName, group);
    }
    group.isLive = true;
    const stamped = stampWorktreeFiles(wt);
    group.worktreeFiles = mergeDedupedFiles(group.worktreeFiles, stamped);
    if (!group.wave && wt.wave) {
      group.wave = wt.wave;
    }
  }

  for (const group of map.values()) {
    const landedFiles = filterFilesByCommits(snapshot.files, group.commits);
    group.files = mergeDedupedFiles(group.worktreeFiles, landedFiles);
  }

  return Array.from(map.values());
}

export function hasSwarmContext(snapshot: ReviewSnapshotDataResponse): boolean {
  return Boolean(
    snapshot.swarm?.active ||
      (snapshot.swarm?.threads.length ?? 0) > 0 ||
      snapshot.worktrees.length > 0 ||
      snapshot.commits.some((c) => Boolean(c.provenance.wave || c.provenance.task)),
  );
}

export function getAvailablePivots(snapshot: ReviewSnapshotDataResponse | null): PivotMode[] {
  if (!snapshot || !hasSwarmContext(snapshot)) {
    return ['all', 'turns'];
  }
  return ['all', 'turns', 'wave', 'worker'];
}

export function filterTurnsForScope(
  turns: TurnSummary[],
  opts: TurnFilterOptions,
): TurnFilterResult {
  const sorted = [...turns].sort((a, b) => b.index - a.index);
  const { activeConversationId, scopeAllChats, showNoEditTurns } = opts;
  const hasOtherConversations = Boolean(
    activeConversationId && sorted.some((t) => t.conversationId !== activeConversationId),
  );
  const activeChatTurns = activeConversationId
    ? sorted.filter((t) => t.conversationId === activeConversationId)
    : sorted;
  const effectiveAllChats = scopeAllChats || !activeConversationId || activeChatTurns.length === 0;
  const canToggleChatScope = hasOtherConversations && activeChatTurns.length > 0;
  const scopedTurns = effectiveAllChats ? sorted : activeChatTurns;
  const hiddenNoEditCount = showNoEditTurns
    ? 0
    : scopedTurns.filter((t) => t.changedFileCount === 0).length;
  const visibleTurns = showNoEditTurns
    ? scopedTurns
    : scopedTurns.filter((t) => t.changedFileCount > 0);

  return {
    visibleTurns,
    hiddenNoEditCount,
    hasOtherConversations,
    effectiveAllChats,
    canToggleChatScope,
  };
}

export function isSameScope(a: ScopeSelection, b: ScopeSelection): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'all':
      return true;
    case 'turn': {
      const other = b as Extract<ScopeSelection, { kind: 'turn' }>;
      return a.turnId === other.turnId && a.mode === other.mode;
    }
    case 'wave':
      return a.waveId === (b as Extract<ScopeSelection, { kind: 'wave' }>).waveId;
    case 'worker':
      return a.workerName === (b as Extract<ScopeSelection, { kind: 'worker' }>).workerName;
  }
}

const INVALID_SCOPE_RESULT: ScopedViewResult = {
  files: [],
  contributingCommits: [],
  activeBrief: null,
  isValid: false,
};

export function resolveScopedView(
  snapshot: ReviewSnapshotDataResponse,
  pivot: PivotMode,
  selection: ScopeSelection,
  turnFiles?: DiffFileSummary[],
): ScopedViewResult {
  if (pivot === 'turns') {
    if (selection.kind !== 'turn') {
      return {
        files: [],
        contributingCommits: [],
        activeBrief: null,
        isValid: true,
      };
    }
    return {
      files: turnFiles ?? [],
      contributingCommits: [],
      activeBrief: null,
      isValid: snapshot.turns.some((t) => t.turnId === selection.turnId),
    };
  }

  if (pivot === 'all' || selection.kind === 'all') {
    return {
      files: snapshot.files,
      contributingCommits: snapshot.commits,
      activeBrief: null,
      isValid: true,
    };
  }

  if (pivot === 'wave') {
    if (selection.kind !== 'wave') {
      return INVALID_SCOPE_RESULT;
    }
    const group = buildWaveGroups(snapshot).find((g) => g.id === selection.waveId);
    if (!group) {
      return INVALID_SCOPE_RESULT;
    }
    return {
      files: group.files,
      contributingCommits: group.commits,
      activeBrief: null,
      isValid: true,
    };
  }

  // pivot === 'worker'
  if (selection.kind !== 'worker') {
    return INVALID_SCOPE_RESULT;
  }
  const group = buildWorkerGroups(snapshot).find((g) => g.rosterName === selection.workerName);
  if (!group) {
    return INVALID_SCOPE_RESULT;
  }
  const brief = snapshot.swarm?.briefs?.[selection.workerName];
  return {
    files: group.files,
    contributingCommits: group.commits,
    activeBrief: brief
      ? {
          workerName: selection.workerName,
          text: brief.text,
          seq: brief.seq,
          time: brief.time,
        }
      : null,
    isValid: true,
  };
}
