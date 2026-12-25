export type PivotMode = 'all' | 'wave' | 'worker' | 'provenance' | 'round';
export type DiffViewStyle = 'split' | 'unified';
export type DiffTheme = 'light' | 'dark';
export type CommentSide = 'additions' | 'deletions';
export type PlanArtifactName =
  | 'implementation_plan.md'
  | 'design_spec.md'
  | 'walkthrough.md';
export type RoundMode = 'quick-fix' | 'plan' | 'copy';
export type RoundPoint = 'post' | 'pre';

export interface RepoInfo {
  repoRoot: string;
  name: string;
  branch: string;
  headSha: string | null;
}

export type BaseRefSource =
  | 'override'
  | 'recorded'
  | 'fork-point'
  | 'merge-base'
  | 'empty-tree'
  | 'round';

export interface AutoBaseInfo {
  baseRef: string;
  baseSha: string | null;
  source: 'recorded' | 'fork-point' | 'merge-base' | 'empty-tree';
}

export interface BaseRefInfo {
  baseRef: string;
  baseSha: string | null;
  source: BaseRefSource;
  availableRefs: string[];
  localRefs?: string[];
  remoteRefs?: string[];
  autoBase?: AutoBaseInfo;
}

export interface CommitProvenance {
  kind: 'plan' | 'review-followup' | 'one-off';
  task: string | null;
  wave: string | null;
  roundId: string | null;
}

export interface CommitInfo {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  committedAt: string;
  files: string[];
  provenance: CommitProvenance;
}

export interface DiffFileSummary {
  path: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'U';
  additions: number;
  deletions: number;
  isBinary: boolean;
  contentHash: string;
  hasUncommitted: boolean;
  worktreePath?: string;
  workerName?: string;
}

export interface LiveWorktreeInfo {
  workerName: string;
  wave: string | null;
  worktreePath: string;
  headSha: string | null;
  commits: Array<{ sha: string; subject: string }>;
  files: DiffFileSummary[];
}

export interface SwarmMember {
  role: string;
  phase: string;
  workspace_mode?: string;
  workspace?: string;
  killed?: boolean;
}

export interface SwarmThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmBrief {
  seq: number;
  time: string;
  text: string;
}

export interface SwarmSnapshot {
  active: boolean;
  title: string | null;
  goal: { title: string; line: string } | null;
  tasks: Record<string, string>;
  threads: SwarmThread[];
  members: Record<string, SwarmMember>;
  briefs: Record<string, SwarmBrief>;
}

export interface BoardEntry {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: string;
  request_id?: string;
  channel?: string;
}

export interface CommentAnchor {
  before: string[];
  after: string[];
}

export interface ReviewComment {
  id: string;
  filePath: string;
  side: CommentSide;
  lineNumber: number;
  endLineNumber?: number;
  quote: string;
  anchor: CommentAnchor;
  body: string;
  createdAt: string;
  resolved: boolean;
  roundId: string | null;
}

export interface AnchoredComment extends ReviewComment {
  resolvedLineNumber: number;
  resolvedEndLineNumber: number;
  shifted: boolean;
}

export interface ReviewRound {
  roundId: string;
  index: number;
  createdAt: string;
  mode: RoundMode;
  preReviewSha: string | null;
  postReviewSha: string | null;
  reportedShas: string[];
  status: 'open' | 'awaiting_reply' | 'completed' | 'exported' | 'failed';
  exportMdPath: string;
  exportJsonPath: string;
}

export interface ViewedEntry {
  shaOrHash: string;
  viewedAt: string;
}

export interface PlanArtifactFlags {
  implementationPlan: boolean;
  designSpec: boolean;
  walkthrough: boolean;
}

export interface ReviewSnapshotUnchangedResponse {
  unchanged: true;
  etag: string;
}

export interface ReviewSnapshotDataResponse {
  unchanged: false;
  etag: string;
  conversationId: string | null;
  repos: RepoInfo[];
  activeRepo: RepoInfo | null;
  baseRefInfo: BaseRefInfo;
  commits: CommitInfo[];
  files: DiffFileSummary[];
  totalAdditions: number;
  totalDeletions: number;
  worktrees: LiveWorktreeInfo[];
  swarm: SwarmSnapshot | null;
  comments: ReviewComment[];
  rounds: ReviewRound[];
  openRound: ReviewRound | null;
  viewed: Record<string, ViewedEntry>;
  artifacts: PlanArtifactFlags;
  latestSeq: number;
  deltaEntries: BoardEntry[];
}

export type ReviewSnapshotResponse =
  | ReviewSnapshotUnchangedResponse
  | ReviewSnapshotDataResponse;

export interface ReviewSnapshotRequest {
  conversationId?: string | null;
  repoRoot?: string | null;
  compareRoundId?: string | null;
  compareRoundPoint?: RoundPoint;
  sinceSeq?: number;
  etag?: string;
}

export interface ReviewStreamRequest {
  conversationId?: string | null;
  repoRoot?: string | null;
  compareRoundId?: string | null;
  compareRoundPoint?: RoundPoint;
  sinceSeq?: number;
  lastEtag?: string;
}

export interface FileDiffRequest {
  conversationId?: string | null;
  repoRoot: string;
  filePath: string;
  oldPath?: string;
  status?: DiffFileSummary['status'];
  baseSha?: string | null;
  headRef?: string;
  includeUncommitted?: boolean;
  worktreePath?: string | null;
}

export interface FileDiffBatchItem {
  key: string;
  filePath: string;
  oldPath?: string;
  status?: DiffFileSummary['status'];
  worktreePath?: string | null;
  cacheKey?: string;
}

export interface FileDiffsBatchRequest {
  conversationId?: string | null;
  repoRoot: string;
  baseSha?: string | null;
  headRef?: string;
  includeUncommitted?: boolean;
  files: FileDiffBatchItem[];
}

export interface FileDiffResponse {
  path: string;
  worktreePath: string | null;
  patch: string;
  isBinary: boolean;
  truncated: boolean;
}

export interface FileDiffsBatchResponse {
  diffs: Record<string, FileDiffResponse>;
}

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export type FileBlobSide = 'old' | 'new';

export interface FileBlobRequest {
  repoRoot: string;
  worktreePath?: string;
  conversationId?: string;
  baseSha: string | null;
  headRef?: string;
  includeUncommitted?: boolean;
  filePath: string;
  oldPath?: string;
  status?: DiffFileSummary['status'];
  side: FileBlobSide;
}

export interface FileBlobResult {
  blob: Blob;
  byteLength: number;
  mimeType: string;
}

export type ImageSideState =
  | { status: 'ok'; objectUrl: string; byteLength: number; mimeType: string }
  | { status: 'missing' }
  | { status: 'too_large'; byteLength: number; maxBytes: number; message: string }
  | { status: 'lfs_pointer'; message: string }
  | { status: 'unsupported'; message: string }
  | { status: 'error'; message: string };

export interface FileImageDiffState {
  old: ImageSideState;
  new: ImageSideState;
}

export interface PlanArtifactRequest {
  conversationId: string;
  name: PlanArtifactName;
}

export interface PlanArtifactResponse {
  name: string;
  content: string;
  mtimeMs: number;
}

export interface SetBaseRefRequest {
  repoRoot: string;
  branch: string;
  baseRef: string | null;
}

export interface SetBaseRefResponse {
  ok: true;
  baseRefOverride: string | null;
}

export interface SetFileViewedRequest {
  repoRoot: string;
  branch: string;
  filePath: string;
  shaOrHash: string;
  viewed: boolean;
}

export interface SetFileViewedResponse {
  ok: true;
  viewed: Record<string, ViewedEntry>;
}

export interface AddCommentRequest {
  repoRoot: string;
  branch: string;
  filePath: string;
  side: CommentSide;
  lineNumber: number;
  endLineNumber?: number;
  quote: string;
  anchor: CommentAnchor;
  body: string;
}

export interface AddCommentResponse {
  comment: ReviewComment;
}

export interface UpdateCommentRequest {
  repoRoot: string;
  branch: string;
  id: string;
  body?: string;
  resolved?: boolean;
}

export interface UpdateCommentResponse {
  comment: ReviewComment;
}

export interface DeleteCommentRequest {
  repoRoot: string;
  branch: string;
  id: string;
}

export interface DeleteCommentResponse {
  ok: true;
}

export interface SendReviewRoundRequest {
  conversationId: string | null;
  repoRoot: string;
  branch: string;
  mode: RoundMode;
  commentIds?: string[];
  generalNote?: string;
}

export interface SendReviewRoundResponse {
  round: ReviewRound;
  markdown: string;
  dispatched: boolean;
}

export interface UpdateReviewRoundRequest {
  repoRoot: string;
  branch: string;
  roundId: string;
  action: 'close' | 'reclassify';
  keepShas?: string[];
  reclassifyKind?: 'one-off' | 'plan';
  postReviewSha?: string | null;
}

export interface UpdateReviewRoundResponse {
  round: ReviewRound;
  rounds: ReviewRound[];
}

export type ScopeSelection =
  | { kind: 'all' }
  | { kind: 'wave'; waveId: string }
  | { kind: 'worker'; workerName: string }
  | {
      kind: 'provenance';
      bucket: 'plan' | 'review-followup' | 'one-off' | 'uncommitted';
    }
  | { kind: 'round'; roundId: string; point: RoundPoint };

export function getFileSelectionKey(file: {
  worktreePath?: string;
  path: string;
}): string {
  return `${file.worktreePath ?? 'repo'}:${file.path}`;
}

export function getFilePatchKey(
  baseSha: string | null,
  file: { worktreePath?: string; path: string; contentHash: string },
): string {
  return `${baseSha ?? 'empty'}:${file.worktreePath ?? 'repo'}:${file.path}:${file.contentHash}`;
}
