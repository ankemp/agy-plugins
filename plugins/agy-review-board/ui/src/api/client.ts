import { readSseStream } from '../../../sidecars/review/shared/sse-client';
import {
  EMPTY_TREE_SHA,
  type AddCommentRequest,
  type AddCommentResponse,
  type BulkTriageRequest,
  type BulkTriageResponse,
  type ContextFileRequest,
  type ContextFileResponse,
  type DeleteCommentRequest,
  type DeleteCommentResponse,
  type DiffFileSummary,
  type FileBlobRequest,
  type FileBlobResult,
  type FileBlobSide,
  type FileDiffsBatchRequest,
  type FileDiffsBatchResponse,
  type FileImageDiffState,
  type ImageSideState,
  type ModelsResponse,
  type PlanArtifactRequest,
  type PlanArtifactResponse,
  type ReviewPreferences,
  type ReviewSnapshotDataResponse,
  type ReviewSnapshotRequest,
  type ReviewSnapshotResponse,
  type ReviewStreamRequest,
  type SendReviewRoundRequest,
  type SendReviewRoundResponse,
  type SetBaseRefRequest,
  type SetBaseRefResponse,
  type SetFileViewedRequest,
  type SetFileViewedResponse,
  type TriageCommentRequest,
  type TriageCommentResponse,
  type TurnCompareMode,
  type TurnFilesRequest,
  type TurnFilesResponse,
  type UpdateCommentRequest,
  type UpdateCommentResponse,
  type UpdatePreferencesRequest,
  type UpdateReviewRoundRequest,
  type UpdateReviewRoundResponse,
} from './types';

const TOKEN_STORAGE_KEY = 'agy_review_token';

let memoryToken: string | null = null;

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, message: string, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function readStoredToken(): string | null {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredToken(token: string): void {
  try {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Ignore storage errors (e.g., restricted browser contexts)
  }
}

export function resetAuthTokenForTests(): void {
  memoryToken = null;
}

export function initAuthFromUrl(): {
  conversationId: string | null;
  repoRoot: string | null;
  hasToken: boolean;
} {
  const params = new URLSearchParams(window.location.search);
  const urlToken = params.get('token');
  const conversationId = params.get('conversationId') || null;
  const repoRoot = params.get('repo') || null;

  if (urlToken) {
    memoryToken = urlToken;
    writeStoredToken(urlToken);

    params.delete('token');
    const query = params.toString();
    const cleanUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanUrl);
  } else {
    memoryToken = readStoredToken() || memoryToken || null;
  }

  return {
    conversationId,
    repoRoot,
    hasToken: Boolean(memoryToken),
  };
}

export interface ApiRequestOptions {
  signal?: AbortSignal;
}

function toApiError(res: Response, text: string): ApiError {
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const serverMessage = obj && typeof obj.error === 'string' ? obj.error : null;
  const code = obj && typeof obj.code === 'string' ? obj.code : undefined;
  return new ApiError(
    res.status,
    serverMessage || res.statusText || `HTTP ${res.status}`,
    code,
    obj ?? undefined,
  );
}

function buildAuthJsonHeaders(): Record<string, string> {
  const token = memoryToken ?? readStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['X-Sidecar-Token'] = token;
  }
  return headers;
}

export async function apiPost<TReq, TRes>(
  path: string,
  body: TReq,
  opts?: ApiRequestOptions,
): Promise<TRes> {
  const res = await fetch(path, {
    method: 'POST',
    headers: buildAuthJsonHeaders(),
    body: JSON.stringify(body),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });

  const text = await res.text();
  if (!res.ok) {
    throw toApiError(res, text);
  }

  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  return parsed as TRes;
}

async function apiPostBlob<TReq>(
  path: string,
  body: TReq,
  opts?: ApiRequestOptions,
): Promise<FileBlobResult> {
  const res = await fetch(path, {
    method: 'POST',
    headers: buildAuthJsonHeaders(),
    body: JSON.stringify(body),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });

  if (!res.ok) {
    const text = await res.text();
    throw toApiError(res, text);
  }

  const blob = await res.blob();
  const rawLen = res.headers.get('X-Blob-Byte-Length');
  const parsedLen = rawLen !== null && rawLen.trim() !== '' ? Number(rawLen) : Number.NaN;
  const byteLength = Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : blob.size;
  const rawMime = res.headers.get('Content-Type');
  const mimeType =
    (rawMime ? rawMime.split(';')[0]?.trim() : '') || blob.type || 'application/octet-stream';

  return { blob, byteLength, mimeType };
}

export function fetchFileBlob(
  req: FileBlobRequest,
  opts?: ApiRequestOptions,
): Promise<FileBlobResult> {
  return apiPostBlob<FileBlobRequest>('/api/review/file-blob', req, opts);
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export function revokeImageDiffUrls(diff: FileImageDiffState | undefined): void {
  if (!diff) return;
  if (diff.old.status === 'ok') {
    URL.revokeObjectURL(diff.old.objectUrl);
  }
  if (diff.new.status === 'ok') {
    URL.revokeObjectURL(diff.new.objectUrl);
  }
}

export async function fetchFileImageDiff(
  params: {
    repoRoot: string;
    branch?: string;
    conversationId?: string | null;
    baseSha: string | null;
    headRef?: string;
    includeUncommitted?: boolean;
    turnId?: string | null;
    turnMode?: TurnCompareMode;
    file: DiffFileSummary;
  },
  opts?: ApiRequestOptions,
): Promise<FileImageDiffState> {
  const { file, baseSha } = params;
  const hasBase = Boolean(baseSha && baseSha !== EMPTY_TREE_SHA);
  const shouldFetchOld = params.turnId
    ? file.status !== 'A'
    : file.status !== 'A' && file.status !== 'U' && hasBase;
  const shouldFetchNew = file.status !== 'D';

  type RawImageSideState =
    { status: 'raw_ok'; result: FileBlobResult } | Exclude<ImageSideState, { status: 'ok' }>;

  const fetchSide = async (side: FileBlobSide): Promise<RawImageSideState> => {
    const req: FileBlobRequest = {
      repoRoot: params.repoRoot,
      baseSha,
      filePath: file.path,
      status: file.status,
      side,
      ...(params.branch !== undefined ? { branch: params.branch } : {}),
      ...(file.worktreePath !== undefined ? { worktreePath: file.worktreePath } : {}),
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      ...(params.headRef !== undefined ? { headRef: params.headRef } : {}),
      ...(params.includeUncommitted !== undefined
        ? { includeUncommitted: params.includeUncommitted }
        : {}),
      ...(params.turnId !== undefined ? { turnId: params.turnId } : {}),
      ...(params.turnMode !== undefined ? { turnMode: params.turnMode } : {}),
      ...((file.status === 'R' || file.status === 'C') && file.oldPath !== undefined
        ? { oldPath: file.oldPath }
        : {}),
    };

    try {
      const result = await fetchFileBlob(req, opts);
      return { status: 'raw_ok', result };
    } catch (err) {
      if (isAbortError(err)) {
        throw err;
      }
      if (err instanceof ApiError) {
        if (err.status === 401) {
          throw err;
        }
        if (err.code === 'BLOB_MISSING' || err.status === 404) {
          return { status: 'missing' };
        }
        if (err.code === 'BLOB_EXPIRED' || err.status === 410) {
          return { status: 'expired', message: err.message };
        }
        if (err.code === 'BLOB_TOO_LARGE' || err.status === 413) {
          const byteLength =
            typeof err.details?.byteLength === 'number' ? err.details.byteLength : 0;
          const maxBytes = typeof err.details?.maxBytes === 'number' ? err.details.maxBytes : 0;
          return {
            status: 'too_large',
            byteLength,
            maxBytes,
            message: err.message,
          };
        }
        if (err.code === 'LFS_POINTER') {
          return { status: 'lfs_pointer', message: err.message };
        }
        if (err.code === 'UNSUPPORTED_IMAGE' || err.status === 415) {
          return { status: 'unsupported', message: err.message };
        }
        return { status: 'error', message: err.message };
      }
      return {
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const [oldRaw, newRaw] = await Promise.all([
    shouldFetchOld ? fetchSide('old') : Promise.resolve<RawImageSideState>({ status: 'missing' }),
    shouldFetchNew ? fetchSide('new') : Promise.resolve<RawImageSideState>({ status: 'missing' }),
  ]);

  if (opts?.signal?.aborted) {
    throw makeAbortError();
  }

  const createdUrls: string[] = [];
  const toSideState = (raw: RawImageSideState): ImageSideState => {
    if (raw.status !== 'raw_ok') return raw;
    const objectUrl = URL.createObjectURL(raw.result.blob);
    createdUrls.push(objectUrl);
    return {
      status: 'ok',
      objectUrl,
      byteLength: raw.result.byteLength,
      mimeType: raw.result.mimeType,
    };
  };

  try {
    return {
      old: toSideState(oldRaw),
      new: toSideState(newRaw),
    };
  } catch (err) {
    while (createdUrls.length > 0) {
      const url = createdUrls.pop();
      if (url) URL.revokeObjectURL(url);
    }
    throw err;
  }
}

export function fetchSnapshot(
  req: ReviewSnapshotRequest,
  opts?: ApiRequestOptions,
): Promise<ReviewSnapshotResponse> {
  return apiPost<ReviewSnapshotRequest, ReviewSnapshotResponse>('/api/review/snapshot', req, opts);
}

export function fetchTurnFiles(
  req: TurnFilesRequest,
  opts?: ApiRequestOptions,
): Promise<TurnFilesResponse> {
  return apiPost<TurnFilesRequest, TurnFilesResponse>('/api/review/turn-files', req, opts);
}

export function fetchFileDiffs(
  req: FileDiffsBatchRequest,
  opts?: ApiRequestOptions,
): Promise<FileDiffsBatchResponse> {
  return apiPost<FileDiffsBatchRequest, FileDiffsBatchResponse>(
    '/api/review/file-diffs',
    req,
    opts,
  );
}

export interface ReviewStreamHandlers {
  onSnapshot: (data: ReviewSnapshotDataResponse) => void;
  onUnchanged?: (etag: string) => void;
  onKeepalive?: () => void;
  onOpen?: () => void;
}

export async function openReviewStream(
  req: ReviewStreamRequest,
  handlers: ReviewStreamHandlers,
  opts?: ApiRequestOptions,
): Promise<void> {
  const token = memoryToken ?? readStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (token) {
    headers['X-Sidecar-Token'] = token;
  }

  const res = await fetch('/api/review/stream', {
    method: 'POST',
    headers,
    body: JSON.stringify(req),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });

  if (!res.ok) {
    const text = await res.text();
    let serverMessage: string | null = null;
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (
          parsed &&
          typeof parsed === 'object' &&
          'error' in parsed &&
          typeof (parsed as { error: unknown }).error === 'string'
        ) {
          serverMessage = (parsed as { error: string }).error;
        }
      } catch {
        serverMessage = null;
      }
    }
    throw new ApiError(res.status, serverMessage || res.statusText || `HTTP ${res.status}`);
  }

  handlers.onOpen?.();

  await readSseStream(res, {
    signal: opts?.signal,
    onKeepalive: handlers.onKeepalive,
    onEvent: (parsed) => {
      if (parsed.event === 'snapshot') {
        handlers.onSnapshot(JSON.parse(parsed.data) as ReviewSnapshotDataResponse);
      } else if (parsed.event === 'unchanged') {
        const payload = JSON.parse(parsed.data) as { etag?: string };
        if (typeof payload.etag === 'string') {
          handlers.onUnchanged?.(payload.etag);
        }
      } else if (parsed.event === 'error') {
        let message = 'Review stream error';
        try {
          const payload = JSON.parse(parsed.data) as { error?: string };
          if (typeof payload.error === 'string' && payload.error) {
            message = payload.error;
          }
        } catch {
          if (parsed.data) message = parsed.data;
        }
        throw new Error(message);
      }
    },
  });
}

export function fetchPlanArtifact(req: PlanArtifactRequest): Promise<PlanArtifactResponse> {
  return apiPost<PlanArtifactRequest, PlanArtifactResponse>('/api/review/plan-artifact', req);
}

export function setBaseRef(req: SetBaseRefRequest): Promise<SetBaseRefResponse> {
  return apiPost<SetBaseRefRequest, SetBaseRefResponse>('/api/review/base-ref', req);
}

export function setFileViewed(req: SetFileViewedRequest): Promise<SetFileViewedResponse> {
  return apiPost<SetFileViewedRequest, SetFileViewedResponse>('/api/review/viewed', req);
}

export function addComment(req: AddCommentRequest): Promise<AddCommentResponse> {
  return apiPost<AddCommentRequest, AddCommentResponse>('/api/review/comments/add', req);
}

export function updateComment(req: UpdateCommentRequest): Promise<UpdateCommentResponse> {
  return apiPost<UpdateCommentRequest, UpdateCommentResponse>('/api/review/comments/update', req);
}

export function deleteComment(req: DeleteCommentRequest): Promise<DeleteCommentResponse> {
  return apiPost<DeleteCommentRequest, DeleteCommentResponse>('/api/review/comments/delete', req);
}

export function triageComment(req: TriageCommentRequest): Promise<TriageCommentResponse> {
  return apiPost<TriageCommentRequest, TriageCommentResponse>('/api/review/comments/triage', req);
}

export function bulkTriageComments(req: BulkTriageRequest): Promise<BulkTriageResponse> {
  return apiPost<BulkTriageRequest, BulkTriageResponse>('/api/review/comments/triage-bulk', req);
}

export function fetchContextFile(
  req: ContextFileRequest,
  opts?: ApiRequestOptions,
): Promise<ContextFileResponse> {
  return apiPost<ContextFileRequest, ContextFileResponse>('/api/review/context-file', req, opts);
}

export function fetchModels(
  req: { refresh?: boolean } = {},
  opts?: ApiRequestOptions,
): Promise<ModelsResponse> {
  return apiPost<{ refresh?: boolean }, ModelsResponse>('/api/review/models', req, opts);
}

export function fetchPreferences(opts?: ApiRequestOptions): Promise<ReviewPreferences> {
  return apiPost<Record<string, never>, ReviewPreferences>('/api/review/preferences', {}, opts);
}

export function updatePreferences(
  req: UpdatePreferencesRequest,
  opts?: ApiRequestOptions,
): Promise<ReviewPreferences> {
  return apiPost<UpdatePreferencesRequest, ReviewPreferences>(
    '/api/review/preferences/update',
    req,
    opts,
  );
}

export function sendReviewRound(req: SendReviewRoundRequest): Promise<SendReviewRoundResponse> {
  return apiPost<SendReviewRoundRequest, SendReviewRoundResponse>('/api/review/rounds/send', req);
}

export function updateReviewRound(
  req: UpdateReviewRoundRequest,
): Promise<UpdateReviewRoundResponse> {
  return apiPost<UpdateReviewRoundRequest, UpdateReviewRoundResponse>(
    '/api/review/rounds/update',
    req,
  );
}
