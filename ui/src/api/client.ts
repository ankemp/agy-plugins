import type {
  AddCommentRequest,
  AddCommentResponse,
  DeleteCommentRequest,
  DeleteCommentResponse,
  FileDiffRequest,
  FileDiffResponse,
  PlanArtifactRequest,
  PlanArtifactResponse,
  ReviewSnapshotRequest,
  ReviewSnapshotResponse,
  SendReviewRoundRequest,
  SendReviewRoundResponse,
  SetBaseRefRequest,
  SetBaseRefResponse,
  SetFileViewedRequest,
  SetFileViewedResponse,
  UpdateCommentRequest,
  UpdateCommentResponse,
  UpdateReviewRoundRequest,
  UpdateReviewRoundResponse,
} from './types';

const TOKEN_STORAGE_KEY = 'agy_review_token';

let memoryToken: string | null = null;

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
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

export async function apiPost<TReq, TRes>(
  path: string,
  body: TReq,
  opts?: ApiRequestOptions,
): Promise<TRes> {
  const token = memoryToken ?? readStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['X-Sidecar-Token'] = token;
  }

  const res = await fetch(path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const serverMessage =
      parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : null;
    throw new ApiError(
      res.status,
      serverMessage || res.statusText || `HTTP ${res.status}`,
    );
  }

  return parsed as TRes;
}

export function fetchSnapshot(
  req: ReviewSnapshotRequest,
  opts?: ApiRequestOptions,
): Promise<ReviewSnapshotResponse> {
  return apiPost<ReviewSnapshotRequest, ReviewSnapshotResponse>(
    '/api/review/snapshot',
    req,
    opts,
  );
}

export function fetchFileDiff(
  req: FileDiffRequest,
  opts?: ApiRequestOptions,
): Promise<FileDiffResponse> {
  return apiPost<FileDiffRequest, FileDiffResponse>(
    '/api/review/file-diff',
    req,
    opts,
  );
}

export function fetchPlanArtifact(
  req: PlanArtifactRequest,
): Promise<PlanArtifactResponse> {
  return apiPost<PlanArtifactRequest, PlanArtifactResponse>(
    '/api/review/plan-artifact',
    req,
  );
}

export function setBaseRef(
  req: SetBaseRefRequest,
): Promise<SetBaseRefResponse> {
  return apiPost<SetBaseRefRequest, SetBaseRefResponse>(
    '/api/review/base-ref',
    req,
  );
}

export function setFileViewed(
  req: SetFileViewedRequest,
): Promise<SetFileViewedResponse> {
  return apiPost<SetFileViewedRequest, SetFileViewedResponse>(
    '/api/review/viewed',
    req,
  );
}

export function addComment(
  req: AddCommentRequest,
): Promise<AddCommentResponse> {
  return apiPost<AddCommentRequest, AddCommentResponse>(
    '/api/review/comments/add',
    req,
  );
}

export function updateComment(
  req: UpdateCommentRequest,
): Promise<UpdateCommentResponse> {
  return apiPost<UpdateCommentRequest, UpdateCommentResponse>(
    '/api/review/comments/update',
    req,
  );
}

export function deleteComment(
  req: DeleteCommentRequest,
): Promise<DeleteCommentResponse> {
  return apiPost<DeleteCommentRequest, DeleteCommentResponse>(
    '/api/review/comments/delete',
    req,
  );
}

export function sendReviewRound(
  req: SendReviewRoundRequest,
): Promise<SendReviewRoundResponse> {
  return apiPost<SendReviewRoundRequest, SendReviewRoundResponse>(
    '/api/review/rounds/send',
    req,
  );
}

export function updateReviewRound(
  req: UpdateReviewRoundRequest,
): Promise<UpdateReviewRoundResponse> {
  return apiPost<UpdateReviewRoundRequest, UpdateReviewRoundResponse>(
    '/api/review/rounds/update',
    req,
  );
}
