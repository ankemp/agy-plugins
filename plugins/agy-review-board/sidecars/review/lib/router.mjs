import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isWithinRoot, writeJsonAtomic } from '@agy/plugin-utils';
import { MIME_TYPES, getMimeType, initSseStream } from '@agy/sidecar-server';

import {
  isActiveUnresolvedComment,
  isProposedComment,
  isTopLevelComment,
} from '../shared/comment-rules.mjs';
import { MAX_CONTEXT_FILE_BYTES, hasBinaryBytes } from './anchor-extract.mjs';
import { lruGet, lruSet } from './lru.mjs';
import {
  DEFAULT_MODEL_TIERS,
  VALID_DISPATCH_TARGETS,
  cloneDefaultPreferences,
  createPreferencesStore,
  normalizeModelId,
  validatePreferencesPatch,
} from './preferences.mjs';
import { createTurnStore, getBranchStateDir } from './turns.mjs';
import { createChangeHub } from './watcher.mjs';

const ALLOWED_PLAN_ARTIFACTS = new Set([
  'implementation_plan.md',
  'design_spec.md',
  'walkthrough.md',
]);
const ALLOWED_SEND_MODES = new Set(['quick-fix', 'plan', 'copy']);
const ALLOWED_ROUND_ACTIONS = new Set(['close', 'reclassify']);
const ALLOWED_RECLASSIFY_KINDS = new Set(['one-off', 'plan']);
const MAX_STATIC_ASSET_BYTES = 10 * 1024 * 1024;
const MIN_STATIC_GZIP_BYTES = 1024;
const MAX_BATCH_FILE_DIFFS = 30;
const MAX_CONTEXT_FILE_PROBE_CONCURRENCY = 8;
const MAX_GIT_LAYER_CACHE_ENTRIES = 32;
const COMPRESSIBLE_MIME_RE =
  /^(?:text\/|application\/javascript|application\/json|image\/svg\+xml)/i;

const INACTIVE_SWARM_STATE = {
  active: false,
  signature: 'none',
  snapshot: null,
  summary: null,
  provenance: { baseSha: null, landed: [] },
};

const PREVIEWABLE_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.ico',
  '.svg',
]);

const LFS_POINTER_PREFIX_LF = 'version https://git-lfs.github.com/spec/v1\n';
const LFS_POINTER_PREFIX_CRLF = 'version https://git-lfs.github.com/spec/v1\r\n';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SVG_START_RE = /^<svg(?=[\s>/])/i;

/**
 * Detects whether a raw blob buffer is a Git LFS pointer file.
 *
 * @param {Buffer} buffer
 * @returns {boolean}
 */
export function isGitLfsPointer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 1024) {
    return false;
  }
  const text = buffer.toString('utf8');
  const hasPrefix =
    text.startsWith(LFS_POINTER_PREFIX_LF) || text.startsWith(LFS_POINTER_PREFIX_CRLF);
  if (!hasPrefix) {
    return false;
  }
  return text.includes('\noid sha256:');
}

function stripSvgPreamble(text) {
  let s = text.startsWith('\uFEFF') ? text.slice(1) : text;
  while (s.length > 0) {
    s = s.trimStart();
    if (s.startsWith('<?xml')) {
      const end = s.indexOf('?>');
      if (end === -1) return '';
      s = s.slice(end + 2);
      continue;
    }
    if (s.startsWith('<!--')) {
      const end = s.indexOf('-->');
      if (end === -1) return '';
      s = s.slice(end + 3);
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(s)) {
      const firstGt = s.indexOf('>');
      if (firstGt === -1) return '';
      const openBracket = s.indexOf('[');
      if (openBracket !== -1 && openBracket < firstGt) {
        const subsetEnd = s.indexOf(']>', openBracket + 1);
        if (subsetEnd === -1) return '';
        s = s.slice(subsetEnd + 2);
        continue;
      }
      s = s.slice(firstGt + 1);
      continue;
    }
    break;
  }
  return s;
}

/**
 * Sniffs the image MIME type from raw magic bytes (or SVG structure for `.svg`
 * files only). Enforces strict isolation between SVG and raster extensions.
 *
 * @param {Buffer} buffer
 * @param {string} filePath
 * @returns {string | null}
 */
export function sniffImageMime(buffer, filePath) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
  }
  const ext = typeof filePath === 'string' ? path.extname(filePath).toLowerCase() : '';
  if (ext === '.svg') {
    if (buffer.includes(0)) {
      return null;
    }
    const stripped = stripSvgPreamble(buffer.toString('utf8'));
    return SVG_START_RE.test(stripped) ? 'image/svg+xml' : null;
  }

  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6) {
    const gifSig = buffer.toString('ascii', 0, 6);
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return 'image/bmp';
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    (buffer[2] === 0x01 || buffer[2] === 0x02) &&
    buffer[3] === 0x00
  ) {
    return 'image/x-icon';
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp') {
    const boxSize = buffer.readUInt32BE(0);
    if (boxSize >= 12) {
      const majorBrand = buffer.toString('ascii', 8, 12);
      if (majorBrand === 'avif' || majorBrand === 'avis') {
        return 'image/avif';
      }
      const boxEnd = Math.min(boxSize, buffer.length);
      for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
        const brand = buffer.toString('ascii', offset, offset + 4);
        if (brand === 'avif' || brand === 'avis') {
          return 'image/avif';
        }
      }
    }
  }
  return null;
}

export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {Record<string, unknown> | null} [details]
   */
  constructor(status, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }
}

function jsonResponse(status, payload, headers) {
  const resp = {
    status,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  };
  if (headers) {
    resp.headers = headers;
  }
  return resp;
}

function sha256Hex(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function isCompressibleMime(contentType) {
  return typeof contentType === 'string' && COMPRESSIBLE_MIME_RE.test(contentType);
}

function readBoundedBuffer(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new HttpError(413, 'Static asset exceeds size limit');
  }
  const body = fs.readFileSync(filePath);
  if (body.length > maxBytes) {
    throw new HttpError(413, 'Static asset exceeds size limit');
  }
  return body;
}

function makeStaticHandler(
  filePath,
  contentType,
  cacheControl,
  preloadedBody = null,
  gzipBody = null,
) {
  if (preloadedBody !== null) {
    const desc = {
      status: 200,
      contentType,
      headers: { 'Cache-Control': cacheControl },
      body: preloadedBody,
    };
    if (gzipBody) {
      desc.gzipBody = gzipBody;
    }
    return () => desc;
  }
  return () => ({
    status: 200,
    contentType,
    headers: { 'Cache-Control': cacheControl },
    body: readBoundedBuffer(filePath, MAX_STATIC_ASSET_BYTES),
  });
}

function createDistAssetManager(staticRoutes, distDir, tryRealpathFn) {
  let lastStatKey = null;
  let uiBuildId = null;
  let registeredKeys = new Set();

  function refreshIfChanged() {
    if (!distDir || typeof distDir !== 'string') return;
    const realDistDir = tryRealpathFn(distDir);
    if (!realDistDir) return;

    const indexPath = path.join(realDistDir, 'index.html');
    let indexStat;
    try {
      indexStat = fs.statSync(indexPath, { bigint: true });
    } catch {
      // Keep last valid snapshot and uiBuildId intact during mid-build ENOENT/unreadable window.
      return;
    }
    if (!indexStat.isFile()) return;

    const statKey = `${indexStat.mtimeNs}:${indexStat.size}:${indexStat.ino}`;
    if (statKey === lastStatKey) return;

    let indexBody;
    try {
      indexBody = readBoundedBuffer(indexPath, MAX_STATIC_ASSET_BYTES);
    } catch {
      return;
    }

    const nextUiBuildId = crypto.createHash('sha256').update(indexBody).digest('hex').slice(0, 12);
    const nextEntries = new Map();
    const indexContentType = 'text/html; charset=utf-8';
    const indexGzip = indexBody.length >= MIN_STATIC_GZIP_BYTES ? zlib.gzipSync(indexBody) : null;
    const indexHandler = makeStaticHandler(
      indexPath,
      indexContentType,
      'no-store',
      indexBody,
      indexGzip,
    );
    nextEntries.set('/review', indexHandler);
    nextEntries.set('/review/', indexHandler);

    function walk(currentDir) {
      let entries;
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        const realFullPath = tryRealpathFn(fullPath);
        if (!realFullPath || !isWithinRoot(realFullPath, realDistDir)) continue;

        let stat;
        try {
          stat = fs.statSync(realFullPath);
        } catch {
          continue;
        }

        if (stat.isDirectory()) {
          walk(realFullPath);
          continue;
        }
        if (!stat.isFile()) continue;

        const ext = path.extname(realFullPath).toLowerCase();
        if (!Object.hasOwn(MIME_TYPES, ext)) continue;
        if (stat.size > MAX_STATIC_ASSET_BYTES) continue;

        const relPosix = path.relative(realDistDir, realFullPath).split(path.sep).join('/');
        if (relPosix === 'index.html') continue;

        let body;
        try {
          body = readBoundedBuffer(realFullPath, MAX_STATIC_ASSET_BYTES);
        } catch {
          continue;
        }

        const contentType = getMimeType(realFullPath);
        const gzipBody =
          body.length >= MIN_STATIC_GZIP_BYTES && isCompressibleMime(contentType)
            ? zlib.gzipSync(body)
            : null;
        const isHashedAsset = relPosix.startsWith('assets/');
        const cacheControl = isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-store';
        nextEntries.set(
          `/review/${relPosix}`,
          makeStaticHandler(realFullPath, contentType, cacheControl, body, gzipBody),
        );
      }
    }

    walk(realDistDir);

    for (const key of registeredKeys) {
      staticRoutes.delete(key);
    }
    for (const [key, handler] of nextEntries) {
      staticRoutes.set(key, handler);
    }
    registeredKeys = new Set(nextEntries.keys());
    lastStatKey = statKey;
    uiBuildId = nextUiBuildId;
  }

  refreshIfChanged();

  return {
    refreshIfChanged,
    getUiBuildId: () => uiBuildId,
  };
}

function normalizeOptionalConversationId(env, rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return null;
  }
  if (typeof rawValue !== 'string' || !env.isValidConversationId(rawValue)) {
    throw new HttpError(400, 'Invalid conversationId');
  }
  return rawValue;
}

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new HttpError(400, `${fieldName} is required`);
  }
  return value.trim();
}

function getNonDiffCommentedPaths(diffFiles, comments) {
  const diffPathSet = new Set();
  if (Array.isArray(diffFiles)) {
    for (const f of diffFiles) {
      if (f && typeof f.path === 'string' && f.path.length > 0) {
        diffPathSet.add(f.path);
      }
    }
  }
  const unique = new Set();
  if (Array.isArray(comments)) {
    for (const c of comments) {
      if (!c || !isTopLevelComment(c) || typeof c.filePath !== 'string') continue;
      const fp = c.filePath.trim();
      if (fp.length === 0 || diffPathSet.has(fp)) continue;
      unique.add(fp);
    }
  }
  return [...unique].sort();
}

function computeNonDiffCommentedPathsKey(diffFiles, comments) {
  return JSON.stringify(getNonDiffCommentedPaths(diffFiles, comments));
}

export function errorToResponse(err) {
  if (err instanceof HttpError) {
    return jsonResponse(
      err.status,
      err.details ? { error: err.message, ...err.details } : { error: err.message },
    );
  }
  if (typeof err?.status === 'number') {
    return jsonResponse(err.status, { error: err.message || 'Internal server error' });
  }
  if (err && err.code === 'EACCES_PATH') {
    return jsonResponse(403, { error: err.message || 'Path access denied' });
  }
  if (err && err.code === 'OPEN_ROUND_EXISTS') {
    return jsonResponse(409, {
      error: err.message || 'An open review round already exists for this conversation',
      code: 'OPEN_ROUND_EXISTS',
    });
  }
  if (
    err &&
    (err.code === 'INVALID_REF' ||
      err.code === 'EINVAL' ||
      err.code === 'INVALID_ROUND_COMMENTS' ||
      err.code === 'INVALID_TRIAGE_ACTION' ||
      err.code === 'FORBIDDEN_TRIAGE_MUTATION' ||
      err.code === 'INVALID_COMMENT_TARGET' ||
      err.code === 'INVALID_PREFERENCE')
  ) {
    return jsonResponse(400, { error: err.message || 'Invalid request', code: err.code });
  }
  if (err && err.code === 'ENOENT') {
    return jsonResponse(404, { error: err.message || 'Resource not found' });
  }
  return jsonResponse(500, { error: err?.message || 'Internal server error' });
}

function findWaveForMember(threads, memberName) {
  if (!Array.isArray(threads)) return null;
  for (const thread of threads) {
    if (thread && Array.isArray(thread.tasks) && thread.tasks.includes(memberName)) {
      return typeof thread.id === 'string' ? thread.id : null;
    }
  }
  return null;
}

const ALLOWED_FILE_STATUSES = new Set(['A', 'M', 'D', 'R', 'C', 'U']);
const MAX_CONVERSATION_CONTEXTS = 20;
const MAX_WORKTREE_CACHE_ENTRIES = 32;
const MAX_WORKTREE_CHANGES_CACHE_ENTRIES = 64;
const MAX_PROVENANCE_CACHE_ENTRIES = 64;

function createAbortError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

async function mapWithConcurrency(items, limit, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx;
        nextIdx += 1;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

function coalesceInFlight(map, key, fn, callerSignal) {
  if (callerSignal?.aborted) {
    return Promise.reject(createAbortError());
  }

  let entry = map.get(key);
  if (!entry) {
    const sharedController = new AbortController();
    const currentEntry = {
      promise: null,
      callers: 0,
      sharedController,
    };
    const basePromise = Promise.resolve().then(() => fn(sharedController.signal));
    currentEntry.promise = basePromise;
    basePromise
      .finally(() => {
        if (map.get(key) === currentEntry) {
          map.delete(key);
        }
      })
      .catch(() => {});
    entry = currentEntry;
    map.set(key, entry);
  }

  entry.callers += 1;
  if (!callerSignal) {
    return entry.promise.finally(() => {
      entry.callers = Math.max(0, entry.callers - 1);
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.callers = Math.max(0, entry.callers - 1);
      if (entry.callers === 0) {
        if (map.get(key) === entry) {
          map.delete(key);
        }
        entry.sharedController.abort();
      }
      reject(createAbortError());
    };

    callerSignal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener('abort', onAbort);
        entry.callers = Math.max(0, entry.callers - 1);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener('abort', onAbort);
        entry.callers = Math.max(0, entry.callers - 1);
        reject(err);
      },
    );
  });
}

/**
 * Creates framework-agnostic static, authenticated POST API, and SSE stream route descriptors.
 *
 * @param {{
 *   env: typeof import('./env.mjs'),
 *   git: typeof import('./git.mjs'),
 *   swarm: ReturnType<typeof import('./swarm.mjs').createSwarmWatcher>,
 *   state: ReturnType<typeof import('./state.mjs').createStateStore>,
 *   agent: { sendReviewMessage: Function, listModels?: Function, startReviewConversation?: Function },
 *   getPort: () => number,
 *   uiToken?: string,
 *   launcherDir?: string,
 *   distDir?: string,
 *   dataDir?: string | null,
 *   preferences?: ReturnType<typeof createPreferencesStore> | null,
 *   changeHub?: ReturnType<typeof import('./watcher.mjs').createChangeHub> | null,
 *   sseKeepaliveMs?: number,
 * }} deps
 */
export function createReviewRouter({
  env,
  git,
  swarm,
  state,
  agent,
  getPort,
  uiToken = '',
  launcherDir,
  distDir,
  dataDir = null,
  preferences = dataDir ? createPreferencesStore(dataDir) : null,
  changeHub = null,
  sseKeepaliveMs = 20_000,
}) {
  const staticRoutes = new Map();
  const postRoutes = new Map();
  const streamRoutes = new Map();
  const ownsChangeHub = !changeHub;
  const hub = changeHub ?? createChangeHub();
  const activeStreamCleanups = new Set();

  // Register static launcher files only if they exist (disk-backed).
  if (launcherDir && typeof launcherDir === 'string') {
    const launcherEntries = [
      { route: '/', file: 'index.html', contentType: 'text/html; charset=utf-8' },
      { route: '/launcher.css', file: 'launcher.css', contentType: 'text/css; charset=utf-8' },
      {
        route: '/sidecar-ui.js',
        file: 'sidecar-ui.js',
        contentType: 'application/javascript; charset=utf-8',
      },
      {
        route: '/launcher.js',
        file: 'launcher.js',
        contentType: 'application/javascript; charset=utf-8',
      },
    ];
    for (const item of launcherEntries) {
      const fullPath = path.join(launcherDir, item.file);
      try {
        if (fs.statSync(fullPath).isFile()) {
          staticRoutes.set(item.route, makeStaticHandler(fullPath, item.contentType, 'no-store'));
        }
      } catch {
        // Skip missing launcher asset cleanly.
      }
    }
  }

  // Register built /review assets with mtime-checked live reload (snapshotted + pre-gzipped).
  const distManager = createDistAssetManager(staticRoutes, distDir, env.tryRealpath);

  function resolveStaticRoute(pathname) {
    if (pathname === '/review' || pathname.startsWith('/review/')) {
      distManager.refreshIfChanged();
    }
    return staticRoutes.get(pathname);
  }

  // Cache appDataDir once at router initialization.
  const cachedAppDataDir =
    typeof env.resolveAppDataDir === 'function' ? env.resolveAppDataDir() : null;
  const turnStore =
    typeof dataDir === 'string' && dataDir.length > 0 ? createTurnStore(dataDir) : null;
  const inFlight = new Map();
  const worktreeCache = new Map();
  const worktreeChangesCache = new Map();
  const syncedProvenanceSig = new Map();
  const baseRefCache = new Map();
  const diffSummaryCache = new Map();
  const repoEpoch = new Map();
  const worktreeEpoch = new Map();

  function evictRepoGitCaches(repoRoot) {
    const prefix = `${repoRoot}\0`;
    for (const key of baseRefCache.keys()) {
      if (key.startsWith(prefix)) baseRefCache.delete(key);
    }
    for (const key of diffSummaryCache.keys()) {
      if (key.startsWith(prefix)) diffSummaryCache.delete(key);
    }
    for (const key of worktreeChangesCache.keys()) {
      if (key.startsWith(prefix)) worktreeChangesCache.delete(key);
    }
  }

  function evictWorktreeChangesCache(worktreePath) {
    if (!worktreePath) return;
    const needle = `\0${worktreePath}\0`;
    for (const key of worktreeChangesCache.keys()) {
      if (key.includes(needle)) worktreeChangesCache.delete(key);
    }
  }

  const unsubInvalidation = hub.onRepoInvalidated((repoRoot) => {
    repoEpoch.set(repoRoot, (repoEpoch.get(repoRoot) ?? 0) + 1);
    evictRepoGitCaches(repoRoot);
  });

  const unsubWorktreeInvalidation =
    typeof hub.onWorktreeInvalidated === 'function'
      ? hub.onWorktreeInvalidated((_repoRoot, worktreePath) => {
          if (!worktreePath) return;
          worktreeEpoch.set(worktreePath, (worktreeEpoch.get(worktreePath) ?? 0) + 1);
          evictWorktreeChangesCache(worktreePath);
        })
      : () => {};

  async function resolveBaseRefCached(repoRoot, branch, headSha, opts, useGitCache) {
    if (!useGitCache || !hub.hasActiveWatch(repoRoot)) {
      return git.resolveBaseRef(repoRoot, opts);
    }
    const includeAvailableRefs = opts.includeAvailableRefs !== false;
    const cacheKey = `${repoRoot}\0${branch}\0${headSha ?? ''}\0${opts.overrideBaseRef ?? ''}\0${opts.recordedBaseSha ?? ''}\0${includeAvailableRefs ? 1 : 0}`;
    const cached = lruGet(baseRefCache, cacheKey);
    if (cached !== undefined) return cached;

    const epochBefore = repoEpoch.get(repoRoot) ?? 0;
    const result = await git.resolveBaseRef(repoRoot, opts);
    if (
      !opts.signal?.aborted &&
      (repoEpoch.get(repoRoot) ?? 0) === epochBefore &&
      hub.hasActiveWatch(repoRoot)
    ) {
      lruSet(baseRefCache, cacheKey, result, MAX_GIT_LAYER_CACHE_ENTRIES);
    }
    return result;
  }

  async function getBranchDiffSummaryCached(repoRoot, branch, headSha, baseSha, opts, useGitCache) {
    if (!useGitCache || !hub.hasActiveWatch(repoRoot)) {
      return git.getBranchDiffSummary(repoRoot, baseSha, 'HEAD', opts);
    }
    const includeNumstat = opts.includeNumstat !== false;
    const skipContentHash = Boolean(opts.skipContentHash);
    const cacheKey = `${repoRoot}\0${branch}\0${headSha ?? ''}\0${baseSha ?? ''}\0${includeNumstat ? 1 : 0}\0${skipContentHash ? 1 : 0}`;
    const cached = lruGet(diffSummaryCache, cacheKey);
    if (cached !== undefined) return cached;

    const epochBefore = repoEpoch.get(repoRoot) ?? 0;
    const result = await git.getBranchDiffSummary(repoRoot, baseSha, 'HEAD', opts);
    if ((repoEpoch.get(repoRoot) ?? 0) === epochBefore && hub.hasActiveWatch(repoRoot)) {
      lruSet(diffSummaryCache, cacheKey, result, MAX_GIT_LAYER_CACHE_ENTRIES);
    }
    return result;
  }

  function resolveReviewDir(activeRepo) {
    if (!dataDir || !activeRepo?.repoRoot || !activeRepo?.branch) return null;
    const { repoHash, branchSlug } = env.normalizeRepoKey(activeRepo.repoRoot, activeRepo.branch);
    return path.join(dataDir, 'reviews', repoHash, branchSlug);
  }

  function resolveStateDir(activeRepo) {
    if (!dataDir || !activeRepo?.repoRoot || !activeRepo?.branch) return null;
    return getBranchStateDir(dataDir, activeRepo.repoRoot, activeRepo.branch);
  }

  function summarizeTurns(turns) {
    if (!Array.isArray(turns) || turns.length === 0) return [];
    return turns.map((t) => ({
      turnId: t.turnId,
      index: t.index,
      conversationId: t.conversationId,
      prompt: typeof t.prompt === 'string' ? t.prompt : '',
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      terminationReason: t.terminationReason ?? null,
      roundId: t.roundId ?? null,
      changedFileCount:
        typeof t.changedFileCount === 'number'
          ? t.changedFileCount
          : Array.isArray(t.files)
            ? t.files.length
            : 0,
      hasImages:
        typeof t.hasImages === 'boolean'
          ? t.hasImages
          : Array.isArray(t.files)
            ? t.files.some((f) => Boolean(f?.isImage))
            : false,
    }));
  }

  function hasTurnId(data) {
    return typeof data?.turnId === 'string' && data.turnId.trim().length > 0;
  }

  async function resolveTurnContext(
    realRepoRoot,
    data,
    { modeField = 'turnMode', requireMode = false } = {},
  ) {
    if (!turnStore) {
      throw new HttpError(404, 'Turn history store is not configured');
    }
    const turnId = requireNonEmptyString(data.turnId, 'turnId');
    const rawMode = data[modeField];
    let mode;
    if (rawMode === undefined || rawMode === null || rawMode === '') {
      if (requireMode) {
        throw new HttpError(400, `${modeField} must be 'turn' or 'since'`);
      }
      mode = 'turn';
    } else if (rawMode === 'turn' || rawMode === 'since') {
      mode = rawMode;
    } else {
      throw new HttpError(400, `${modeField} must be 'turn' or 'since'`);
    }

    let branch = null;
    if (typeof data.branch === 'string' && data.branch.trim().length > 0) {
      branch = data.branch.trim();
    } else {
      const detected = await git.detectGitRoots([realRepoRoot]);
      const active = detected.find((r) => r.repoRoot === realRepoRoot) ?? detected[0] ?? null;
      branch = active?.branch ?? null;
    }
    if (!branch) {
      throw new HttpError(404, 'Unable to resolve active branch for repository');
    }

    const turn = turnStore.loadTurnById(realRepoRoot, branch, turnId);
    if (!turn) {
      throw new HttpError(404, `Turn not found: ${turnId}`);
    }

    const beforeState = mode === 'since' ? turn.afterState : turn.beforeState;
    const afterState = mode === 'since' ? null : turn.afterState;
    return { turn, branch, mode, beforeState, afterState };
  }

  function resolveBrainDir(conversationId) {
    if (!cachedAppDataDir || !conversationId) return null;
    return path.join(cachedAppDataDir, 'brain', conversationId);
  }

  // Track workspace roots registered via POST /api/context.
  const workspacesByConv = new Map();
  let lastContextKey = '__default__';
  const contextPath =
    typeof dataDir === 'string' && dataDir.length > 0 ? path.join(dataDir, 'context.json') : null;

  function hydrateContext() {
    if (!contextPath) return;
    try {
      const raw = fs.readFileSync(contextPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      if (typeof parsed.lastContextKey === 'string' && parsed.lastContextKey.length > 0) {
        lastContextKey = parsed.lastContextKey;
      }
      if (parsed.workspacesByConv && typeof parsed.workspacesByConv === 'object') {
        for (const [key, entry] of Object.entries(parsed.workspacesByConv)) {
          const roots = Array.isArray(entry?.workspaceRoots)
            ? entry.workspaceRoots.filter((r) => typeof r === 'string' && r.length > 0)
            : [];
          if (roots.length > 0) {
            lruSet(workspacesByConv, key, { workspaceRoots: roots }, MAX_CONVERSATION_CONTEXTS);
          }
        }
      }
    } catch {
      // Missing or invalid context.json is ignored cleanly.
    }
  }

  function persistContext() {
    if (!contextPath) return;
    const serialized = {
      lastContextKey,
      workspacesByConv: Object.fromEntries(workspacesByConv.entries()),
    };
    writeJsonAtomic(contextPath, serialized);
  }

  hydrateContext();

  function contextKeyOf(conversationId) {
    return conversationId ?? '__default__';
  }

  function getRegisteredWorkspaceRoots(conversationId = null) {
    const roots = new Set();
    const activeKey = conversationId ? contextKeyOf(conversationId) : null;
    if (activeKey && workspacesByConv.has(activeKey)) {
      for (const root of workspacesByConv.get(activeKey).workspaceRoots) {
        roots.add(root);
      }
    }
    for (const [key, entry] of workspacesByConv.entries()) {
      if (key === activeKey) continue;
      for (const root of entry.workspaceRoots) {
        roots.add(root);
      }
    }
    return [...roots];
  }

  function getCandidateWorkspaceRoots(conversationId) {
    const key = contextKeyOf(conversationId);
    if (workspacesByConv.has(key)) {
      return workspacesByConv.get(key).workspaceRoots;
    }
    if (workspacesByConv.has(lastContextKey)) {
      return workspacesByConv.get(lastContextKey).workspaceRoots;
    }
    return getRegisteredWorkspaceRoots(conversationId);
  }

  function makeGuard(conversationId, worktreeRoots = [], workspaceRoots = null) {
    return env.createPathGuard({
      workspaceRoots: workspaceRoots ?? getRegisteredWorkspaceRoots(conversationId),
      appDataDir: cachedAppDataDir,
      conversationId,
      worktreeRoots,
    });
  }

  function assertRegisteredRepo(repoRoot, conversationId = null) {
    const raw = requireNonEmptyString(repoRoot, 'repoRoot');
    if (!path.isAbsolute(raw)) {
      throw new HttpError(400, 'repoRoot must be an absolute path');
    }
    if (conversationId) {
      const activeEntry = workspacesByConv.get(contextKeyOf(conversationId));
      if (activeEntry?.workspaceRoots?.length > 0) {
        try {
          return makeGuard(conversationId, [], activeEntry.workspaceRoots).assertAllowedPath(
            raw,
            'workspace',
          );
        } catch (err) {
          if (!err || err.code !== 'EACCES_PATH') throw err;
        }
      }
    }
    const guard = makeGuard(conversationId);
    return guard.assertAllowedPath(raw, 'workspace');
  }

  async function resolveReposAndActive(conversationId, requestedRepoRoot) {
    const candidates = getCandidateWorkspaceRoots(conversationId);
    const repos = candidates.length > 0 ? await git.detectGitRoots(candidates) : [];

    if (requestedRepoRoot !== undefined && requestedRepoRoot !== null && requestedRepoRoot !== '') {
      const realReq = assertRegisteredRepo(requestedRepoRoot, conversationId);
      const match = repos.find((r) => r.repoRoot === realReq);
      if (match) {
        return { repos, activeRepo: match };
      }
      const detected = await git.detectGitRoots([realReq]);
      const activeRepo = detected[0] ?? null;
      const mergedRepos =
        activeRepo && !repos.some((r) => r.repoRoot === activeRepo.repoRoot)
          ? [...repos, activeRepo]
          : repos;
      return { repos: mergedRepos, activeRepo };
    }

    return { repos, activeRepo: repos[0] ?? null };
  }

  function readSwarmSafe(conversationId) {
    if (!conversationId) return INACTIVE_SWARM_STATE;
    return swarm.readSwarmState(conversationId);
  }

  function resolveOpenReviewRound(conversationId, repoRoot, branch, branchState) {
    if (!branchState) return null;
    const { repoHash, branchSlug } = env.normalizeRepoKey(repoRoot, branch);
    const openEntry = conversationId ? state.getOpenRoundForConversation(conversationId) : null;
    if (openEntry && openEntry.repoHash === repoHash && openEntry.branchSlug === branchSlug) {
      const matched = branchState.rounds.find(
        (r) =>
          r.roundId === openEntry.roundId && (r.status === 'open' || r.status === 'awaiting_reply'),
      );
      if (matched) return matched;
    }
    return (
      branchState.rounds.find((r) => r.status === 'open' || r.status === 'awaiting_reply') ?? null
    );
  }

  async function listVerifiedWorktreesCached(repoRoot) {
    const gitPath = path.join(repoRoot, '.git');
    let gitStat;
    try {
      gitStat = fs.lstatSync(gitPath, { bigint: true });
    } catch {
      return git.listVerifiedWorktrees(repoRoot);
    }
    if (!gitStat.isDirectory()) {
      return git.listVerifiedWorktrees(repoRoot);
    }

    let statKey;
    const worktreesDir = path.join(gitPath, 'worktrees');
    try {
      const wtStat = fs.statSync(worktreesDir, { bigint: true });
      statKey = `wt:${wtStat.mtimeNs}:${wtStat.ino}`;
    } catch {
      statKey = `git:${gitStat.mtimeNs}:${gitStat.ino}`;
    }

    const cached = worktreeCache.get(repoRoot);
    if (cached && cached.statKey === statKey) {
      return cached.list;
    }

    const list = await git.listVerifiedWorktrees(repoRoot);
    lruSet(worktreeCache, repoRoot, { statKey, list }, MAX_WORKTREE_CACHE_ENTRIES);
    return list;
  }

  async function syncSwarmProvenance(repoRoot, branch, conversationId, swarmState) {
    if (!swarmState?.active || !swarmState?.provenance) {
      return state.loadBranchState(repoRoot, branch);
    }
    const provKey = `${repoRoot}\0${branch}\0${conversationId ?? ''}`;
    const preSig = state.getStateSignature(repoRoot, branch);
    const expectedPre = `${swarmState.signature}|${preSig}`;
    if (syncedProvenanceSig.get(provKey) === expectedPre) {
      return state.loadBranchState(repoRoot, branch);
    }

    let branchState = state.loadBranchState(repoRoot, branch);
    const rawCandidates = [];
    if (swarmState.provenance.baseSha) rawCandidates.push(swarmState.provenance.baseSha);
    for (const item of swarmState.provenance.landed) {
      if (item?.sha) rawCandidates.push(item.sha);
    }
    if (rawCandidates.length === 0) {
      lruSet(syncedProvenanceSig, provKey, expectedPre, MAX_PROVENANCE_CACHE_ENTRIES);
      return branchState;
    }
    const shaMap = await git.resolveCommitShas(repoRoot, rawCandidates);
    const rawBase = swarmState.provenance.baseSha;
    const baseSha = rawBase ? (shaMap.get(rawBase) ?? null) : null;
    const landed = swarmState.provenance.landed
      .filter((item) => item?.sha && shaMap.has(item.sha))
      .map((item) => ({
        ...item,
        sha: shaMap.get(item.sha),
      }));
    if (baseSha || landed.length > 0) {
      branchState = await state.mergeSwarmProvenance(repoRoot, branch, conversationId, {
        baseSha,
        landed,
      });
    }
    const postSig = state.getStateSignature(repoRoot, branch);
    lruSet(
      syncedProvenanceSig,
      provKey,
      `${swarmState.signature}|${postSig}`,
      MAX_PROVENANCE_CACHE_ENTRIES,
    );
    return branchState;
  }

  function getActiveShareWorktreePaths(swarmState) {
    const allowed = new Set();
    if (!swarmState?.active || !swarmState?.snapshot?.members) {
      return allowed;
    }
    for (const member of Object.values(swarmState.snapshot.members)) {
      if (!member || member.killed || member.phase === 'KILLED') continue;
      if (member.workspace_mode !== 'share') continue;
      if (typeof member.workspace !== 'string' || member.workspace.length === 0) continue;
      const realMemberWt = env.tryRealpath(member.workspace);
      if (realMemberWt) {
        allowed.add(realMemberWt);
      }
    }
    return allowed;
  }

  async function getWorktreeChangesCached(
    repoRoot,
    worktreePath,
    baseSha,
    memberName,
    opts,
    useGitCache,
  ) {
    const canCache =
      useGitCache &&
      typeof hub.hasActiveWorktreeWatch === 'function' &&
      hub.hasActiveWorktreeWatch(worktreePath);
    if (!canCache) {
      return git.getWorktreeChanges(worktreePath, baseSha, memberName, opts);
    }
    const cacheKey = `${repoRoot}\0${worktreePath}\0${baseSha ?? ''}\0${memberName ?? ''}`;
    const cached = lruGet(worktreeChangesCache, cacheKey);
    if (cached !== undefined) return cached;

    const repoEpochBefore = repoEpoch.get(repoRoot) ?? 0;
    const wtEpochBefore = worktreeEpoch.get(worktreePath) ?? 0;
    const result = await git.getWorktreeChanges(worktreePath, baseSha, memberName, opts);
    if (
      !opts.signal?.aborted &&
      !result.vanished &&
      (repoEpoch.get(repoRoot) ?? 0) === repoEpochBefore &&
      (worktreeEpoch.get(worktreePath) ?? 0) === wtEpochBefore &&
      hub.hasActiveWorktreeWatch(worktreePath)
    ) {
      lruSet(worktreeChangesCache, cacheKey, result, MAX_WORKTREE_CHANGES_CACHE_ENTRIES);
    }
    return result;
  }

  async function collectLiveWorktrees(
    repoRoot,
    baseSha,
    swarmState,
    signal,
    { useGitCache = false } = {},
  ) {
    if (!swarmState?.active || !swarmState?.snapshot?.members) {
      return { worktrees: [], worktreeEpochs: new Map() };
    }

    const coalesceKey = `worktrees:${repoRoot}\0${baseSha ?? ''}\0${swarmState?.signature ?? ''}\0${useGitCache ? '1' : '0'}`;
    return coalesceInFlight(
      inFlight,
      coalesceKey,
      async (sharedSignal) => {
        const verified = await listVerifiedWorktreesCached(repoRoot);
        const realMainRoot = env.tryRealpath(repoRoot) ?? path.resolve(repoRoot);
        const verifiedMap = new Map();
        for (const wt of verified) {
          if (wt.bare || !wt.path) continue;
          const realWt = env.tryRealpath(wt.path) ?? path.resolve(wt.path);
          if (realWt === realMainRoot) continue;
          verifiedMap.set(realWt, { ...wt, path: realWt });
        }
        if (verifiedMap.size === 0) {
          return { worktrees: [], worktreeEpochs: new Map() };
        }

        const threads = swarmState.snapshot.threads;
        const seenPaths = new Set();
        const targets = [];

        for (const [memberName, member] of Object.entries(swarmState.snapshot.members)) {
          if (!member || member.killed || member.phase === 'KILLED') continue;
          if (member.workspace_mode !== 'share') continue;
          if (typeof member.workspace !== 'string' || member.workspace.length === 0) continue;

          const realMemberWt = env.tryRealpath(member.workspace);
          if (!realMemberWt || seenPaths.has(realMemberWt)) continue;
          const verifiedWt = verifiedMap.get(realMemberWt);
          if (!verifiedWt) continue;

          seenPaths.add(realMemberWt);
          targets.push({ memberName, verifiedWt });
        }

        const worktreeEpochs = new Map();
        const settled = await Promise.all(
          targets.map(async ({ memberName, verifiedWt }) => {
            const wtEpochBefore = worktreeEpoch.get(verifiedWt.path) ?? 0;
            const changes = await getWorktreeChangesCached(
              repoRoot,
              verifiedWt.path,
              baseSha,
              memberName,
              { signal: sharedSignal },
              useGitCache,
            );
            if (changes.vanished) return null;
            worktreeEpochs.set(verifiedWt.path, wtEpochBefore);
            return {
              workerName: memberName,
              wave: findWaveForMember(threads, memberName),
              worktreePath: verifiedWt.path,
              headSha: changes.headSha,
              commits: changes.commits,
              files: changes.files,
            };
          }),
        );

        return { worktrees: settled.filter(Boolean), worktreeEpochs };
      },
      signal,
    );
  }

  function registerPost(route, handler) {
    postRoutes.set(route, async (data = {}, reqCtx = {}) => {
      try {
        const result = await handler(data && typeof data === 'object' ? data : {}, reqCtx);
        return jsonResponse(200, result);
      } catch (err) {
        return errorToResponse(err);
      }
    });
  }

  function registerRawPost(route, handler) {
    postRoutes.set(route, async (data = {}, reqCtx = {}) => {
      try {
        return await handler(data && typeof data === 'object' ? data : {}, reqCtx);
      } catch (err) {
        return errorToResponse(err);
      }
    });
  }

  function finalizeSnapshotEtag(
    {
      conversationId,
      repos,
      activeRepo,
      baseRefInfo,
      diffSummary,
      swarmState,
      branchState,
      requestEtag,
      compareRoundId,
      compareRoundPoint,
      worktrees,
      artifacts,
      contextFiles,
      proposedCommentCount,
      uiBuildId = null,
    },
    includeReviewSegments = false,
  ) {
    const openRound = resolveOpenReviewRound(
      conversationId,
      activeRepo.repoRoot,
      activeRepo.branch,
      branchState,
    );
    const stateSig = state.getStateSignature(activeRepo.repoRoot, activeRepo.branch);
    const diffFilesSig = diffSummary.files.map((f) => `${f.path}:${f.status}:${f.contentHash}`);
    const diffEtag = sha256Hex([
      activeRepo.repoRoot,
      activeRepo.branch,
      activeRepo.headSha ?? null,
      diffFilesSig,
    ]);
    const etag = sha256Hex([
      activeRepo.repoRoot,
      activeRepo.branch,
      activeRepo.headSha ?? null,
      repos.map((r) => `${r.repoRoot}:${r.branch}:${r.headSha ?? ''}`),
      baseRefInfo.baseSha ?? null,
      baseRefInfo.baseRef ?? null,
      baseRefInfo.source ?? null,
      baseRefInfo.availableRefs ?? [],
      ...(includeReviewSegments
        ? [
            baseRefInfo.localRefs ?? [],
            baseRefInfo.remoteRefs ?? [],
            baseRefInfo.autoBase?.baseSha ?? null,
            baseRefInfo.autoBase?.baseRef ?? null,
            baseRefInfo.autoBase?.source ?? null,
            compareRoundId ?? '',
            compareRoundPoint ?? '',
          ]
        : []),
      diffFilesSig,
      ...(includeReviewSegments
        ? [
            worktrees.map(
              (w) =>
                `${w.worktreePath}:${w.headSha ?? ''}:${w.files.map((f) => `${f.path}:${f.status}:${f.contentHash}`).join(',')}`,
            ),
          ]
        : []),
      swarmState.signature,
      stateSig,
      openRound?.roundId ?? null,
      openRound?.status ?? null,
      ...(includeReviewSegments
        ? [
            artifacts,
            (contextFiles ?? []).map(
              (cf) => `${cf.path}:${cf.exists ? 1 : 0}:${cf.isBinary ? 1 : 0}:${cf.sizeBytes}`,
            ),
            uiBuildId,
          ]
        : [proposedCommentCount ?? 0]),
    ]);
    const unchanged = typeof requestEtag === 'string' && requestEtag === etag;
    return { openRound, etag, diffEtag, unchanged };
  }

  async function buildContextFilesSummary(repoRoot, diffFiles, comments, pathGuard, signal) {
    const paths = getNonDiffCommentedPaths(diffFiles, comments);
    if (paths.length === 0) {
      return [];
    }
    const hasProbe = typeof git.probeWorkingTreeFile === 'function';
    const hasReadBlob = typeof git.readFileBlob === 'function';
    if (!hasProbe && !hasReadBlob) {
      return paths.map((p) => ({
        path: p,
        exists: false,
        isBinary: false,
        sizeBytes: 0,
      }));
    }

    return mapWithConcurrency(paths, MAX_CONTEXT_FILE_PROBE_CONCURRENCY, async (filePath) => {
      if (signal?.aborted) {
        throw createAbortError();
      }
      if (filePath.includes('\0') || path.isAbsolute(filePath)) {
        return { path: filePath, exists: false, isBinary: false, sizeBytes: 0 };
      }
      try {
        pathGuard.assertAllowedPath(path.resolve(repoRoot, filePath), 'workspace');
      } catch {
        return { path: filePath, exists: false, isBinary: false, sizeBytes: 0 };
      }
      try {
        if (hasProbe) {
          const probeRes = await git.probeWorkingTreeFile(repoRoot, filePath, {
            maxBytes: MAX_CONTEXT_FILE_BYTES,
            signal,
          });
          if (probeRes.status === 'ok') {
            return {
              path: filePath,
              exists: true,
              isBinary: hasBinaryBytes(probeRes.probeBuffer),
              sizeBytes: probeRes.byteLength,
            };
          }
          if (probeRes.status === 'too_large') {
            return {
              path: filePath,
              exists: true,
              isBinary: false,
              sizeBytes: probeRes.byteLength,
            };
          }
          return {
            path: filePath,
            exists: false,
            isBinary: false,
            sizeBytes: 0,
          };
        }

        const blobRes = await git.readFileBlob(repoRoot, null, 'HEAD', filePath, {
          side: 'new',
          includeUncommitted: true,
          maxBytes: MAX_CONTEXT_FILE_BYTES,
          signal,
        });
        if (blobRes.status === 'ok') {
          return {
            path: filePath,
            exists: true,
            isBinary: hasBinaryBytes(blobRes.buffer),
            sizeBytes: blobRes.byteLength,
          };
        }
        if (blobRes.status === 'too_large') {
          return {
            path: filePath,
            exists: true,
            isBinary: false,
            sizeBytes: blobRes.byteLength,
          };
        }
        return {
          path: filePath,
          exists: false,
          isBinary: false,
          sizeBytes: 0,
        };
      } catch (err) {
        if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
          throw err;
        }
        return { path: filePath, exists: false, isBinary: false, sizeBytes: 0 };
      }
    });
  }

  function hasBaseStateDrifted(branchState, cached) {
    return (
      (branchState.baseRefOverride ?? null) !== cached.baseRefOverride ||
      (branchState.recordedBaseSha ?? null) !== cached.recordedBaseSha
    );
  }

  function finalizeLauncherSummary(opts) {
    const {
      conversationId,
      repos,
      activeRepo,
      diffSummary,
      swarmState,
      branchState,
      streamCache = null,
    } = opts;
    const unresolvedCommentCount = branchState.comments.filter(isActiveUnresolvedComment).length;
    const proposedCommentCount = branchState.comments.filter(isProposedComment).length;
    const { openRound, etag, unchanged } = finalizeSnapshotEtag({
      ...opts,
      proposedCommentCount,
    });
    return {
      activeRepo,
      etag,
      unchanged,
      streamCache,
      payload: unchanged
        ? { unchanged: true, etag }
        : {
            unchanged: false,
            etag,
            conversationId,
            repos,
            activeRepo,
            changedFileCount: diffSummary.files.length,
            unresolvedCommentCount,
            proposedCommentCount,
            swarmSummary: swarmState.summary,
            openRound,
          },
    };
  }

  function rebuildLauncherSummaryFromCache(data, cached) {
    if (!cached?.activeRepo?.repoRoot) return null;
    if (state.hasPendingRoundResults(cached.activeRepo.repoRoot, cached.activeRepo.branch)) {
      return null;
    }
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const { repos, activeRepo, baseRefInfo, diffSummary, swarmState } = cached;
    const branchState = state.loadBranchState(activeRepo.repoRoot, activeRepo.branch);
    if (hasBaseStateDrifted(branchState, cached)) {
      return null;
    }
    return finalizeLauncherSummary({
      conversationId,
      repos,
      activeRepo,
      baseRefInfo,
      diffSummary,
      swarmState,
      branchState,
      requestEtag: data.etag,
      streamCache: cached,
    });
  }

  async function buildLauncherSummary(data, { signal, useGitCache = false } = {}) {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const { repos, activeRepo } = await resolveReposAndActive(conversationId, data.repoRoot);
    const swarmState = readSwarmSafe(conversationId);

    if (!activeRepo) {
      const openEntry = conversationId ? state.getOpenRoundForConversation(conversationId) : null;
      const etag = sha256Hex([
        null,
        [],
        swarmState.signature,
        'no-repo',
        openEntry?.roundId ?? null,
      ]);
      const unchanged = typeof data.etag === 'string' && data.etag === etag;
      return {
        activeRepo: null,
        etag,
        unchanged,
        streamCache: null,
        payload: unchanged
          ? { unchanged: true, etag }
          : {
              unchanged: false,
              etag,
              conversationId,
              repos,
              activeRepo: null,
              changedFileCount: 0,
              unresolvedCommentCount: 0,
              proposedCommentCount: 0,
              swarmSummary: swarmState.summary,
              openRound: null,
            },
      };
    }

    const epochBefore = repoEpoch.get(activeRepo.repoRoot) ?? 0;
    if (state.hasPendingRoundResults(activeRepo.repoRoot, activeRepo.branch)) {
      await state.ingestPendingRoundResults(activeRepo.repoRoot, activeRepo.branch);
    }
    const branchState = await syncSwarmProvenance(
      activeRepo.repoRoot,
      activeRepo.branch,
      conversationId,
      swarmState,
    );
    const summaryKey = `summary:${activeRepo.repoRoot}\0${activeRepo.branch}\0${activeRepo.headSha ?? ''}\0${branchState.baseRefOverride ?? ''}\0${branchState.recordedBaseSha ?? ''}\0${useGitCache ? '1' : '0'}`;
    const { baseRefInfo, diffSummary } = await coalesceInFlight(
      inFlight,
      summaryKey,
      async (sharedSignal) => {
        const resolvedBase = await resolveBaseRefCached(
          activeRepo.repoRoot,
          activeRepo.branch,
          activeRepo.headSha,
          {
            overrideBaseRef: branchState.baseRefOverride ?? undefined,
            recordedBaseSha: branchState.recordedBaseSha ?? undefined,
            includeAvailableRefs: false,
            headSha: activeRepo.headSha,
            branch: activeRepo.branch,
            signal: sharedSignal,
          },
          useGitCache,
        );
        const summary = await getBranchDiffSummaryCached(
          activeRepo.repoRoot,
          activeRepo.branch,
          activeRepo.headSha,
          resolvedBase.baseSha,
          {
            includeUncommitted: true,
            headSha: activeRepo.headSha,
            includeNumstat: false,
            skipContentHash: true,
            signal: sharedSignal,
          },
          useGitCache,
        );
        return { baseRefInfo: resolvedBase, diffSummary: summary };
      },
      signal,
    );

    const streamCache = {
      repos,
      activeRepo,
      baseRefInfo,
      diffSummary,
      swarmState,
      baseRefOverride: branchState.baseRefOverride ?? null,
      recordedBaseSha: branchState.recordedBaseSha ?? null,
      repoEpoch: epochBefore,
    };

    return finalizeLauncherSummary({
      conversationId,
      repos,
      activeRepo,
      baseRefInfo,
      diffSummary,
      swarmState,
      branchState,
      requestEtag: data.etag,
      streamCache,
    });
  }

  function normalizeCompareRoundPoint(rawValue) {
    if (rawValue === undefined || rawValue === null || rawValue === '') {
      return undefined;
    }
    if (rawValue === 'pre' || rawValue === 'post') {
      return rawValue;
    }
    throw new HttpError(400, 'Invalid compareRoundPoint');
  }

  function parseReviewSnapshotParams(data) {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const compareRoundId =
      typeof data.compareRoundId === 'string' && data.compareRoundId.trim().length > 0
        ? data.compareRoundId.trim()
        : null;
    const compareRoundPoint = normalizeCompareRoundPoint(data.compareRoundPoint);
    return { conversationId, compareRoundId, compareRoundPoint };
  }

  function finalizeReviewSnapshot({ conversationId, branchState, requestEtag, streamCache }) {
    const {
      compareRoundId,
      compareRoundPoint,
      repos,
      activeRepo,
      baseRefInfo,
      rawCommits,
      diffSummary,
      worktrees,
      swarmState,
      artifacts,
      contextFiles = [],
    } = streamCache;
    distManager.refreshIfChanged();
    const uiBuildId = distManager.getUiBuildId();
    const { openRound, etag, diffEtag, unchanged } = finalizeSnapshotEtag(
      {
        conversationId,
        compareRoundId,
        compareRoundPoint,
        repos,
        activeRepo,
        baseRefInfo,
        diffSummary,
        worktrees,
        swarmState,
        artifacts,
        contextFiles,
        branchState,
        requestEtag,
        uiBuildId,
      },
      true,
    );

    const worktreePaths = worktrees.map((w) => w.worktreePath).filter(Boolean);
    if (unchanged) {
      return {
        activeRepo,
        etag,
        unchanged: true,
        worktreePaths,
        streamCache,
        payload: { unchanged: true, etag },
      };
    }

    const commits = rawCommits.map((c) => {
      const prov = branchState.provenance[c.sha] ?? branchState.provenance[c.sha.toLowerCase()];
      return {
        ...c,
        provenance: prov
          ? {
              kind: prov.kind,
              task: prov.task ?? null,
              wave: prov.wave ?? null,
              roundId: prov.roundId ?? null,
            }
          : {
              kind: 'one-off',
              task: null,
              wave: null,
              roundId: null,
            },
      };
    });

    const turns = turnStore
      ? summarizeTurns(turnStore.loadTurns(activeRepo.repoRoot, activeRepo.branch))
      : [];

    return {
      activeRepo,
      etag,
      unchanged: false,
      worktreePaths,
      streamCache,
      payload: {
        unchanged: false,
        etag,
        diffEtag,
        conversationId,
        repos,
        activeRepo,
        baseRefInfo,
        commits,
        files: diffSummary.files,
        totalAdditions: diffSummary.totalAdditions,
        totalDeletions: diffSummary.totalDeletions,
        worktrees,
        swarm: swarmState.snapshot,
        comments: branchState.comments,
        contextFiles,
        rounds: branchState.rounds,
        openRound,
        viewed: branchState.viewed,
        turns,
        artifacts,
        uiBuildId,
      },
    };
  }

  function validateReviewSnapshotCache(data, cached, { requireWorktrees = false } = {}) {
    if (!cached?.activeRepo?.repoRoot) return null;
    if (requireWorktrees && !Array.isArray(cached.worktrees)) return null;
    const { conversationId, compareRoundId, compareRoundPoint } = parseReviewSnapshotParams(data);

    if (
      compareRoundId !== cached.compareRoundId ||
      compareRoundPoint !== cached.compareRoundPoint
    ) {
      return null;
    }

    if (state.hasPendingRoundResults(cached.activeRepo.repoRoot, cached.activeRepo.branch)) {
      return null;
    }

    const branchState = state.loadBranchState(cached.activeRepo.repoRoot, cached.activeRepo.branch);
    if (hasBaseStateDrifted(branchState, cached)) {
      return null;
    }

    const nextContextPathsKey = computeNonDiffCommentedPathsKey(
      cached.diffSummary?.files,
      branchState.comments,
    );
    if (nextContextPathsKey !== cached.contextPathsKey) {
      return null;
    }

    if (compareRoundId) {
      const targetRound = branchState.rounds.find((r) => r.roundId === compareRoundId);
      if (!targetRound) {
        return null;
      }
      if (
        (targetRound.preReviewSha ?? null) !== cached.comparedRoundPreReviewSha ||
        (targetRound.postReviewSha ?? null) !== cached.comparedRoundPostReviewSha
      ) {
        return null;
      }
    }

    return { conversationId, branchState };
  }

  function rebuildReviewSnapshotFromCache(data, cached) {
    const validated = validateReviewSnapshotCache(data, cached);
    if (!validated) return null;

    return finalizeReviewSnapshot({
      conversationId: validated.conversationId,
      branchState: validated.branchState,
      requestEtag: data.etag,
      streamCache: cached,
    });
  }

  async function rebuildReviewSnapshotWorktreesFromCache(data, cached, { signal } = {}) {
    const validated = validateReviewSnapshotCache(data, cached, { requireWorktrees: true });
    if (!validated) return null;

    const { activeRepo, baseRefInfo, worktrees, worktreeEpochs } = cached;

    const nextWorktreeEpochs = new Map();
    const settled = await Promise.all(
      worktrees.map(async (wt) => {
        const currentEpoch = worktreeEpoch.get(wt.worktreePath) ?? 0;
        const cachedEpoch = worktreeEpochs?.get(wt.worktreePath);
        if (
          cachedEpoch !== undefined &&
          currentEpoch === cachedEpoch &&
          typeof hub.hasActiveWorktreeWatch === 'function' &&
          hub.hasActiveWorktreeWatch(wt.worktreePath)
        ) {
          nextWorktreeEpochs.set(wt.worktreePath, cachedEpoch);
          return wt;
        }
        const wtEpochBefore = worktreeEpoch.get(wt.worktreePath) ?? 0;
        const changes = await getWorktreeChangesCached(
          activeRepo.repoRoot,
          wt.worktreePath,
          baseRefInfo.baseSha,
          wt.workerName,
          { signal },
          true,
        );
        if (changes.vanished) return null;
        nextWorktreeEpochs.set(wt.worktreePath, wtEpochBefore);
        return {
          workerName: wt.workerName,
          wave: wt.wave,
          worktreePath: wt.worktreePath,
          headSha: changes.headSha,
          commits: changes.commits,
          files: changes.files,
        };
      }),
    );

    const nextWorktrees = settled.filter(Boolean);
    const nextStreamCache = {
      ...cached,
      worktrees: nextWorktrees,
      worktreeEpochs: nextWorktreeEpochs,
    };

    return finalizeReviewSnapshot({
      conversationId: validated.conversationId,
      branchState: validated.branchState,
      requestEtag: data.etag,
      streamCache: nextStreamCache,
    });
  }

  async function buildReviewSnapshot(data, { signal, useGitCache = false } = {}) {
    const { conversationId, compareRoundId, compareRoundPoint } = parseReviewSnapshotParams(data);

    const { repos, activeRepo } = await resolveReposAndActive(conversationId, data.repoRoot);
    const swarmState = readSwarmSafe(conversationId);
    const artifacts = conversationId
      ? swarm.listPlanArtifacts(conversationId)
      : { implementationPlan: false, designSpec: false, walkthrough: false };

    if (!activeRepo) {
      distManager.refreshIfChanged();
      const uiBuildId = distManager.getUiBuildId();
      const etag = sha256Hex([
        null,
        null,
        compareRoundId ?? '',
        compareRoundPoint ?? '',
        [],
        [],
        swarmState.signature,
        'no-repo',
        uiBuildId,
      ]);
      const unchanged = typeof data.etag === 'string' && data.etag === etag;
      return {
        activeRepo: null,
        etag,
        unchanged,
        worktreePaths: [],
        streamCache: null,
        payload: unchanged
          ? { unchanged: true, etag }
          : {
              unchanged: false,
              etag,
              diffEtag: null,
              conversationId,
              repos,
              activeRepo: null,
              baseRefInfo: {
                baseRef: git.EMPTY_TREE_SHA,
                baseSha: git.EMPTY_TREE_SHA,
                source: 'empty-tree',
                availableRefs: [],
                localRefs: [],
                remoteRefs: [],
                autoBase: {
                  baseRef: git.EMPTY_TREE_SHA,
                  baseSha: git.EMPTY_TREE_SHA,
                  source: 'empty-tree',
                },
              },
              commits: [],
              files: [],
              totalAdditions: 0,
              totalDeletions: 0,
              worktrees: [],
              swarm: swarmState.snapshot,
              comments: [],
              contextFiles: [],
              rounds: [],
              openRound: null,
              viewed: {},
              turns: [],
              artifacts,
              uiBuildId,
            },
      };
    }

    const epochBefore = repoEpoch.get(activeRepo.repoRoot) ?? 0;
    if (state.hasPendingRoundResults(activeRepo.repoRoot, activeRepo.branch)) {
      await state.ingestPendingRoundResults(activeRepo.repoRoot, activeRepo.branch);
    }
    const branchState = await syncSwarmProvenance(
      activeRepo.repoRoot,
      activeRepo.branch,
      conversationId,
      swarmState,
    );

    const snapshotKey = `snapshot:${activeRepo.repoRoot}\0${activeRepo.branch}\0${activeRepo.headSha ?? ''}\0${compareRoundId ?? ''}\0${compareRoundPoint ?? ''}\0${branchState.baseRefOverride ?? ''}\0${branchState.recordedBaseSha ?? ''}\0${swarmState.signature}\0${useGitCache ? '1' : '0'}`;
    const { baseRefInfo, rawCommits, diffSummary, worktrees, worktreeEpochs } =
      await coalesceInFlight(
        inFlight,
        snapshotKey,
        async (sharedSignal) => {
          const normalBaseRefInfo = await resolveBaseRefCached(
            activeRepo.repoRoot,
            activeRepo.branch,
            activeRepo.headSha,
            {
              overrideBaseRef: branchState.baseRefOverride ?? undefined,
              recordedBaseSha: branchState.recordedBaseSha ?? undefined,
              headSha: activeRepo.headSha,
              branch: activeRepo.branch,
              signal: sharedSignal,
            },
            useGitCache,
          );

          let resolvedBaseRefInfo = normalBaseRefInfo;
          if (compareRoundId) {
            const targetRound = branchState.rounds.find((r) => r.roundId === compareRoundId);
            if (!targetRound) {
              throw new HttpError(404, `Round not found: ${compareRoundId}`);
            }
            const effectivePoint =
              compareRoundPoint ?? (targetRound.postReviewSha ? 'post' : 'pre');
            const selectedSha =
              effectivePoint === 'post'
                ? (targetRound.postReviewSha ?? targetRound.preReviewSha)
                : targetRound.preReviewSha;
            resolvedBaseRefInfo = {
              baseRef: `${targetRound.roundId}:${effectivePoint}`,
              baseSha: selectedSha ?? null,
              source: 'round',
              availableRefs: normalBaseRefInfo.availableRefs,
              localRefs: normalBaseRefInfo.localRefs ?? [],
              remoteRefs: normalBaseRefInfo.remoteRefs ?? [],
              ...(normalBaseRefInfo.autoBase ? { autoBase: normalBaseRefInfo.autoBase } : {}),
            };
          }

          const [commits, summary, liveWorktreesResult] = await Promise.all([
            git.listCommits(activeRepo.repoRoot, resolvedBaseRefInfo.baseSha, 'HEAD', {
              headSha: activeRepo.headSha,
              signal: sharedSignal,
            }),
            getBranchDiffSummaryCached(
              activeRepo.repoRoot,
              activeRepo.branch,
              activeRepo.headSha,
              resolvedBaseRefInfo.baseSha,
              {
                includeUncommitted: true,
                headSha: activeRepo.headSha,
                signal: sharedSignal,
              },
              useGitCache,
            ),
            collectLiveWorktrees(
              activeRepo.repoRoot,
              resolvedBaseRefInfo.baseSha,
              swarmState,
              sharedSignal,
              { useGitCache },
            ),
          ]);

          return {
            baseRefInfo: resolvedBaseRefInfo,
            rawCommits: commits,
            diffSummary: summary,
            worktrees: liveWorktreesResult.worktrees,
            worktreeEpochs: liveWorktreesResult.worktreeEpochs,
          };
        },
        signal,
      );

    const comparedRound = compareRoundId
      ? (branchState.rounds.find((r) => r.roundId === compareRoundId) ?? null)
      : null;

    const pathGuard = makeGuard(conversationId, [], [activeRepo.repoRoot]);
    const contextPathsKey = computeNonDiffCommentedPathsKey(
      diffSummary.files,
      branchState.comments,
    );
    const contextFilesKey = `contextFiles:${activeRepo.repoRoot}\0${activeRepo.headSha ?? ''}\0${epochBefore}\0${contextPathsKey}`;
    const contextFiles =
      contextPathsKey === '[]'
        ? []
        : await coalesceInFlight(
            inFlight,
            contextFilesKey,
            (sharedSignal) =>
              buildContextFilesSummary(
                activeRepo.repoRoot,
                diffSummary.files,
                branchState.comments,
                pathGuard,
                sharedSignal,
              ),
            signal,
          );

    const streamCache = {
      repos,
      activeRepo,
      baseRefInfo,
      rawCommits,
      diffSummary,
      worktrees,
      worktreeEpochs,
      swarmState,
      artifacts,
      contextFiles,
      contextPathsKey,
      baseRefOverride: branchState.baseRefOverride ?? null,
      recordedBaseSha: branchState.recordedBaseSha ?? null,
      compareRoundId,
      compareRoundPoint,
      comparedRoundPreReviewSha: comparedRound?.preReviewSha ?? null,
      comparedRoundPostReviewSha: comparedRound?.postReviewSha ?? null,
      repoEpoch: epochBefore,
    };

    return finalizeReviewSnapshot({
      conversationId,
      branchState,
      requestEtag: data.etag,
      streamCache,
    });
  }

  async function resolveValidatedFileDiffItem(
    realRepoRoot,
    conversationId,
    item,
    sharedContext = {},
  ) {
    const filePath = requireNonEmptyString(item.filePath, 'filePath');
    if (path.isAbsolute(filePath)) {
      throw new HttpError(403, 'filePath must be relative to the repository root');
    }

    let targetRoot = realRepoRoot;
    let verifiedWorktreePath = null;
    let scope = 'workspace';

    if (typeof item.worktreePath === 'string' && item.worktreePath.trim().length > 0) {
      const requestedWt = item.worktreePath.trim();
      if (!path.isAbsolute(requestedWt)) {
        throw new HttpError(403, 'worktreePath must be absolute');
      }
      if (!sharedContext.realpaths) {
        sharedContext.realpaths = new Map();
      }
      let realRequestedWt;
      if (sharedContext.realpaths.has(requestedWt)) {
        realRequestedWt = sharedContext.realpaths.get(requestedWt);
      } else {
        realRequestedWt = env.tryRealpath(requestedWt);
        sharedContext.realpaths.set(requestedWt, realRequestedWt);
      }
      if (!realRequestedWt) {
        throw new HttpError(404, 'Worktree path does not exist');
      }
      if (!sharedContext.allowedShareWorktrees) {
        const swarmState = readSwarmSafe(conversationId);
        sharedContext.allowedShareWorktrees = getActiveShareWorktreePaths(swarmState);
      }
      if (!sharedContext.allowedShareWorktrees.has(realRequestedWt)) {
        throw new HttpError(403, 'Worktree is not an active share member worktree');
      }
      if (!sharedContext.verifiedWorktreePathsPromise) {
        sharedContext.verifiedWorktreePathsPromise = listVerifiedWorktreesCached(realRepoRoot).then(
          (verifiedWorktrees) => {
            const paths = new Set();
            for (const wt of verifiedWorktrees) {
              if (!wt.bare) {
                paths.add(env.tryRealpath(wt.path) ?? wt.path);
              }
            }
            return paths;
          },
        );
      }
      const verifiedWorktreePaths = await sharedContext.verifiedWorktreePathsPromise;
      if (!verifiedWorktreePaths.has(realRequestedWt)) {
        throw new HttpError(403, 'Worktree is not verified for repository');
      }
      verifiedWorktreePath = realRequestedWt;
      targetRoot = realRequestedWt;
      scope = 'worktree';
    }

    if (!sharedContext.guardsByScopeRoot) {
      sharedContext.guardsByScopeRoot = new Map();
    }
    const guardKey = `${scope}\0${targetRoot}`;
    let guard = sharedContext.guardsByScopeRoot.get(guardKey);
    if (!guard) {
      guard = makeGuard(conversationId, verifiedWorktreePath ? [verifiedWorktreePath] : [], [
        realRepoRoot,
      ]);
      sharedContext.guardsByScopeRoot.set(guardKey, guard);
    }
    guard.assertAllowedPath(path.resolve(targetRoot, filePath), scope);

    let oldPath;
    if (item.oldPath !== undefined && item.oldPath !== null && item.oldPath !== '') {
      const candidateOldPath = requireNonEmptyString(item.oldPath, 'oldPath');
      if (path.isAbsolute(candidateOldPath)) {
        throw new HttpError(403, 'oldPath must be relative to the repository root');
      }
      guard.assertAllowedPath(path.resolve(targetRoot, candidateOldPath), scope);
      oldPath = candidateOldPath;
    }

    const status =
      typeof item.status === 'string' && ALLOWED_FILE_STATUSES.has(item.status)
        ? item.status
        : undefined;
    const cacheKey =
      typeof item.cacheKey === 'string' && item.cacheKey.length > 0 ? item.cacheKey : undefined;

    return {
      key: typeof item.key === 'string' && item.key.length > 0 ? item.key : filePath,
      targetRoot,
      verifiedWorktreePath,
      filePath,
      oldPath,
      status,
      cacheKey,
    };
  }

  // 1. POST /api/context
  registerPost('/api/context', async (data) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    if (!Array.isArray(data.workspaceUris)) {
      throw new HttpError(400, 'workspaceUris must be an array');
    }

    const resolvedPaths = [];
    const seen = new Set();
    for (const uri of data.workspaceUris) {
      const fsPath = env.workspaceUriToPath(uri);
      if (!fsPath) continue;
      const real = env.tryRealpath(fsPath);
      if (!real || seen.has(real)) continue;
      seen.add(real);
      resolvedPaths.push(real);
    }

    const repos = resolvedPaths.length > 0 ? await git.detectGitRoots(resolvedPaths) : [];
    const allRoots = new Set(resolvedPaths);
    for (const repo of repos) {
      allRoots.add(repo.repoRoot);
    }

    const key = contextKeyOf(conversationId);
    lruSet(workspacesByConv, key, { workspaceRoots: [...allRoots] }, MAX_CONVERSATION_CONTEXTS);
    lastContextKey = key;
    persistContext();
    hub.notifyMutation({ scope: 'context', conversationId });

    return { ok: true, conversationId, repos };
  });

  // 2. POST /api/launcher/summary (bypasses gitLayerCache to preserve direct freshness)
  registerPost('/api/launcher/summary', async (data, reqCtx) => {
    const { payload } = await buildLauncherSummary(data, {
      signal: reqCtx.signal,
      useGitCache: false,
    });
    return payload;
  });

  // 3. POST /api/launcher/open-url
  registerPost('/api/launcher/open-url', async (data) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    let repoParam = null;
    if (typeof data.repoRoot === 'string' && data.repoRoot.trim().length > 0) {
      repoParam = assertRegisteredRepo(data.repoRoot, conversationId);
    }

    const port = getPort();
    const url = new URL(`http://127.0.0.1:${port}/review`);
    if (conversationId) url.searchParams.set('conversationId', conversationId);
    if (repoParam) url.searchParams.set('repo', repoParam);
    if (uiToken) url.searchParams.set('token', uiToken);

    return { url: url.toString() };
  });

  // 4. POST /api/review/snapshot (bypasses gitLayerCache to preserve direct freshness)
  registerPost('/api/review/snapshot', async (data, reqCtx) => {
    const { payload } = await buildReviewSnapshot(data, {
      signal: reqCtx.signal,
      useGitCache: false,
    });
    return payload;
  });

  function parseDiffOptions(data, { validateRefs = false } = {}) {
    const headRef =
      typeof data.headRef === 'string' && data.headRef.trim().length > 0
        ? data.headRef.trim()
        : 'HEAD';
    const baseSha =
      typeof data.baseSha === 'string' && data.baseSha.trim().length > 0
        ? data.baseSha.trim()
        : null;
    if (validateRefs) {
      git.assertSafeRef(headRef, 'headRef');
      if (baseSha !== null) {
        git.assertSafeRef(baseSha, 'baseSha');
      }
    }
    const includeUncommitted =
      data.includeUncommitted !== undefined ? Boolean(data.includeUncommitted) : true;
    return { baseSha, headRef, includeUncommitted };
  }

  // 4b. POST /api/review/turn-files
  registerPost('/api/review/turn-files', async (data, reqCtx) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);
    const turnCtx = await resolveTurnContext(realRepoRoot, data, {
      modeField: 'mode',
      requireMode: true,
    });
    const summary = await git.getSnapshotDiffSummary(
      realRepoRoot,
      dataDir,
      turnCtx.beforeState,
      turnCtx.afterState,
      { signal: reqCtx.signal },
    );
    return {
      turnId: turnCtx.turn.turnId,
      mode: turnCtx.mode,
      files: summary.files,
      totalAdditions: summary.totalAdditions,
      totalDeletions: summary.totalDeletions,
      isLiveRightSide: turnCtx.mode === 'since',
      expiredHead: summary.expiredHead,
    };
  });

  function rejectTurnWorktreePath(item) {
    if (typeof item?.worktreePath === 'string' && item.worktreePath.trim().length > 0) {
      throw new HttpError(400, 'worktreePath is not supported for turn-scoped requests');
    }
  }

  async function validateBatchFileDiffItems(
    realRepoRoot,
    conversationId,
    files,
    { rejectWorktreePath = false } = {},
  ) {
    const sharedContext = {};
    const seenKeys = new Set();
    const diffs = {};
    const validatedItems = [];

    const validationOutcomes = await Promise.all(
      files.map(async (rawItem) => {
        if (!rawItem || typeof rawItem !== 'object') {
          return {
            ok: false,
            rawItem,
            err: new HttpError(400, 'Each file entry must be an object'),
          };
        }
        try {
          if (rejectWorktreePath) {
            rejectTurnWorktreePath(rawItem);
          }
          const validated = await resolveValidatedFileDiffItem(
            realRepoRoot,
            conversationId,
            rawItem,
            sharedContext,
          );
          return { ok: true, rawItem, validated };
        } catch (err) {
          return { ok: false, rawItem, err };
        }
      }),
    );

    for (const outcome of validationOutcomes) {
      if (!outcome.ok) {
        const { rawItem, err } = outcome;
        if (err instanceof HttpError && err.status === 404) {
          const fallbackFilePath =
            typeof rawItem.filePath === 'string' ? rawItem.filePath.trim() : '';
          const fallbackKey =
            typeof rawItem.key === 'string' && rawItem.key.length > 0
              ? rawItem.key
              : fallbackFilePath;
          if (seenKeys.has(fallbackKey)) {
            throw new HttpError(400, `Duplicate file diff key: ${fallbackKey}`);
          }
          seenKeys.add(fallbackKey);
          diffs[fallbackKey] = {
            path: fallbackFilePath,
            worktreePath: null,
            patch: '',
            isBinary: false,
            truncated: false,
          };
          continue;
        }
        throw err;
      }

      const { validated } = outcome;
      if (seenKeys.has(validated.key)) {
        throw new HttpError(400, `Duplicate file diff key: ${validated.key}`);
      }
      seenKeys.add(validated.key);
      validatedItems.push(validated);
    }

    return { validatedItems, diffs };
  }

  // 5. POST /api/review/file-diff
  registerPost('/api/review/file-diff', async (data, reqCtx) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);
    if (hasTurnId(data)) {
      rejectTurnWorktreePath(data);
    }
    const validated = await resolveValidatedFileDiffItem(realRepoRoot, conversationId, data);

    if (hasTurnId(data)) {
      const turnCtx = await resolveTurnContext(realRepoRoot, data, { modeField: 'turnMode' });
      const patchRes = await git.getSnapshotFilePatch(
        realRepoRoot,
        dataDir,
        turnCtx.beforeState,
        turnCtx.afterState,
        validated.filePath,
        { signal: reqCtx.signal },
      );
      return {
        path: patchRes.path,
        worktreePath: null,
        patch: patchRes.patch,
        isBinary: patchRes.isBinary,
        truncated: patchRes.truncated,
        ...(patchRes.notice ? { notice: patchRes.notice } : {}),
      };
    }

    const { baseSha, headRef, includeUncommitted } = parseDiffOptions(data);

    const patchRes = await git.getFilePatch(
      validated.targetRoot,
      baseSha,
      headRef,
      validated.filePath,
      {
        includeUncommitted,
        signal: reqCtx.signal,
        ...(validated.oldPath !== undefined ? { oldPath: validated.oldPath } : {}),
        ...(validated.status !== undefined ? { status: validated.status } : {}),
        ...(validated.cacheKey !== undefined ? { cacheKey: validated.cacheKey } : {}),
      },
    );

    return {
      path: patchRes.path,
      worktreePath: validated.verifiedWorktreePath,
      patch: patchRes.patch,
      isBinary: patchRes.isBinary,
      truncated: patchRes.truncated,
    };
  });

  // 5a. POST /api/review/file-blob (raw binary image response)
  registerRawPost('/api/review/file-blob', async (data, reqCtx) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);

    if (data.side !== 'old' && data.side !== 'new') {
      throw new HttpError(400, "side must be 'old' or 'new'");
    }
    const side = data.side;
    const isTurnScoped = hasTurnId(data);
    if (isTurnScoped) {
      rejectTurnWorktreePath(data);
    }
    const diffOptions = isTurnScoped ? null : parseDiffOptions(data, { validateRefs: true });

    let validated;
    try {
      validated = await resolveValidatedFileDiffItem(realRepoRoot, conversationId, data);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        throw new HttpError(404, err.message, { code: 'BLOB_MISSING' });
      }
      throw err;
    }

    const targetPath =
      side === 'old' ? validated.oldPath || validated.filePath : validated.filePath;
    const ext = path.extname(targetPath).toLowerCase();
    if (!PREVIEWABLE_IMAGE_EXTENSIONS.has(ext)) {
      throw new HttpError(415, 'Unsupported image file extension', {
        code: 'UNSUPPORTED_IMAGE',
      });
    }

    let blobRes;
    if (isTurnScoped) {
      const turnCtx = await resolveTurnContext(realRepoRoot, data, { modeField: 'turnMode' });
      const targetState = side === 'old' ? turnCtx.beforeState : turnCtx.afterState;
      blobRes = await git.readSnapshotFileBlob(realRepoRoot, dataDir, targetState, targetPath, {
        maxBytes: git.MAX_IMAGE_BLOB_BYTES,
        signal: reqCtx.signal,
      });
    } else {
      const { baseSha, headRef, includeUncommitted } = diffOptions;
      try {
        blobRes = await git.readFileBlob(
          validated.targetRoot,
          baseSha,
          headRef,
          validated.filePath,
          {
            side,
            oldPath: validated.oldPath ?? null,
            status: validated.status,
            includeUncommitted,
            maxBytes: git.MAX_IMAGE_BLOB_BYTES,
            signal: reqCtx.signal,
          },
        );
      } catch (err) {
        if (
          validated.verifiedWorktreePath &&
          git.isVanishedError(err, validated.verifiedWorktreePath)
        ) {
          throw new HttpError(404, 'Worktree vanished while reading image blob', {
            code: 'BLOB_MISSING',
          });
        }
        throw err;
      }
    }

    if (blobRes.status === 'expired') {
      throw new HttpError(410, 'Image snapshot blob has expired', { code: 'BLOB_EXPIRED' });
    }
    if (blobRes.status === 'missing') {
      throw new HttpError(404, 'Image blob not found', { code: 'BLOB_MISSING' });
    }
    if (blobRes.status === 'too_large') {
      throw new HttpError(413, 'Image blob exceeds size limit', {
        code: 'BLOB_TOO_LARGE',
        byteLength: blobRes.byteLength,
        maxBytes: blobRes.maxBytes,
      });
    }
    if (blobRes.status === 'non_regular') {
      throw new HttpError(415, 'Non-regular file cannot be previewed as an image', {
        code: 'UNSUPPORTED_IMAGE',
      });
    }

    if (isGitLfsPointer(blobRes.buffer)) {
      throw new HttpError(415, 'Git LFS pointer cannot be previewed', {
        code: 'LFS_POINTER',
      });
    }

    const mime = sniffImageMime(blobRes.buffer, targetPath);
    if (!mime) {
      throw new HttpError(415, 'File content is not a supported image format', {
        code: 'UNSUPPORTED_IMAGE',
      });
    }

    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'X-Blob-Byte-Length': String(blobRes.byteLength),
    };
    if (mime === 'image/svg+xml') {
      headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }

    return {
      status: 200,
      contentType: mime,
      headers,
      body: blobRes.buffer,
    };
  });

  // 5b. POST /api/review/file-diffs (batched)
  registerPost('/api/review/file-diffs', async (data, reqCtx) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);
    if (!Array.isArray(data.files)) {
      throw new HttpError(400, 'files must be an array');
    }
    if (data.files.length > MAX_BATCH_FILE_DIFFS) {
      throw new HttpError(400, `files batch exceeds maximum of ${MAX_BATCH_FILE_DIFFS}`);
    }
    if (data.files.length === 0) {
      return { diffs: {} };
    }

    if (hasTurnId(data)) {
      const turnCtx = await resolveTurnContext(realRepoRoot, data, { modeField: 'turnMode' });
      const { validatedItems, diffs } = await validateBatchFileDiffItems(
        realRepoRoot,
        conversationId,
        data.files,
        { rejectWorktreePath: true },
      );
      const items = validatedItems.map((validated) => ({
        key: validated.key,
        filePath: validated.filePath,
      }));

      if (items.length > 0) {
        const batchRes = await git.getSnapshotFilePatchesBatch(
          realRepoRoot,
          dataDir,
          turnCtx.beforeState,
          turnCtx.afterState,
          items,
          { signal: reqCtx.signal },
        );
        for (const item of items) {
          const entry = batchRes[item.key];
          if (!entry) continue;
          diffs[item.key] = {
            path: entry.path,
            worktreePath: null,
            patch: entry.patch,
            isBinary: entry.isBinary,
            truncated: entry.truncated,
            ...(entry.notice ? { notice: entry.notice } : {}),
          };
        }
      }

      return { diffs };
    }

    const { baseSha, headRef, includeUncommitted } = parseDiffOptions(data);
    const { validatedItems, diffs } = await validateBatchFileDiffItems(
      realRepoRoot,
      conversationId,
      data.files,
    );
    const groups = new Map();

    for (const validated of validatedItems) {
      const groupKey = `${validated.targetRoot}\0${baseSha ?? ''}\0${headRef}\0${includeUncommitted ? 1 : 0}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          targetRoot: validated.targetRoot,
          verifiedWorktreePath: validated.verifiedWorktreePath,
          baseSha,
          headRef,
          includeUncommitted,
          items: [],
        };
        groups.set(groupKey, group);
      }
      group.items.push({
        key: validated.key,
        filePath: validated.filePath,
        ...(validated.oldPath !== undefined ? { oldPath: validated.oldPath } : {}),
        ...(validated.status !== undefined ? { status: validated.status } : {}),
        ...(validated.cacheKey !== undefined ? { cacheKey: validated.cacheKey } : {}),
      });
    }

    const groupList = Array.from(groups.values());
    if (groupList.length > 0) {
      const batchController = new AbortController();
      const parentSignal = reqCtx.signal;
      const onParentAbort = () => {
        batchController.abort(parentSignal.reason);
      };
      if (parentSignal) {
        if (parentSignal.aborted) {
          batchController.abort(parentSignal.reason);
        } else {
          parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
      }

      let groupResults;
      try {
        groupResults = await Promise.all(
          groupList.map(async (group) => {
            try {
              const batchRes = await git.getFilePatchesBatch(
                group.targetRoot,
                group.baseSha,
                group.headRef,
                group.items,
                {
                  includeUncommitted: group.includeUncommitted,
                  signal: batchController.signal,
                },
              );
              return { group, batchRes };
            } catch (err) {
              if (!batchController.signal.aborted) {
                batchController.abort(err);
              }
              throw err;
            }
          }),
        );
      } finally {
        if (parentSignal) {
          parentSignal.removeEventListener('abort', onParentAbort);
        }
      }

      for (const { group, batchRes } of groupResults) {
        for (const item of group.items) {
          const entry = batchRes[item.key];
          if (!entry) continue;
          diffs[item.key] = {
            path: entry.path,
            worktreePath: group.verifiedWorktreePath ?? null,
            patch: entry.patch,
            isBinary: entry.isBinary,
            truncated: entry.truncated,
          };
        }
      }
    }

    return { diffs };
  });

  // 6. POST /api/review/plan-artifact
  registerPost('/api/review/plan-artifact', async (data) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    if (!conversationId) {
      throw new HttpError(400, 'conversationId is required');
    }
    const name = requireNonEmptyString(data.name, 'name');
    if (!ALLOWED_PLAN_ARTIFACTS.has(name)) {
      throw new HttpError(400, `Unsupported plan artifact: ${name}`);
    }

    const artifact = swarm.readPlanArtifact(conversationId, name);
    if (!artifact) {
      throw new HttpError(404, `Artifact not found: ${name}`);
    }
    return artifact;
  });

  // 7. POST /api/review/base-ref
  registerPost('/api/review/base-ref', async (data, reqCtx = {}) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    if (reqCtx.signal?.aborted) throw createAbortError();
    let baseRef = null;
    if (data.baseRef !== null && data.baseRef !== undefined && data.baseRef !== '') {
      if (typeof data.baseRef !== 'string') {
        throw new HttpError(400, 'baseRef must be a string or null');
      }
      baseRef = data.baseRef.trim();
      git.assertSafeRef(baseRef, 'baseRef');
      if (baseRef !== git.EMPTY_TREE_SHA && typeof git.resolveCommitOrNull === 'function') {
        const resolved = await git.resolveCommitOrNull(realRepoRoot, baseRef, {
          signal: reqCtx.signal,
        });
        if (reqCtx.signal?.aborted) throw createAbortError();
        if (!resolved) {
          throw new HttpError(400, `Unknown git ref or commit: ${baseRef}`);
        }
      }
    }

    const updated = await state.saveBaseRefOverride(realRepoRoot, branch, baseRef);
    hub.notifyMutation({ scope: 'git', repoRoot: realRepoRoot });
    return { ok: true, baseRefOverride: updated.baseRefOverride };
  });

  // 8. POST /api/review/viewed
  registerPost('/api/review/viewed', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const filePath = requireNonEmptyString(data.filePath, 'filePath');
    const shaOrHash =
      typeof data.shaOrHash === 'string' ? data.shaOrHash : String(data.shaOrHash ?? '');
    const viewed = Boolean(data.viewed);

    const updated = await state.setFileViewed(realRepoRoot, branch, filePath, {
      shaOrHash,
      viewed,
    });
    hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    return { ok: true, viewed: updated.viewed };
  });

  // 9. POST /api/review/comments/add
  registerPost('/api/review/comments/add', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const body = requireNonEmptyString(data.body, 'body');
    const filePath = typeof data.filePath === 'string' ? data.filePath : '';
    const side = data.side === 'deletions' ? 'deletions' : 'additions';
    const lineNumber =
      Number.isInteger(data.lineNumber) && data.lineNumber >= 0 ? data.lineNumber : 0;

    const comment = await state.addComment(realRepoRoot, branch, {
      filePath,
      side,
      lineNumber,
      ...(typeof data.endLineNumber === 'number' && Number.isFinite(data.endLineNumber)
        ? { endLineNumber: data.endLineNumber }
        : {}),
      quote: typeof data.quote === 'string' ? data.quote : '',
      anchor: {
        before: Array.isArray(data.anchor?.before) ? data.anchor.before : [],
        after: Array.isArray(data.anchor?.after) ? data.anchor.after : [],
      },
      body,
    });
    hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    return { comment };
  });

  // 10. POST /api/review/comments/update
  registerPost('/api/review/comments/update', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const id = requireNonEmptyString(data.id, 'id');
    const patch = {};
    if (data.body !== undefined) {
      if (typeof data.body !== 'string') throw new HttpError(400, 'body must be a string');
      patch.body = data.body;
    }
    if (data.resolved !== undefined) {
      if (typeof data.resolved !== 'boolean')
        throw new HttpError(400, 'resolved must be a boolean');
      patch.resolved = data.resolved;
    }

    const comment = await state.updateComment(realRepoRoot, branch, id, patch);
    hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    return { comment };
  });

  // 11. POST /api/review/comments/delete
  registerPost('/api/review/comments/delete', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const id = requireNonEmptyString(data.id, 'id');

    const deleted = await state.deleteComment(realRepoRoot, branch, id);
    if (!deleted) {
      throw new HttpError(404, `Comment not found: ${id}`);
    }
    hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    return { ok: true };
  });

  // 11a. POST /api/review/comments/triage
  registerPost('/api/review/comments/triage', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const id = requireNonEmptyString(data.id, 'id');
    const action = requireNonEmptyString(data.action, 'action');
    const payload = { action };
    if (data.body !== undefined) {
      if (typeof data.body !== 'string') throw new HttpError(400, 'body must be a string');
      payload.body = data.body;
    }

    const comment = await state.triageComment(realRepoRoot, branch, id, payload);
    hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    return { comment };
  });

  // 11b. POST /api/review/comments/triage-bulk
  registerPost('/api/review/comments/triage-bulk', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const action = requireNonEmptyString(data.action, 'action');
    const opts = { action };
    if (data.source !== undefined && data.source !== null) {
      if (typeof data.source !== 'string') throw new HttpError(400, 'source must be a string');
      opts.source = data.source;
    }
    if (data.severity !== undefined && data.severity !== null) {
      if (typeof data.severity !== 'string') throw new HttpError(400, 'severity must be a string');
      opts.severity = data.severity;
    }

    const result = await state.bulkTriageComments(realRepoRoot, branch, opts);
    if (result.updatedCount > 0) {
      hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    }
    return result;
  });

  // 11c. POST /api/review/context-file
  registerPost('/api/review/context-file', async (data, reqCtx) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);
    const filePath = requireNonEmptyString(data.filePath, 'filePath');
    if (path.isAbsolute(filePath)) {
      throw new HttpError(403, 'filePath must be relative to the repository root');
    }
    const guard = makeGuard(conversationId, [], [realRepoRoot]);
    guard.assertAllowedPath(path.resolve(realRepoRoot, filePath), 'workspace');

    const blobRes = await git.readFileBlob(realRepoRoot, null, 'HEAD', filePath, {
      side: 'new',
      includeUncommitted: true,
      maxBytes: MAX_CONTEXT_FILE_BYTES,
      signal: reqCtx.signal,
    });

    if (blobRes.status === 'missing' || blobRes.status === 'non_regular') {
      return {
        path: filePath,
        contents: null,
        sizeBytes: 0,
        isBinary: false,
        truncated: false,
        missing: true,
      };
    }
    if (blobRes.status === 'too_large') {
      return {
        path: filePath,
        contents: null,
        sizeBytes: blobRes.byteLength,
        isBinary: false,
        truncated: true,
        missing: false,
      };
    }
    if (hasBinaryBytes(blobRes.buffer)) {
      return {
        path: filePath,
        contents: null,
        sizeBytes: blobRes.byteLength,
        isBinary: true,
        truncated: false,
        missing: false,
      };
    }

    return {
      path: filePath,
      contents: blobRes.buffer.toString('utf8'),
      sizeBytes: blobRes.byteLength,
      isBinary: false,
      truncated: false,
      missing: false,
    };
  });

  // 11b. POST /api/review/models
  registerPost('/api/review/models', async (data) => {
    const refresh = data.refresh === true;
    if (typeof agent.listModels === 'function') {
      return agent.listModels({ refresh });
    }
    return {
      models: [],
      tiers: DEFAULT_MODEL_TIERS.map((tier) => ({ ...tier })),
      source: 'fallback',
      cachedAt: null,
      error: null,
    };
  });

  // 11c. POST /api/review/preferences
  registerPost('/api/review/preferences', async () => {
    if (!preferences) {
      return cloneDefaultPreferences();
    }
    return preferences.load();
  });

  // 11d. POST /api/review/preferences/update
  registerPost('/api/review/preferences/update', async (data) => {
    if (!preferences) {
      validatePreferencesPatch(data);
      throw new HttpError(503, 'Preferences persistence is unavailable');
    }
    return preferences.update(data);
  });

  // 12. POST /api/review/rounds/send
  registerPost('/api/review/rounds/send', async (data, reqCtx) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const mode = requireNonEmptyString(data.mode, 'mode');
    if (!ALLOWED_SEND_MODES.has(mode)) {
      throw new HttpError(400, `Unsupported mode: ${mode}`);
    }

    let target;
    let model;
    if (mode !== 'copy') {
      const rawTarget = data.target === undefined ? 'current' : data.target;
      if (typeof rawTarget !== 'string' || !VALID_DISPATCH_TARGETS.includes(rawTarget)) {
        throw new HttpError(
          400,
          `Invalid dispatch target: expected one of ${VALID_DISPATCH_TARGETS.join(', ')}`,
          { code: 'INVALID_PREFERENCE' },
        );
      }
      target = rawTarget;
      model = normalizeModelId(data.model);

      if (target === 'current' && !conversationId) {
        throw new HttpError(400, 'conversationId is required to send review to agent');
      }
    }

    await state.ingestPendingRoundResults(realRepoRoot, branch);

    if (mode !== 'copy') {
      const currentBranchState = state.loadBranchState(realRepoRoot, branch);
      let openEntry = null;
      if (target === 'current') {
        openEntry = state.getOpenRoundForConversation(conversationId);
        if (openEntry?.repoRoot && openEntry?.branch) {
          const currentKey = env.normalizeRepoKey(realRepoRoot, branch);
          if (
            openEntry.repoHash !== currentKey.repoHash ||
            openEntry.branchSlug !== currentKey.branchSlug
          ) {
            await state.ingestPendingRoundResults(openEntry.repoRoot, openEntry.branch);
            openEntry = state.getOpenRoundForConversation(conversationId);
          }
        }
      }
      if (
        openEntry ||
        currentBranchState.rounds.some((r) => r.status === 'open' || r.status === 'awaiting_reply')
      ) {
        throw new HttpError(409, 'An open review round already exists for this conversation', {
          code: 'OPEN_ROUND_EXISTS',
        });
      }
    }

    const detected = await git.detectGitRoots([realRepoRoot]);
    const activeRepo = detected.find((r) => r.repoRoot === realRepoRoot) ?? detected[0] ?? null;
    const preReviewSha = activeRepo?.headSha ?? null;
    const unbornHead = preReviewSha === null ? await git.isUnbornHead(realRepoRoot) : false;

    let diffFilePaths;
    if (
      typeof git.resolveBaseRef === 'function' &&
      typeof git.getBranchDiffSummary === 'function'
    ) {
      const branchStateForDiff = state.loadBranchState(realRepoRoot, branch);
      const resolvedBase = await resolveBaseRefCached(
        realRepoRoot,
        branch,
        preReviewSha,
        {
          overrideBaseRef: branchStateForDiff.baseRefOverride ?? undefined,
          recordedBaseSha: branchStateForDiff.recordedBaseSha ?? undefined,
          includeAvailableRefs: false,
          headSha: preReviewSha,
          branch,
          signal: reqCtx.signal,
        },
        true,
      );
      const diffSummary = await getBranchDiffSummaryCached(
        realRepoRoot,
        branch,
        preReviewSha,
        resolvedBase.baseSha,
        {
          includeUncommitted: true,
          headSha: preReviewSha,
          includeNumstat: false,
          skipContentHash: true,
          signal: reqCtx.signal,
        },
        true,
      );
      diffFilePaths = new Set(diffSummary.files.map((f) => f.path));
    }

    const isNewTarget = mode !== 'copy' && target === 'new';
    const { round, markdown } = await state.createReviewRound(realRepoRoot, branch, {
      conversationId: isNewTarget ? null : conversationId,
      mode,
      preReviewSha,
      unbornHead,
      commentIds: Array.isArray(data.commentIds) ? data.commentIds : undefined,
      generalNote: typeof data.generalNote === 'string' ? data.generalNote : '',
      registerOpen: mode !== 'copy' && !isNewTarget,
      rejectIfOpen: mode !== 'copy',
      diffFilePaths,
      ...(mode !== 'copy' ? { model, target } : {}),
    });

    if (mode === 'copy') {
      hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
      return { round, markdown, dispatched: false };
    }

    const updatedState = state.loadBranchState(realRepoRoot, branch);
    const commentCount = updatedState.comments.filter(
      (c) => isTopLevelComment(c) && c.roundId === round.roundId,
    ).length;

    if (isNewTarget) {
      let startResult;
      try {
        if (typeof agent.startReviewConversation !== 'function') {
          throw new Error('Starting a new review conversation is not supported');
        }
        startResult = await agent.startReviewConversation({
          mode,
          roundId: round.roundId,
          roundMdPath: round.exportMdPath,
          commentCount,
          repoRoot: realRepoRoot,
          branch,
          model,
          sourceConversationId: conversationId,
        });
      } catch (err) {
        await state.markRoundFailed(realRepoRoot, branch, null, round.roundId);
        hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
        throw new HttpError(500, err?.message || 'Failed to start review conversation');
      }

      const rawTargetConvId = startResult?.conversationId ?? null;
      const targetConversationId = env.isValidConversationId(rawTargetConvId)
        ? rawTargetConvId
        : null;
      let updatedRound = null;
      if (targetConversationId) {
        try {
          updatedRound = await state.registerOpenRound(
            realRepoRoot,
            branch,
            targetConversationId,
            round.roundId,
            { preReviewSha, unbornHead },
          );
        } catch (err) {
          console.warn(
            '[agy-review-board] Failed to register open round after new-conversation dispatch:',
            err instanceof Error ? err.message : String(err),
          );
          updatedRound = null;
        }
      }

      hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
      return {
        round: updatedRound ?? round,
        markdown,
        dispatched: true,
        targetConversationId,
      };
    }

    try {
      await agent.sendReviewMessage(conversationId, {
        mode,
        roundId: round.roundId,
        roundMdPath: round.exportMdPath,
        commentCount,
        repoRoot: realRepoRoot,
        branch,
        model,
      });
    } catch (err) {
      await state.markRoundFailed(realRepoRoot, branch, conversationId, round.roundId);
      hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
      throw new HttpError(500, err?.message || 'Failed to send review message');
    }

    hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    return { round, markdown, dispatched: true };
  });

  // 13. POST /api/review/rounds/update
  registerPost('/api/review/rounds/update', async (data, reqCtx) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const roundId = requireNonEmptyString(data.roundId, 'roundId');
    const action = requireNonEmptyString(data.action, 'action');
    if (!ALLOWED_ROUND_ACTIONS.has(action)) {
      throw new HttpError(400, `Unsupported action: ${action}`);
    }

    await state.ingestPendingRoundResults(realRepoRoot, branch);

    if (action === 'close') {
      const branchState = state.loadBranchState(realRepoRoot, branch);
      const existingRound = branchState.rounds.find((r) => r.roundId === roundId);
      if (!existingRound) {
        throw new HttpError(404, `Round not found: ${roundId}`);
      }

      let keepShas = Array.isArray(data.keepShas) ? data.keepShas : undefined;
      let postReviewSha = data.postReviewSha;

      if (
        (existingRound.status === 'open' || existingRound.status === 'awaiting_reply') &&
        keepShas === undefined
      ) {
        const commits = await git.listCommits(realRepoRoot, existingRound.preReviewSha, 'HEAD', {
          signal: reqCtx.signal,
        });
        keepShas = commits.map((c) => c.sha);
        if (postReviewSha === undefined) {
          postReviewSha = keepShas.at(-1) ?? existingRound.preReviewSha;
        }
      }

      const result = await state.closeOrReclassifyRound(realRepoRoot, branch, roundId, {
        action: 'close',
        keepShas,
        postReviewSha,
      });
      hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
      return result;
    }

    if (!ALLOWED_RECLASSIFY_KINDS.has(data.reclassifyKind)) {
      throw new HttpError(400, `Unsupported reclassifyKind: ${String(data.reclassifyKind)}`);
    }

    const result = await state.closeOrReclassifyRound(realRepoRoot, branch, roundId, {
      action: 'reclassify',
      keepShas: Array.isArray(data.keepShas) ? data.keepShas : [],
      reclassifyKind: data.reclassifyKind,
      postReviewSha: data.postReviewSha,
    });
    hub.notifyMutation({ scope: 'state', repoRoot: realRepoRoot });
    return result;
  });

  function registerSseStream(
    route,
    { eventName, buildData, rebuildStateOnly, rebuildWorktreesOnly, extractMeta },
  ) {
    streamRoutes.set(route, async (data = {}, ctx) => {
      const { res, signal, startStream } = ctx;
      const body = data && typeof data === 'object' ? data : {};
      const conversationId = normalizeOptionalConversationId(env, body.conversationId);
      let validatedRepoRoot = null;
      if (body.repoRoot !== undefined && body.repoRoot !== null && body.repoRoot !== '') {
        validatedRepoRoot = assertRegisteredRepo(body.repoRoot, conversationId);
      }
      if (eventName === 'snapshot') {
        normalizeCompareRoundPoint(body.compareRoundPoint);
      }

      const lastEtag =
        typeof body.lastEtag === 'string' && body.lastEtag.length > 0 ? body.lastEtag : null;

      let streamReady = false;
      let dirtyWhileHydrating = false;
      let cleanedUp = false;
      let headersSent = false;
      let lastSentEtag = null;
      let sse = null;
      let inFlightController = null;
      let inFlightScopes = null;
      let inFlightDegraded = false;
      let cachedStreamData = null;
      const pendingScopes = new Set();
      let pendingDegraded = false;
      let sub = null;

      const onSignalAbort = () => cleanup();

      const cleanup = ({ shuttingDown = false } = {}) => {
        if (cleanedUp) return;
        cleanedUp = true;
        cachedStreamData = null;
        pendingScopes.clear();
        pendingDegraded = false;
        inFlightScopes = null;
        inFlightDegraded = false;
        if (sse) {
          sse.close();
          sse = null;
        }
        if (sub) {
          sub.unsubscribe();
          sub = null;
        }
        if (inFlightController) {
          inFlightController.abort();
          inFlightController = null;
        }
        signal.removeEventListener('abort', onSignalAbort);
        activeStreamCleanups.delete(cleanup);
        if (!res.writableEnded && !res.destroyed) {
          if (shuttingDown && !headersSent && !res.headersSent) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Server shutting down' }));
          } else if (headersSent || res.headersSent) {
            res.end();
          }
        }
      };

      const canRunStateOnly = (scopes, degraded) => {
        if (typeof rebuildStateOnly !== 'function') return false;
        if (degraded || !cachedStreamData?.activeRepo?.repoRoot) return false;
        if (scopes.size === 0) return false;
        for (const scope of scopes) {
          if (scope !== 'state') return false;
        }
        if (
          typeof hub.hasActiveWatch !== 'function' ||
          !hub.hasActiveWatch(cachedStreamData.activeRepo.repoRoot)
        ) {
          return false;
        }
        const currentEpoch = repoEpoch.get(cachedStreamData.activeRepo.repoRoot) ?? 0;
        return currentEpoch === cachedStreamData.repoEpoch;
      };

      const canRunWorktreesOnly = (scopes, degraded) => {
        if (typeof rebuildWorktreesOnly !== 'function') return false;
        if (degraded || !cachedStreamData?.activeRepo?.repoRoot) return false;
        if (!Array.isArray(cachedStreamData.worktrees) || cachedStreamData.worktrees.length === 0) {
          return false;
        }
        if (scopes.size === 0) return false;
        let hasWorktreeScope = false;
        for (const scope of scopes) {
          if (scope === 'worktree') {
            hasWorktreeScope = true;
          } else if (scope !== 'state') {
            return false;
          }
        }
        if (!hasWorktreeScope) return false;
        if (
          typeof hub.hasActiveWatch !== 'function' ||
          !hub.hasActiveWatch(cachedStreamData.activeRepo.repoRoot)
        ) {
          return false;
        }
        if (typeof hub.hasActiveWorktreeWatch !== 'function') {
          return false;
        }
        for (const wt of cachedStreamData.worktrees) {
          if (!wt?.worktreePath || !hub.hasActiveWorktreeWatch(wt.worktreePath)) {
            return false;
          }
        }
        const currentEpoch = repoEpoch.get(cachedStreamData.activeRepo.repoRoot) ?? 0;
        return currentEpoch === cachedStreamData.repoEpoch;
      };

      const scheduleRecompute = () => {
        if (cleanedUp || signal.aborted) return;
        if (inFlightController) {
          if (inFlightScopes) {
            for (const scope of inFlightScopes) {
              pendingScopes.add(scope);
            }
          }
          if (inFlightDegraded) {
            pendingDegraded = true;
          }
          inFlightController.abort();
        }
        const runScopes = new Set(pendingScopes);
        const runDegraded = pendingDegraded;
        pendingScopes.clear();
        pendingDegraded = false;

        const ctrl = new AbortController();
        inFlightController = ctrl;
        inFlightScopes = runScopes;
        inFlightDegraded = runDegraded;

        const reqBody = {
          ...body,
          conversationId,
          repoRoot: validatedRepoRoot ?? body.repoRoot,
        };
        delete reqBody.etag;

        let usedStateOnlyFastPath = false;

        Promise.resolve()
          .then(async () => {
            if (cleanedUp || ctrl.signal.aborted) return null;
            if (canRunStateOnly(runScopes, runDegraded)) {
              const fastResult = rebuildStateOnly(reqBody, cachedStreamData);
              if (fastResult) {
                usedStateOnlyFastPath = true;
                return fastResult;
              }
            }
            if (canRunWorktreesOnly(runScopes, runDegraded)) {
              const fastResult = await rebuildWorktreesOnly(reqBody, cachedStreamData, {
                signal: ctrl.signal,
              });
              if (fastResult) {
                return fastResult;
              }
            }
            return buildData(reqBody, { signal: ctrl.signal, useGitCache: true });
          })
          .then((result) => {
            if (!result || cleanedUp || ctrl.signal.aborted) return;
            cachedStreamData = result.streamCache ?? null;
            const skipTargetUpdate =
              usedStateOnlyFastPath &&
              typeof sub?.hasPendingPromotion === 'function' &&
              !sub.hasPendingPromotion();
            if (sub && !skipTargetUpdate) {
              const meta = extractMeta(result, conversationId);
              sub.updateTargets({
                repoRoot: meta.repoRoot,
                reviewDir: meta.reviewDir,
                stateDir: meta.stateDir,
                brainDir: meta.brainDir,
                worktreePaths: meta.worktreePaths,
              });
            }
            if (result.etag !== lastSentEtag) {
              if (!sse?.send(eventName, result.payload, hub.getRevision())) {
                cleanup();
                return;
              }
              lastSentEtag = result.etag;
            }
          })
          .catch((err) => {
            if (cleanedUp || ctrl.signal.aborted) return;
            if (headersSent && !res.writableEnded && !res.destroyed) {
              sse?.send('error', { error: err?.message || 'Stream error' });
            }
            cleanup();
          })
          .finally(() => {
            if (inFlightController === ctrl) {
              inFlightController = null;
              inFlightScopes = null;
              inFlightDegraded = false;
            }
          });
      };

      activeStreamCleanups.add(cleanup);
      signal.addEventListener('abort', onSignalAbort, { once: true });

      sub = hub.subscribe(
        {
          repoRoot: validatedRepoRoot,
          conversationId,
          dataDir,
          reviewDir: null,
          stateDir: null,
          brainDir: resolveBrainDir(conversationId),
          worktreePaths: [],
        },
        (event) => {
          if (cleanedUp) return;
          if (event?.degraded || !Array.isArray(event?.scopes) || event.scopes.length === 0) {
            pendingDegraded = true;
          } else {
            for (const scope of event.scopes) {
              pendingScopes.add(scope);
            }
          }
          if (!streamReady) {
            dirtyWhileHydrating = true;
            return;
          }
          scheduleRecompute();
        },
      );

      if (signal.aborted) {
        cleanup();
        return;
      }

      const initCtrl = new AbortController();
      inFlightController = initCtrl;
      const onInitSignalAbort = () => initCtrl.abort();
      signal.addEventListener('abort', onInitSignalAbort, { once: true });

      let initialResult;
      try {
        const initBody = {
          ...body,
          conversationId,
          repoRoot: validatedRepoRoot ?? body.repoRoot,
        };
        delete initBody.etag;
        initialResult = await buildData(initBody, { signal: initCtrl.signal, useGitCache: true });
      } catch (err) {
        if (cleanedUp) {
          return;
        }
        cleanup();
        throw err;
      } finally {
        signal.removeEventListener('abort', onInitSignalAbort);
        if (inFlightController === initCtrl) {
          inFlightController = null;
        }
      }

      if (cleanedUp || signal.aborted) {
        cleanup();
        return;
      }

      cachedStreamData = initialResult.streamCache ?? null;

      const initMeta = extractMeta(initialResult, conversationId);
      sub.updateTargets({
        repoRoot: initMeta.repoRoot,
        reviewDir: initMeta.reviewDir,
        stateDir: initMeta.stateDir,
        brainDir: initMeta.brainDir,
        worktreePaths: initMeta.worktreePaths,
      });

      startStream?.();
      sse = initSseStream(res, {
        keepaliveMs: sseKeepaliveMs,
        onError: () => cleanup(),
      });
      headersSent = true;

      const rev = hub.getRevision();
      const wrote =
        lastEtag !== null && lastEtag === initialResult.etag
          ? sse.send('unchanged', { etag: initialResult.etag, rev }, rev)
          : sse.send(eventName, initialResult.payload, rev);
      if (!wrote) {
        cleanup();
        return;
      }
      lastSentEtag = initialResult.etag;

      streamReady = true;
      if (dirtyWhileHydrating) {
        dirtyWhileHydrating = false;
        scheduleRecompute();
      }
    });
  }

  // SSE: POST /api/review/stream
  registerSseStream('/api/review/stream', {
    eventName: 'snapshot',
    buildData: buildReviewSnapshot,
    rebuildStateOnly: rebuildReviewSnapshotFromCache,
    rebuildWorktreesOnly: rebuildReviewSnapshotWorktreesFromCache,
    extractMeta: (result, conversationId) => ({
      repoRoot: result.activeRepo?.repoRoot ?? null,
      reviewDir: resolveReviewDir(result.activeRepo),
      stateDir: resolveStateDir(result.activeRepo),
      brainDir: resolveBrainDir(conversationId),
      worktreePaths: result.worktreePaths ?? [],
    }),
  });

  // SSE: POST /api/launcher/stream
  registerSseStream('/api/launcher/stream', {
    eventName: 'summary',
    buildData: buildLauncherSummary,
    rebuildStateOnly: rebuildLauncherSummaryFromCache,
    extractMeta: (result, conversationId) => ({
      repoRoot: result.activeRepo?.repoRoot ?? null,
      reviewDir: resolveReviewDir(result.activeRepo),
      stateDir: resolveStateDir(result.activeRepo),
      brainDir: resolveBrainDir(conversationId),
      worktreePaths: [],
    }),
  });

  function close() {
    for (const cleanup of [...activeStreamCleanups]) {
      cleanup({ shuttingDown: true });
    }
    activeStreamCleanups.clear();
    unsubInvalidation();
    unsubWorktreeInvalidation();
    if (ownsChangeHub) {
      hub.close();
    }
    baseRefCache.clear();
    diffSummaryCache.clear();
    repoEpoch.clear();
    worktreeEpoch.clear();
    worktreeCache.clear();
    worktreeChangesCache.clear();
    syncedProvenanceSig.clear();
    inFlight.clear();
  }

  return { staticRoutes, resolveStaticRoute, postRoutes, streamRoutes, close };
}
