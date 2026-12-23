import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_PLAN_ARTIFACTS = new Set([
  'implementation_plan.md',
  'design_spec.md',
  'walkthrough.md',
]);
const ALLOWED_SEND_MODES = new Set(['quick-fix', 'plan', 'copy']);
const ALLOWED_ROUND_ACTIONS = new Set(['close', 'reclassify']);
const ALLOWED_RECLASSIFY_KINDS = new Set(['one-off', 'plan']);
const MAX_STATIC_ASSET_BYTES = 10 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const INACTIVE_SWARM_STATE = {
  active: false,
  signature: 'none',
  snapshot: null,
  summary: null,
  provenance: { baseSha: null, landed: [] },
  deltaEntries: [],
  latestSeq: 0,
};

export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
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

function isWithinDir(realTarget, realDir) {
  if (realDir === path.sep) return realTarget.startsWith(path.sep);
  return realTarget === realDir || realTarget.startsWith(realDir + path.sep);
}

function makeStaticHandler(filePath, contentType, cacheControl) {
  return () => {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_STATIC_ASSET_BYTES) {
      throw new HttpError(413, 'Static asset exceeds size limit');
    }
    return {
      status: 200,
      contentType,
      headers: { 'Cache-Control': cacheControl },
      body: fs.readFileSync(filePath),
    };
  };
}

function registerDistFiles(staticRoutes, distDir, tryRealpathFn) {
  if (!distDir || typeof distDir !== 'string') return;
  const realDistDir = tryRealpathFn(distDir);
  if (!realDistDir) return;

  const indexPath = path.join(realDistDir, 'index.html');
  let indexStat;
  try {
    indexStat = fs.statSync(indexPath);
  } catch {
    return;
  }
  if (!indexStat.isFile() || indexStat.size > MAX_STATIC_ASSET_BYTES) return;

  const indexHandler = makeStaticHandler(indexPath, 'text/html; charset=utf-8', 'no-store');
  staticRoutes.set('/review', indexHandler);
  staticRoutes.set('/review/', indexHandler);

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
      if (!realFullPath || !isWithinDir(realFullPath, realDistDir)) continue;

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
      if (!Object.prototype.hasOwnProperty.call(MIME_TYPES, ext)) continue;
      if (stat.size > MAX_STATIC_ASSET_BYTES) continue;

      const relPosix = path.relative(realDistDir, realFullPath).split(path.sep).join('/');
      if (relPosix === 'index.html') continue;

      const isHashedAsset = relPosix.startsWith('assets/');
      const cacheControl = isHashedAsset
        ? 'public, max-age=31536000, immutable'
        : 'no-store';
      staticRoutes.set(
        `/review/${relPosix}`,
        makeStaticHandler(realFullPath, getMimeType(realFullPath), cacheControl),
      );
    }
  }

  walk(realDistDir);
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

function errorToResponse(err) {
  if (err instanceof HttpError) {
    return jsonResponse(err.status, { error: err.message });
  }
  if (err && err.code === 'EACCES_PATH') {
    return jsonResponse(403, { error: err.message || 'Path access denied' });
  }
  if (err && (err.code === 'INVALID_REF' || err.code === 'EINVAL')) {
    return jsonResponse(400, { error: err.message || 'Invalid request' });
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
const MAX_PROVENANCE_CACHE_ENTRIES = 64;

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function coalesceInFlight(map, key, fn) {
  const existing = map.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(fn);
  map.set(key, promise);
  promise.finally(() => {
    if (map.get(key) === promise) {
      map.delete(key);
    }
  });
  return promise;
}

/**
 * Creates framework-agnostic static and authenticated POST API route descriptors.
 *
 * @param {{
 *   env: typeof import('./env.mjs'),
 *   git: typeof import('./git.mjs'),
 *   swarm: ReturnType<typeof import('./swarm.mjs').createSwarmWatcher>,
 *   state: ReturnType<typeof import('./state.mjs').createStateStore>,
 *   agent: { sendReviewMessage: Function },
 *   getPort: () => number,
 *   uiToken?: string,
 *   launcherDir?: string,
 *   distDir?: string,
 *   dataDir?: string | null,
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
}) {
  const staticRoutes = new Map();
  const postRoutes = new Map();

  // Register static launcher files only if they exist.
  if (launcherDir && typeof launcherDir === 'string') {
    const launcherEntries = [
      { route: '/', file: 'index.html', contentType: 'text/html; charset=utf-8' },
      { route: '/launcher.css', file: 'launcher.css', contentType: 'text/css; charset=utf-8' },
      { route: '/launcher.js', file: 'launcher.js', contentType: 'application/javascript; charset=utf-8' },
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

  // Register built /review assets only when distDir/index.html exists.
  registerDistFiles(staticRoutes, distDir, env.tryRealpath);

  // Cache appDataDir once at router initialization.
  const cachedAppDataDir = typeof env.resolveAppDataDir === 'function' ? env.resolveAppDataDir() : null;
  const inFlight = new Map();
  const worktreeCache = new Map();
  const syncedProvenanceSig = new Map();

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
    const dir = path.dirname(contextPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${contextPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(serialized, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, contextPath);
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
      const mergedRepos = activeRepo && !repos.some((r) => r.repoRoot === activeRepo.repoRoot)
        ? [...repos, activeRepo]
        : repos;
      return { repos: mergedRepos, activeRepo };
    }

    return { repos, activeRepo: repos[0] ?? null };
  }

  function readSwarmSafe(conversationId, opts) {
    if (!conversationId) return INACTIVE_SWARM_STATE;
    return swarm.readSwarmState(conversationId, opts);
  }

  function resolveOpenReviewRound(conversationId, repoRoot, branch, branchState) {
    if (!branchState) return null;
    const { repoHash, branchSlug } = env.normalizeRepoKey(repoRoot, branch);
    const openEntry = conversationId ? state.getOpenRoundForConversation(conversationId) : null;
    if (openEntry && openEntry.repoHash === repoHash && openEntry.branchSlug === branchSlug) {
      const matched = branchState.rounds.find(
        (r) =>
          r.roundId === openEntry.roundId &&
          (r.status === 'open' || r.status === 'awaiting_reply'),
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
    const baseSha = rawBase ? shaMap.get(rawBase) ?? null : null;
    const landed = swarmState.provenance.landed
      .filter((item) => item?.sha && shaMap.has(item.sha))
      .map((item) => ({
        ...item,
        sha: shaMap.get(item.sha),
      }));
    if (baseSha || landed.length > 0) {
      branchState = state.mergeSwarmProvenance(repoRoot, branch, conversationId, {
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

  async function collectLiveWorktrees(repoRoot, baseSha, swarmState) {
    if (!swarmState?.active || !swarmState?.snapshot?.members) {
      return [];
    }

    const coalesceKey = `worktrees:${repoRoot}\0${baseSha ?? ''}\0${swarmState?.signature ?? ''}`;
    return coalesceInFlight(inFlight, coalesceKey, async () => {
      const verified = await listVerifiedWorktreesCached(repoRoot);
      const realMainRoot = env.tryRealpath(repoRoot) ?? path.resolve(repoRoot);
      const verifiedMap = new Map();
      for (const wt of verified) {
        if (wt.bare || !wt.path) continue;
        const realWt = env.tryRealpath(wt.path) ?? path.resolve(wt.path);
        if (realWt === realMainRoot) continue;
        verifiedMap.set(realWt, { ...wt, path: realWt });
      }
      if (verifiedMap.size === 0) return [];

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

      const settled = await Promise.all(
        targets.map(async ({ memberName, verifiedWt }) => {
          const changes = await git.getWorktreeChanges(verifiedWt.path, baseSha, memberName);
          if (changes.vanished) return null;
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

      return settled.filter(Boolean);
    });
  }

  function registerPost(route, handler) {
    postRoutes.set(route, async (data = {}) => {
      try {
        const result = await handler(data && typeof data === 'object' ? data : {});
        return jsonResponse(200, result);
      } catch (err) {
        return errorToResponse(err);
      }
    });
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

    return { ok: true, conversationId, repos };
  });

  // 2. POST /api/launcher/summary
  registerPost('/api/launcher/summary', async (data) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const { repos, activeRepo } = await resolveReposAndActive(conversationId, data.repoRoot);
    const swarmState = readSwarmSafe(conversationId, { includeEntries: false });

    if (!activeRepo) {
      const openEntry = conversationId ? state.getOpenRoundForConversation(conversationId) : null;
      const etag = sha256Hex([null, [], swarmState.signature, 'no-repo', openEntry?.roundId ?? null]);
      if (typeof data.etag === 'string' && data.etag === etag) {
        return { unchanged: true, etag };
      }
      return {
        unchanged: false,
        etag,
        conversationId,
        repos,
        activeRepo: null,
        changedFileCount: 0,
        unresolvedCommentCount: 0,
        swarmSummary: swarmState.summary,
        openRound: null,
      };
    }

    const branchState = await syncSwarmProvenance(
      activeRepo.repoRoot,
      activeRepo.branch,
      conversationId,
      swarmState,
    );
    const summaryKey = `summary:${activeRepo.repoRoot}\0${activeRepo.branch}\0${activeRepo.headSha ?? ''}\0${branchState.baseRefOverride ?? ''}\0${branchState.recordedBaseSha ?? ''}`;
    const { baseRefInfo, diffSummary } = await coalesceInFlight(inFlight, summaryKey, async () => {
      const resolvedBase = await git.resolveBaseRef(activeRepo.repoRoot, {
        overrideBaseRef: branchState.baseRefOverride ?? undefined,
        recordedBaseSha: branchState.recordedBaseSha ?? undefined,
        includeAvailableRefs: false,
        headSha: activeRepo.headSha,
        branch: activeRepo.branch,
      });
      const summary = await git.getBranchDiffSummary(activeRepo.repoRoot, resolvedBase.baseSha, 'HEAD', {
        includeUncommitted: true,
        headSha: activeRepo.headSha,
        includeNumstat: false,
        skipContentHash: true,
      });
      return { baseRefInfo: resolvedBase, diffSummary: summary };
    });
    const openRound = resolveOpenReviewRound(
      conversationId,
      activeRepo.repoRoot,
      activeRepo.branch,
      branchState,
    );
    const stateSig = state.getStateSignature(activeRepo.repoRoot, activeRepo.branch);

    const etag = sha256Hex([
      activeRepo.repoRoot,
      activeRepo.branch,
      activeRepo.headSha ?? null,
      repos.map((r) => `${r.repoRoot}:${r.branch}:${r.headSha ?? ''}`),
      baseRefInfo.baseSha ?? null,
      baseRefInfo.baseRef ?? null,
      baseRefInfo.source ?? null,
      baseRefInfo.availableRefs ?? [],
      diffSummary.files.map((f) => `${f.path}:${f.status}:${f.contentHash}`),
      swarmState.signature,
      stateSig,
      openRound?.roundId ?? null,
      openRound?.status ?? null,
    ]);

    if (typeof data.etag === 'string' && data.etag === etag) {
      return { unchanged: true, etag };
    }

    const unresolvedCommentCount = branchState.comments.filter((c) => !c.resolved).length;
    return {
      unchanged: false,
      etag,
      conversationId,
      repos,
      activeRepo,
      changedFileCount: diffSummary.files.length,
      unresolvedCommentCount,
      swarmSummary: swarmState.summary,
      openRound,
    };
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

  // 4. POST /api/review/snapshot
  registerPost('/api/review/snapshot', async (data) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const compareRoundId =
      typeof data.compareRoundId === 'string' && data.compareRoundId.trim().length > 0
        ? data.compareRoundId.trim()
        : null;
    const compareRoundPoint =
      data.compareRoundPoint === 'pre' || data.compareRoundPoint === 'post'
        ? data.compareRoundPoint
        : undefined;
    const sinceSeq =
      typeof data.sinceSeq === 'number' && Number.isFinite(data.sinceSeq)
        ? data.sinceSeq
        : undefined;

    const { repos, activeRepo } = await resolveReposAndActive(conversationId, data.repoRoot);
    const swarmState = readSwarmSafe(conversationId, sinceSeq !== undefined ? { sinceSeq } : undefined);
    const artifacts = conversationId
      ? swarm.listPlanArtifacts(conversationId)
      : { implementationPlan: false, designSpec: false, walkthrough: false };

    if (!activeRepo) {
      const etag = sha256Hex([null, null, compareRoundId ?? '', compareRoundPoint ?? '', [], [], swarmState.signature, 'no-repo']);
      if (typeof data.etag === 'string' && data.etag === etag) {
        return { unchanged: true, etag };
      }
      return {
        unchanged: false,
        etag,
        conversationId,
        repos,
        activeRepo: null,
        baseRefInfo: {
          baseRef: git.EMPTY_TREE_SHA,
          baseSha: git.EMPTY_TREE_SHA,
          source: 'empty-tree',
          availableRefs: [],
        },
        commits: [],
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        worktrees: [],
        swarm: swarmState.snapshot,
        comments: [],
        rounds: [],
        openRound: null,
        viewed: {},
        artifacts,
        latestSeq: swarmState.latestSeq,
        deltaEntries: swarmState.deltaEntries,
      };
    }

    const branchState = await syncSwarmProvenance(
      activeRepo.repoRoot,
      activeRepo.branch,
      conversationId,
      swarmState,
    );

    const snapshotKey = `snapshot:${activeRepo.repoRoot}\0${activeRepo.branch}\0${activeRepo.headSha ?? ''}\0${compareRoundId ?? ''}\0${compareRoundPoint ?? ''}\0${branchState.baseRefOverride ?? ''}\0${branchState.recordedBaseSha ?? ''}\0${swarmState.signature}`;
    const { baseRefInfo, rawCommits, diffSummary, worktrees } = await coalesceInFlight(
      inFlight,
      snapshotKey,
      async () => {
        const normalBaseRefInfo = await git.resolveBaseRef(activeRepo.repoRoot, {
          overrideBaseRef: branchState.baseRefOverride ?? undefined,
          recordedBaseSha: branchState.recordedBaseSha ?? undefined,
          headSha: activeRepo.headSha,
          branch: activeRepo.branch,
        });

        let resolvedBaseRefInfo = normalBaseRefInfo;
        if (compareRoundId) {
          const targetRound = branchState.rounds.find((r) => r.roundId === compareRoundId);
          if (!targetRound) {
            throw new HttpError(404, `Round not found: ${compareRoundId}`);
          }
          const effectivePoint = compareRoundPoint ?? (targetRound.postReviewSha ? 'post' : 'pre');
          const selectedSha =
            effectivePoint === 'post'
              ? targetRound.postReviewSha ?? targetRound.preReviewSha
              : targetRound.preReviewSha;
          resolvedBaseRefInfo = {
            baseRef: `${targetRound.roundId}:${effectivePoint}`,
            baseSha: selectedSha ?? null,
            source: 'round',
            availableRefs: normalBaseRefInfo.availableRefs,
          };
        }

        const [commits, summary, liveWorktrees] = await Promise.all([
          git.listCommits(activeRepo.repoRoot, resolvedBaseRefInfo.baseSha, 'HEAD', {
            headSha: activeRepo.headSha,
          }),
          git.getBranchDiffSummary(activeRepo.repoRoot, resolvedBaseRefInfo.baseSha, 'HEAD', {
            includeUncommitted: true,
            headSha: activeRepo.headSha,
          }),
          collectLiveWorktrees(activeRepo.repoRoot, resolvedBaseRefInfo.baseSha, swarmState),
        ]);

        return {
          baseRefInfo: resolvedBaseRefInfo,
          rawCommits: commits,
          diffSummary: summary,
          worktrees: liveWorktrees,
        };
      },
    );

    const openRound = resolveOpenReviewRound(
      conversationId,
      activeRepo.repoRoot,
      activeRepo.branch,
      branchState,
    );
    const stateSig = state.getStateSignature(activeRepo.repoRoot, activeRepo.branch);
    const etag = sha256Hex([
      activeRepo.repoRoot,
      activeRepo.branch,
      activeRepo.headSha ?? null,
      repos.map((r) => `${r.repoRoot}:${r.branch}:${r.headSha ?? ''}`),
      baseRefInfo.baseSha ?? null,
      baseRefInfo.baseRef ?? null,
      baseRefInfo.source ?? null,
      baseRefInfo.availableRefs ?? [],
      compareRoundId ?? '',
      compareRoundPoint ?? '',
      diffSummary.files.map((f) => `${f.path}:${f.status}:${f.contentHash}`),
      worktrees.map((w) => `${w.worktreePath}:${w.headSha ?? ''}:${w.files.map((f) => `${f.path}:${f.status}:${f.contentHash}`).join(',')}`),
      swarmState.signature,
      stateSig,
      openRound?.roundId ?? null,
      openRound?.status ?? null,
      artifacts,
    ]);

    if (typeof data.etag === 'string' && data.etag === etag) {
      return { unchanged: true, etag };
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

    return {
      unchanged: false,
      etag,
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
      rounds: branchState.rounds,
      openRound,
      viewed: branchState.viewed,
      artifacts,
      latestSeq: swarmState.latestSeq,
      deltaEntries: swarmState.deltaEntries,
    };
  });

  // 5. POST /api/review/file-diff
  registerPost('/api/review/file-diff', async (data) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);
    const filePath = requireNonEmptyString(data.filePath, 'filePath');
    if (path.isAbsolute(filePath)) {
      throw new HttpError(403, 'filePath must be relative to the repository root');
    }

    let targetRoot = realRepoRoot;
    let verifiedWorktreePath = null;
    let scope = 'workspace';

    if (typeof data.worktreePath === 'string' && data.worktreePath.trim().length > 0) {
      const requestedWt = data.worktreePath.trim();
      if (!path.isAbsolute(requestedWt)) {
        throw new HttpError(403, 'worktreePath must be absolute');
      }
      const realRequestedWt = env.tryRealpath(requestedWt);
      if (!realRequestedWt) {
        throw new HttpError(404, 'Worktree path does not exist');
      }
      const swarmState = readSwarmSafe(conversationId);
      const allowedShareWorktrees = getActiveShareWorktreePaths(swarmState);
      if (!allowedShareWorktrees.has(realRequestedWt)) {
        throw new HttpError(403, 'Worktree is not an active share member worktree');
      }
      const verified = await listVerifiedWorktreesCached(realRepoRoot);
      const matched = verified.find((wt) => !wt.bare && (env.tryRealpath(wt.path) ?? wt.path) === realRequestedWt);
      if (!matched) {
        throw new HttpError(403, 'Worktree is not verified for repository');
      }
      verifiedWorktreePath = realRequestedWt;
      targetRoot = realRequestedWt;
      scope = 'worktree';
    }

    const guard = makeGuard(conversationId, verifiedWorktreePath ? [verifiedWorktreePath] : []);
    guard.assertAllowedPath(path.resolve(targetRoot, filePath), scope);

    let oldPath;
    if (data.oldPath !== undefined && data.oldPath !== null && data.oldPath !== '') {
      const candidateOldPath = requireNonEmptyString(data.oldPath, 'oldPath');
      if (path.isAbsolute(candidateOldPath)) {
        throw new HttpError(403, 'oldPath must be relative to the repository root');
      }
      guard.assertAllowedPath(path.resolve(targetRoot, candidateOldPath), scope);
      oldPath = candidateOldPath;
    }

    const baseSha = typeof data.baseSha === 'string' && data.baseSha.trim().length > 0 ? data.baseSha.trim() : null;
    const headRef = typeof data.headRef === 'string' && data.headRef.trim().length > 0 ? data.headRef.trim() : 'HEAD';
    const includeUncommitted = data.includeUncommitted !== undefined ? Boolean(data.includeUncommitted) : true;
    const status =
      typeof data.status === 'string' && ALLOWED_FILE_STATUSES.has(data.status)
        ? data.status
        : undefined;

    const patchRes = await git.getFilePatch(targetRoot, baseSha, headRef, filePath, {
      includeUncommitted,
      ...(oldPath !== undefined ? { oldPath } : {}),
      ...(status !== undefined ? { status } : {}),
    });

    return {
      path: patchRes.path,
      worktreePath: verifiedWorktreePath,
      patch: patchRes.patch,
      isBinary: patchRes.isBinary,
      truncated: patchRes.truncated,
    };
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
  registerPost('/api/review/base-ref', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    let baseRef = null;
    if (data.baseRef !== null && data.baseRef !== undefined && data.baseRef !== '') {
      if (typeof data.baseRef !== 'string') {
        throw new HttpError(400, 'baseRef must be a string or null');
      }
      baseRef = data.baseRef.trim();
      git.assertSafeRef(baseRef, 'baseRef');
    }

    const updated = state.saveBaseRefOverride(realRepoRoot, branch, baseRef);
    return { ok: true, baseRefOverride: updated.baseRefOverride };
  });

  // 8. POST /api/review/viewed
  registerPost('/api/review/viewed', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const filePath = requireNonEmptyString(data.filePath, 'filePath');
    const shaOrHash = typeof data.shaOrHash === 'string' ? data.shaOrHash : String(data.shaOrHash ?? '');
    const viewed = Boolean(data.viewed);

    const updated = state.setFileViewed(realRepoRoot, branch, filePath, { shaOrHash, viewed });
    return { ok: true, viewed: updated.viewed };
  });

  // 9. POST /api/review/comments/add
  registerPost('/api/review/comments/add', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const body = requireNonEmptyString(data.body, 'body');
    const filePath = typeof data.filePath === 'string' ? data.filePath : '';
    const side = data.side === 'deletions' ? 'deletions' : 'additions';
    const lineNumber = Number.isInteger(data.lineNumber) && data.lineNumber >= 0 ? data.lineNumber : 0;

    const comment = state.addComment(realRepoRoot, branch, {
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
      if (typeof data.resolved !== 'boolean') throw new HttpError(400, 'resolved must be a boolean');
      patch.resolved = data.resolved;
    }

    const comment = state.updateComment(realRepoRoot, branch, id, patch);
    return { comment };
  });

  // 11. POST /api/review/comments/delete
  registerPost('/api/review/comments/delete', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const id = requireNonEmptyString(data.id, 'id');

    const deleted = state.deleteComment(realRepoRoot, branch, id);
    if (!deleted) {
      throw new HttpError(404, `Comment not found: ${id}`);
    }
    return { ok: true };
  });

  // 12. POST /api/review/rounds/send
  registerPost('/api/review/rounds/send', async (data) => {
    const conversationId = normalizeOptionalConversationId(env, data.conversationId);
    const realRepoRoot = assertRegisteredRepo(data.repoRoot, conversationId);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const mode = requireNonEmptyString(data.mode, 'mode');
    if (!ALLOWED_SEND_MODES.has(mode)) {
      throw new HttpError(400, `Unsupported mode: ${mode}`);
    }

    if (mode !== 'copy' && !conversationId) {
      throw new HttpError(400, 'conversationId is required to send review to agent');
    }

    if (mode !== 'copy') {
      const currentBranchState = state.loadBranchState(realRepoRoot, branch);
      let openEntry = state.getOpenRoundForConversation(conversationId);
      if (openEntry?.repoRoot && openEntry?.branch) {
        const currentKey = env.normalizeRepoKey(realRepoRoot, branch);
        if (openEntry.repoHash !== currentKey.repoHash || openEntry.branchSlug !== currentKey.branchSlug) {
          state.ingestPendingRoundResults(openEntry.repoRoot, openEntry.branch);
          openEntry = state.getOpenRoundForConversation(conversationId);
        }
      }
      if (
        openEntry ||
        currentBranchState.rounds.some((r) => r.status === 'open' || r.status === 'awaiting_reply')
      ) {
        throw new HttpError(409, 'An open review round already exists for this conversation');
      }
    }

    const detected = await git.detectGitRoots([realRepoRoot]);
    const activeRepo = detected.find((r) => r.repoRoot === realRepoRoot) ?? detected[0] ?? null;
    const preReviewSha = activeRepo?.headSha ?? null;
    const unbornHead = preReviewSha === null ? await git.isUnbornHead(realRepoRoot) : false;

    const { round, markdown } = state.createReviewRound(realRepoRoot, branch, {
      conversationId,
      mode,
      preReviewSha,
      unbornHead,
      commentIds: Array.isArray(data.commentIds) ? data.commentIds : undefined,
      generalNote: typeof data.generalNote === 'string' ? data.generalNote : '',
      registerOpen: mode !== 'copy',
    });

    if (mode === 'copy') {
      return { round, markdown, dispatched: false };
    }

    const updatedState = state.loadBranchState(realRepoRoot, branch);
    const commentCount = updatedState.comments.filter((c) => c.roundId === round.roundId).length;

    try {
      await agent.sendReviewMessage(conversationId, {
        mode,
        roundId: round.roundId,
        roundMdPath: round.exportMdPath,
        commentCount,
        repoRoot: realRepoRoot,
        branch,
      });
    } catch (err) {
      state.markRoundFailed(realRepoRoot, branch, conversationId, round.roundId);
      throw new HttpError(500, err?.message || 'Failed to send review message');
    }

    return { round, markdown, dispatched: true };
  });

  // 13. POST /api/review/rounds/update
  registerPost('/api/review/rounds/update', async (data) => {
    const realRepoRoot = assertRegisteredRepo(data.repoRoot);
    const branch = requireNonEmptyString(data.branch, 'branch');
    const roundId = requireNonEmptyString(data.roundId, 'roundId');
    const action = requireNonEmptyString(data.action, 'action');
    if (!ALLOWED_ROUND_ACTIONS.has(action)) {
      throw new HttpError(400, `Unsupported action: ${action}`);
    }

    if (action === 'close') {
      const branchState = state.loadBranchState(realRepoRoot, branch);
      const existingRound = branchState.rounds.find((r) => r.roundId === roundId);
      if (!existingRound) {
        throw new HttpError(404, `Round not found: ${roundId}`);
      }

      let keepShas = Array.isArray(data.keepShas) ? data.keepShas : undefined;
      let postReviewSha = data.postReviewSha;

      if ((existingRound.status === 'open' || existingRound.status === 'awaiting_reply') && keepShas === undefined) {
        const commits = await git.listCommits(realRepoRoot, existingRound.preReviewSha, 'HEAD');
        keepShas = commits.map((c) => c.sha);
        if (postReviewSha === undefined) {
          postReviewSha = keepShas.at(-1) ?? existingRound.preReviewSha;
        }
      }

      return state.closeOrReclassifyRound(realRepoRoot, branch, roundId, {
        action: 'close',
        keepShas,
        postReviewSha,
      });
    }

    if (!ALLOWED_RECLASSIFY_KINDS.has(data.reclassifyKind)) {
      throw new HttpError(400, `Unsupported reclassifyKind: ${String(data.reclassifyKind)}`);
    }

    return state.closeOrReclassifyRound(realRepoRoot, branch, roundId, {
      action: 'reclassify',
      keepShas: Array.isArray(data.keepShas) ? data.keepShas : [],
      reclassifyKind: data.reclassifyKind,
      postReviewSha: data.postReviewSha,
    });
  });

  return { staticRoutes, postRoutes };
}
