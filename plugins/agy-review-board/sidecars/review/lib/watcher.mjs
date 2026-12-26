import fs from 'node:fs';
import path from 'node:path';
import { tryRealpath } from '@agy/plugin-utils';

const IGNORED_SEGMENTS = new Set(['node_modules', '.next', 'dist', 'build', 'target']);

function canonicalKey(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return null;
  return tryRealpath(dirPath) ?? path.resolve(dirPath);
}

function isDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveNearestExistingDir(targetDir, stopAtDir) {
  if (!targetDir || typeof targetDir !== 'string') return { dir: null, exact: false };
  const target = path.resolve(targetDir);
  let current = target;
  const stop = stopAtDir ? path.resolve(stopAtDir) : null;

  while (current) {
    if (isDirectory(current)) {
      const resolved = tryRealpath(current);
      return { dir: resolved, exact: Boolean(resolved) && current === target };
    }
    if (stop && current === stop) {
      return { dir: null, exact: false };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return { dir: null, exact: false };
    }
    current = parent;
  }
  return { dir: null, exact: false };
}

function sameStringArray(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameWatchTargets(prev, next) {
  return (
    prev.repoRoot === next.repoRoot &&
    prev.dataDir === next.dataDir &&
    prev.reviewDir === next.reviewDir &&
    prev.brainDir === next.brainDir &&
    sameStringArray(prev.worktreePaths, next.worktreePaths)
  );
}

function normalizeRelPath(relPath) {
  return String(relPath)
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * Resolves the canonical `.git` directory for a repository or linked worktree.
 * Supports both standard `.git/` directories and linked worktree `.git` files
 * containing `gitdir: <path>`.
 */
export function resolveGitDir(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return null;
  const dotGit = path.join(repoRoot, '.git');
  let stat;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }

  if (stat.isDirectory()) {
    return tryRealpath(dotGit) ?? path.resolve(dotGit);
  }

  if (!stat.isFile()) return null;

  let raw;
  try {
    raw = fs.readFileSync(dotGit, 'utf8');
  } catch {
    return null;
  }

  const match = raw.match(/^gitdir:\s*(.+)$/m);
  if (!match) return null;
  const gitdirRaw = match[1].trim();
  if (!gitdirRaw) return null;

  const resolved = path.isAbsolute(gitdirRaw)
    ? path.resolve(gitdirRaw)
    : path.resolve(repoRoot, gitdirRaw);

  if (!isDirectory(resolved)) return null;
  return tryRealpath(resolved) ?? resolved;
}

/**
 * Resolves the canonical common git directory for a `.git` directory or linked
 * worktree gitdir by reading `<gitDir>/commondir` when present.
 */
export function resolveGitCommonDir(gitDir) {
  if (!gitDir || typeof gitDir !== 'string') return null;
  const canonicalGitDir = tryRealpath(gitDir) ?? path.resolve(gitDir);
  const commondirFile = path.join(canonicalGitDir, 'commondir');
  let raw;
  try {
    raw = fs.readFileSync(commondirFile, 'utf8');
  } catch {
    return canonicalGitDir;
  }
  const rel = raw.trim();
  if (!rel) return canonicalGitDir;
  const resolved = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(canonicalGitDir, rel);
  if (!isDirectory(resolved)) return canonicalGitDir;
  return tryRealpath(resolved) ?? resolved;
}

/**
 * Returns true if a relative filesystem event path should be ignored before
 * debouncing or invalidating caches.
 */
export function isIgnoredWatchPath(relPath) {
  if (relPath == null || relPath === '') return false;
  const normalized = normalizeRelPath(relPath);
  if (!normalized) return false;

  if (
    normalized === '.git/objects' ||
    normalized.startsWith('.git/objects/') ||
    normalized === '.git/logs' ||
    normalized.startsWith('.git/logs/') ||
    normalized === '.git/index.lock'
  ) {
    return true;
  }

  const segments = normalized.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (IGNORED_SEGMENTS.has(seg)) return true;
  }

  const base = segments[segments.length - 1] ?? '';
  if (
    base === '.DS_Store' ||
    base.endsWith('.lock') ||
    base.endsWith('.swp') ||
    base.endsWith('.tmp') ||
    base.endsWith('~')
  ) {
    return true;
  }

  return false;
}

function isTempOrLockBase(normalized) {
  const base = normalized.split('/').pop() ?? '';
  return (
    base === '.DS_Store' ||
    base.endsWith('.lock') ||
    base.endsWith('.swp') ||
    base.endsWith('.tmp') ||
    base.endsWith('~')
  );
}

function isIgnoredForBinding(binding, filename) {
  if (filename == null || filename === '') return false;
  const normalized = normalizeRelPath(filename);
  if (!normalized) return false;

  if (binding.scope === 'git' || binding.scope === 'worktree') {
    if (binding.isRefsDir) {
      return isTempOrLockBase(normalized);
    }
    if (
      binding.scope === 'git' &&
      !binding.isWorktree &&
      (normalized === '.git/worktrees' ||
        normalized.startsWith('.git/worktrees/') ||
        (binding.isGitDir && (normalized === 'worktrees' || normalized.startsWith('worktrees/'))))
    ) {
      return true;
    }
    if (binding.isGitDir || normalized.startsWith('.git/refs/') || normalized.startsWith('refs/')) {
      if (
        normalized === 'objects' ||
        normalized.startsWith('objects/') ||
        normalized === 'logs' ||
        normalized.startsWith('logs/') ||
        normalized === '.git/objects' ||
        normalized.startsWith('.git/objects/') ||
        normalized === '.git/logs' ||
        normalized.startsWith('.git/logs/') ||
        normalized === 'index.lock' ||
        normalized === '.git/index.lock'
      ) {
        return true;
      }
      return isTempOrLockBase(normalized);
    }
    return isIgnoredWatchPath(normalized);
  }

  return isTempOrLockBase(normalized);
}

/**
 * Creates a ref-counted filesystem ChangeHub that coalesces watch events,
 * tracks git-layer invalidations, and runs a degraded-only fallback timer
 * strictly when a recursive watch fails.
 */
export function createChangeHub({
  debounceMs = 180,
  mutationDebounceMs = 15,
  idleGraceMs = 5000,
  degradedFallbackMs = 3000,
  onRepoInvalidated: initialInvalidationListener,
  onWorktreeInvalidated: initialWorktreeInvalidationListener,
} = {}) {
  let rev = 0;
  let closed = false;
  let degradedFallbackTimer = null;

  /** @type {Set<(repoRoot: string, reason: 'change' | 'teardown') => void>} */
  const invalidationListeners = new Set();
  if (typeof initialInvalidationListener === 'function') {
    invalidationListeners.add(initialInvalidationListener);
  }

  /** @type {Set<(repoRoot: string | null, worktreePath: string, reason: 'change' | 'teardown') => void>} */
  const worktreeInvalidationListeners = new Set();
  if (typeof initialWorktreeInvalidationListener === 'function') {
    worktreeInvalidationListeners.add(initialWorktreeInvalidationListener);
  }

  /** @type {Map<string, any>} */
  const watchers = new Map();
  /** @type {Set<any>} */
  const subscribers = new Set();

  function emitRepoInvalidated(repoRoot, reason) {
    if (!repoRoot) return;
    for (const listener of invalidationListeners) {
      try {
        listener(repoRoot, reason);
      } catch {
        // Listener errors must not break event fan-out
      }
    }
  }

  function onRepoInvalidated(listener) {
    if (typeof listener !== 'function') {
      return () => {};
    }
    invalidationListeners.add(listener);
    return () => {
      invalidationListeners.delete(listener);
    };
  }

  function emitWorktreeInvalidated(repoRoot, worktreePath, reason) {
    if (!worktreePath) return;
    for (const listener of worktreeInvalidationListeners) {
      try {
        listener(repoRoot ?? null, worktreePath, reason);
      } catch {
        // Listener errors must not break event fan-out
      }
    }
  }

  function onWorktreeInvalidated(listener) {
    if (typeof listener !== 'function') {
      return () => {};
    }
    worktreeInvalidationListeners.add(listener);
    return () => {
      worktreeInvalidationListeners.delete(listener);
    };
  }

  function clearSubscriberTimer(sub) {
    if (sub.debounceTimer) {
      clearTimeout(sub.debounceTimer);
      sub.debounceTimer = null;
    }
  }

  function flushSubscriber(sub) {
    clearSubscriberTimer(sub);
    if (closed || sub.unsubscribed || sub.pendingScopes.size === 0) {
      sub.pendingScopes.clear();
      return;
    }
    const scopes = Array.from(sub.pendingScopes);
    sub.pendingScopes.clear();
    rev += 1;
    try {
      sub.onEvent({ rev, scopes, degraded: sub.degraded });
    } catch {
      // Subscriber errors must not break hub lifecycle
    }
  }

  function queueSubscriberEvent(sub, scopes, delayMs) {
    if (closed || sub.unsubscribed) return;
    for (const scope of scopes) {
      sub.pendingScopes.add(scope);
    }
    if (sub.debounceTimer) return;
    sub.debounceTimer = setTimeout(() => {
      flushSubscriber(sub);
    }, delayMs);
    sub.debounceTimer.unref?.();
  }

  function isSubscriberDegraded(sub) {
    for (const key of sub.watchKeys) {
      const entry = watchers.get(key);
      if (!entry || !entry.degraded) continue;
      const bindings = entry.bindings.get(sub);
      if (!bindings) continue;
      for (const b of bindings) {
        if (b.isRepoRoot || b.isWorktree || b.isGitDir) return true;
      }
    }
    return false;
  }

  function syncDegradedTimer() {
    let hasDegraded = false;
    for (const sub of subscribers) {
      sub.degraded = isSubscriberDegraded(sub);
      if (sub.degraded) hasDegraded = true;
    }

    if (closed || !hasDegraded) {
      if (degradedFallbackTimer) {
        clearInterval(degradedFallbackTimer);
        degradedFallbackTimer = null;
      }
      return;
    }

    if (!degradedFallbackTimer) {
      degradedFallbackTimer = setInterval(() => {
        if (closed) return;
        const targets = [];
        for (const sub of subscribers) {
          if (sub.degraded && !sub.unsubscribed) {
            targets.push(sub);
          }
        }
        if (targets.length === 0) {
          clearInterval(degradedFallbackTimer);
          degradedFallbackTimer = null;
          return;
        }
        rev += 1;
        for (const sub of targets) {
          try {
            sub.onEvent({ rev, scopes: ['git'], degraded: true });
          } catch {
            // ignore
          }
        }
      }, degradedFallbackMs);
      degradedFallbackTimer.unref?.();
    }
  }

  function teardownEntry(entry) {
    if (entry.graceTimer) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
    if (watchers.get(entry.key) === entry) {
      watchers.delete(entry.key);
    }
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        // ignore close errors
      }
      entry.watcher = null;
    }
    if (entry.repoRoot && entry.isRepoRoot) {
      emitRepoInvalidated(entry.repoRoot, 'teardown');
    }
    if (entry.isWorktree && entry.worktreePath) {
      emitWorktreeInvalidated(entry.worktreeRepoRoot ?? null, entry.worktreePath, 'teardown');
    }
  }

  function handleWatchEvent(entry, filename) {
    if (closed) return;
    const rawName =
      filename == null ? null : typeof filename === 'string' ? filename : filename.toString('utf8');

    const invalidatedRepos = new Set();
    const invalidatedWorktrees = new Map();
    const pendingBySub = new Map();

    for (const [sub, bindings] of entry.bindings.entries()) {
      if (sub.unsubscribed) continue;
      for (const binding of bindings) {
        if (isIgnoredForBinding(binding, rawName)) continue;
        const repoKey =
          binding.repoKey ?? (binding.repoRoot ? canonicalKey(binding.repoRoot) : null);
        if (binding.isWorktree && binding.worktreePath) {
          invalidatedWorktrees.set(binding.worktreePath, repoKey);
        } else if (binding.scope === 'git' && repoKey) {
          invalidatedRepos.add(repoKey);
        }
        let scopes = pendingBySub.get(sub);
        if (!scopes) {
          scopes = new Set();
          pendingBySub.set(sub, scopes);
        }
        scopes.add(binding.scope);
      }
    }

    for (const repoRoot of invalidatedRepos) {
      emitRepoInvalidated(repoRoot, 'change');
    }

    for (const [worktreePath, repoRoot] of invalidatedWorktrees.entries()) {
      emitWorktreeInvalidated(repoRoot, worktreePath, 'change');
    }

    for (const [sub, scopes] of pendingBySub.entries()) {
      queueSubscriberEvent(sub, scopes, debounceMs);
    }
  }

  function collectGitDirRepoKeys(entry) {
    const repoKeys = new Set();
    for (const bindings of entry.bindings.values()) {
      for (const b of bindings) {
        if (b.isGitDir && !b.isWorktree && b.repoKey) {
          repoKeys.add(b.repoKey);
        }
      }
    }
    return repoKeys;
  }

  function collectWorktreeGitDirTargets(entry) {
    const targets = new Map();
    for (const bindings of entry.bindings.values()) {
      for (const b of bindings) {
        if (b.isGitDir && b.isWorktree && b.worktreePath) {
          const repoKey = b.repoKey ?? (b.repoRoot ? canonicalKey(b.repoRoot) : null);
          targets.set(b.worktreePath, repoKey);
        }
      }
    }
    return targets;
  }

  function degradeEntryAndNotify(entry) {
    if (entry.recursive) {
      entry.degraded = true;
    }
    if (entry.isWorktree && entry.worktreePath) {
      entry.degraded = true;
      emitWorktreeInvalidated(entry.worktreeRepoRoot ?? null, entry.worktreePath, 'teardown');
    }
    const affectedRepoKeys = collectGitDirRepoKeys(entry);
    if (affectedRepoKeys.size > 0) {
      entry.degraded = true;
      for (const repoKey of affectedRepoKeys) {
        const repoEntry = watchers.get(`R:${repoKey}`);
        if (repoEntry) {
          repoEntry.degraded = true;
        }
        emitRepoInvalidated(repoKey, 'teardown');
      }
    }
    const affectedWorktrees = collectWorktreeGitDirTargets(entry);
    if (affectedWorktrees.size > 0) {
      entry.degraded = true;
      for (const [worktreePath, repoKey] of affectedWorktrees.entries()) {
        const wtEntry = watchers.get(`R:${worktreePath}`);
        if (wtEntry) {
          wtEntry.degraded = true;
        }
        emitWorktreeInvalidated(repoKey, worktreePath, 'teardown');
      }
    }
  }

  function attachNonRecursiveFallback(entry) {
    if (entry.watcher || !entry.recursive) return;
    if (collectGitDirRepoKeys(entry).size === 0 && collectWorktreeGitDirTargets(entry).size === 0) {
      return;
    }
    try {
      const w = fs.watch(entry.dirPath, undefined, (_eventType, filename) => {
        handleWatchEvent(entry, filename);
      });
      w.on('error', () => {
        if (closed) return;
        try {
          w.close();
        } catch {
          // ignore
        }
        if (entry.watcher === w) {
          entry.watcher = null;
        }
        degradeEntryAndNotify(entry);
        syncDegradedTimer();
      });
      entry.watcher = w;
    } catch {
      entry.watcher = null;
    }
  }

  function attachOsWatcher(entry) {
    if (entry.watcher || entry.degraded) return;
    try {
      const options = entry.recursive ? { recursive: true } : undefined;
      const w = fs.watch(entry.dirPath, options, (_eventType, filename) => {
        handleWatchEvent(entry, filename);
      });
      w.on('error', () => {
        if (closed) return;
        try {
          w.close();
        } catch {
          // ignore
        }
        if (entry.watcher === w) {
          entry.watcher = null;
        }
        degradeEntryAndNotify(entry);
        syncDegradedTimer();
      });
      entry.watcher = w;
    } catch {
      entry.watcher = null;
      degradeEntryAndNotify(entry);
      if (entry.recursive && entry.degraded) {
        attachNonRecursiveFallback(entry);
      }
    }
  }

  function acquireWatch(key, spec, sub, binding) {
    let entry = watchers.get(key);
    const bindingRepoKey =
      binding.repoKey ?? (binding.repoRoot ? canonicalKey(binding.repoRoot) : null);
    const isWorktreeRoot = Boolean(binding.isWorktree && !binding.isGitDir && binding.worktreePath);
    if (!entry) {
      entry = {
        key,
        dirPath: spec.dirPath,
        recursive: spec.recursive,
        isRepoRoot: Boolean(binding.isRepoRoot),
        repoRoot: binding.isRepoRoot ? bindingRepoKey : null,
        isWorktree: isWorktreeRoot,
        worktreePath: isWorktreeRoot ? binding.worktreePath : null,
        worktreeRepoRoot: isWorktreeRoot ? bindingRepoKey : null,
        wtGitDirKey: isWorktreeRoot ? (binding.wtGitDirKey ?? null) : null,
        refCount: 0,
        degraded: false,
        watcher: null,
        graceTimer: null,
        bindings: new Map(),
      };
      watchers.set(key, entry);
    } else if (entry.graceTimer) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }

    if (binding.isRepoRoot) {
      entry.isRepoRoot = true;
      if (!entry.repoRoot && bindingRepoKey) {
        entry.repoRoot = bindingRepoKey;
      }
    }
    if (isWorktreeRoot) {
      entry.isWorktree = true;
      entry.worktreePath = binding.worktreePath;
      if (!entry.worktreeRepoRoot && bindingRepoKey) {
        entry.worktreeRepoRoot = bindingRepoKey;
      }
      if (binding.wtGitDirKey) {
        entry.wtGitDirKey = binding.wtGitDirKey;
      }
    }

    if (!entry.bindings.has(sub)) {
      entry.bindings.set(sub, new Set());
      entry.refCount += 1;
    }
    entry.bindings.get(sub).add(binding);

    if (!entry.watcher && !entry.degraded) {
      attachOsWatcher(entry);
    } else if (entry.degraded && binding.isGitDir) {
      if (binding.isWorktree && binding.worktreePath) {
        const wtEntry = watchers.get(`R:${binding.worktreePath}`);
        if (wtEntry) {
          wtEntry.degraded = true;
        }
        emitWorktreeInvalidated(bindingRepoKey, binding.worktreePath, 'teardown');
      } else if (!binding.isWorktree && binding.repoKey) {
        const repoEntry = watchers.get(`R:${binding.repoKey}`);
        if (repoEntry) {
          repoEntry.degraded = true;
        }
        emitRepoInvalidated(binding.repoKey, 'teardown');
      }
    }
  }

  function releaseWatch(key, sub) {
    const entry = watchers.get(key);
    if (!entry) return;
    if (entry.bindings.delete(sub)) {
      entry.refCount = Math.max(0, entry.refCount - 1);
    }
    if (entry.refCount === 0 && !entry.graceTimer) {
      if (idleGraceMs <= 0) {
        teardownEntry(entry);
      } else {
        entry.graceTimer = setTimeout(() => {
          entry.graceTimer = null;
          if (entry.refCount === 0) {
            teardownEntry(entry);
          }
        }, idleGraceMs);
        entry.graceTimer.unref?.();
      }
    }
  }

  function computeTargetSpecs(targets) {
    /** @type {Map<string, { dirPath: string, recursive: boolean, bindings: any[] }>} */
    const map = new Map();
    let hasPendingPromotion = false;

    const addBinding = (dirPath, recursive, binding) => {
      if (!dirPath) return;
      const key = `${recursive ? 'R' : 'N'}:${dirPath}`;
      let spec = map.get(key);
      if (!spec) {
        spec = { dirPath, recursive, bindings: [] };
        map.set(key, spec);
      }
      spec.bindings.push(binding);
    };

    const { repoRoot, dataDir, reviewDir, brainDir, worktreePaths } = targets;
    const repoKey = repoRoot ? canonicalKey(repoRoot) : null;

    let realRepo = null;
    let mainGitDir = null;
    if (repoRoot) {
      realRepo = tryRealpath(repoRoot);
      if (realRepo && isDirectory(realRepo)) {
        addBinding(realRepo, true, {
          scope: 'git',
          repoKey,
          repoRoot: repoKey,
          isRepoRoot: true,
          isGitDir: false,
          isRefsDir: false,
          isWorktree: false,
        });
      } else {
        hasPendingPromotion = true;
      }

      const gitDir = resolveGitDir(repoRoot);
      mainGitDir = gitDir;
      if (gitDir && isDirectory(gitDir)) {
        addBinding(gitDir, false, {
          scope: 'git',
          repoKey,
          repoRoot: repoKey,
          isRepoRoot: false,
          isGitDir: true,
          isRefsDir: false,
          isWorktree: false,
        });

        const commonDir = resolveGitCommonDir(gitDir);
        if (commonDir && commonDir !== gitDir && isDirectory(commonDir)) {
          addBinding(commonDir, false, {
            scope: 'git',
            repoKey,
            repoRoot: repoKey,
            isRepoRoot: false,
            isGitDir: true,
            isRefsDir: false,
            isWorktree: false,
          });
        }

        const refsBase = commonDir ?? gitDir;
        const refsDir = path.join(refsBase, 'refs');
        if (isDirectory(refsDir)) {
          const realRefsDir = tryRealpath(refsDir) ?? refsDir;
          addBinding(realRefsDir, true, {
            scope: 'git',
            repoKey,
            repoRoot: repoKey,
            isRepoRoot: false,
            isGitDir: true,
            isRefsDir: true,
            isWorktree: false,
          });
        } else {
          hasPendingPromotion = true;
        }
      } else {
        hasPendingPromotion = true;
      }
    }

    if (Array.isArray(worktreePaths)) {
      const seenWt = new Set();
      for (const wt of worktreePaths) {
        if (!wt || typeof wt !== 'string') continue;
        const realWt = tryRealpath(wt);
        if (!realWt || !isDirectory(realWt)) {
          hasPendingPromotion = true;
          continue;
        }
        if (realWt === realRepo || seenWt.has(realWt)) continue;
        seenWt.add(realWt);
        const wtGitDir = resolveGitDir(realWt);
        const distinctWtGitDir =
          wtGitDir && wtGitDir !== mainGitDir && isDirectory(wtGitDir) ? wtGitDir : null;
        const wtRepoRoot = repoKey ?? canonicalKey(wt);
        addBinding(realWt, true, {
          scope: 'worktree',
          repoKey,
          repoRoot: wtRepoRoot,
          worktreePath: realWt,
          wtGitDirKey: distinctWtGitDir ? `N:${distinctWtGitDir}` : null,
          isRepoRoot: false,
          isGitDir: false,
          isRefsDir: false,
          isWorktree: true,
        });
        if (distinctWtGitDir) {
          addBinding(distinctWtGitDir, false, {
            scope: 'worktree',
            repoKey,
            repoRoot: wtRepoRoot,
            worktreePath: realWt,
            isRepoRoot: false,
            isGitDir: true,
            isRefsDir: false,
            isWorktree: true,
          });
        }
      }
    }

    if (dataDir) {
      const realData = tryRealpath(dataDir);
      if (realData && isDirectory(realData)) {
        addBinding(realData, false, {
          scope: 'state',
          repoKey: null,
          repoRoot: null,
          isRepoRoot: false,
          isGitDir: false,
          isRefsDir: false,
          isWorktree: false,
        });
      } else {
        hasPendingPromotion = true;
      }
    }

    if (reviewDir) {
      const { dir: targetReview, exact } = resolveNearestExistingDir(reviewDir, dataDir);
      if (!exact) {
        hasPendingPromotion = true;
      }
      if (targetReview) {
        addBinding(targetReview, false, {
          scope: 'state',
          repoKey: null,
          repoRoot: null,
          isRepoRoot: false,
          isGitDir: false,
          isRefsDir: false,
          isWorktree: false,
        });
      }
    }

    if (brainDir) {
      const realBrain = tryRealpath(brainDir);
      if (realBrain && isDirectory(realBrain)) {
        addBinding(realBrain, false, {
          scope: 'swarm',
          repoKey: null,
          repoRoot: null,
          isRepoRoot: false,
          isGitDir: false,
          isRefsDir: false,
          isWorktree: false,
        });

        const swarmDir = path.join(realBrain, '.system_generated', 'swarm');
        const { dir: targetSwarm, exact } = resolveNearestExistingDir(swarmDir, realBrain);
        if (!exact) {
          hasPendingPromotion = true;
        }
        if (targetSwarm) {
          addBinding(targetSwarm, false, {
            scope: 'swarm',
            repoKey: null,
            repoRoot: null,
            isRepoRoot: false,
            isGitDir: false,
            isRefsDir: false,
            isWorktree: false,
          });
        }
      } else {
        hasPendingPromotion = true;
      }
    }

    return { specs: map, hasPendingPromotion };
  }

  function applyTargets(sub, nextTargets) {
    if (closed || sub.unsubscribed) return;
    sub.targets = nextTargets;
    sub.repoKey = nextTargets.repoRoot ? canonicalKey(nextTargets.repoRoot) : null;

    const { specs: nextSpecs, hasPendingPromotion } = computeTargetSpecs(nextTargets);
    sub.hasPendingPromotion = hasPendingPromotion;
    const nextKeys = new Set(nextSpecs.keys());

    // Release removed keys
    for (const oldKey of sub.watchKeys) {
      if (!nextKeys.has(oldKey)) {
        releaseWatch(oldKey, sub);
      }
    }

    // Acquire new keys and refresh bindings on retained keys with zero watcher churn
    for (const [key, spec] of nextSpecs.entries()) {
      const entry = watchers.get(key);
      if (entry && sub.watchKeys.has(key)) {
        const set = entry.bindings.get(sub) ?? new Set();
        set.clear();
        for (const b of spec.bindings) {
          set.add(b);
          if (b.isRepoRoot) {
            entry.isRepoRoot = true;
            const bRepoKey = b.repoKey ?? (b.repoRoot ? canonicalKey(b.repoRoot) : null);
            if (!entry.repoRoot && bRepoKey) {
              entry.repoRoot = bRepoKey;
            }
          }
          if (b.isWorktree && !b.isGitDir && b.worktreePath) {
            entry.isWorktree = true;
            entry.worktreePath = b.worktreePath;
            const bRepoKey = b.repoKey ?? (b.repoRoot ? canonicalKey(b.repoRoot) : null);
            if (!entry.worktreeRepoRoot && bRepoKey) {
              entry.worktreeRepoRoot = bRepoKey;
            }
            if (b.wtGitDirKey) {
              entry.wtGitDirKey = b.wtGitDirKey;
            }
          }
        }
        entry.bindings.set(sub, set);
      } else {
        for (const b of spec.bindings) {
          acquireWatch(key, spec, sub, b);
        }
      }
    }

    sub.watchKeys = nextKeys;
    syncDegradedTimer();
  }

  function subscribe(initialTargets = {}, onEvent) {
    const sub = {
      onEvent: typeof onEvent === 'function' ? onEvent : () => {},
      targets: {
        repoRoot: initialTargets.repoRoot ?? null,
        conversationId: initialTargets.conversationId ?? null,
        dataDir: initialTargets.dataDir ?? null,
        reviewDir: initialTargets.reviewDir ?? null,
        brainDir: initialTargets.brainDir ?? null,
        worktreePaths: Array.isArray(initialTargets.worktreePaths)
          ? [...initialTargets.worktreePaths]
          : [],
      },
      repoKey: null,
      watchKeys: new Set(),
      pendingScopes: new Set(),
      debounceTimer: null,
      degraded: false,
      hasPendingPromotion: false,
      unsubscribed: false,
    };

    if (!closed) {
      subscribers.add(sub);
      applyTargets(sub, sub.targets);
    }

    return {
      unsubscribe() {
        if (sub.unsubscribed) return;
        sub.unsubscribed = true;
        sub.hasPendingPromotion = false;
        clearSubscriberTimer(sub);
        sub.pendingScopes.clear();
        subscribers.delete(sub);
        for (const key of sub.watchKeys) {
          releaseWatch(key, sub);
        }
        sub.watchKeys.clear();
        syncDegradedTimer();
      },
      hasPendingPromotion() {
        return sub.hasPendingPromotion;
      },
      updateTargets(patch = {}) {
        if (closed || sub.unsubscribed) return;
        const merged = {
          repoRoot: 'repoRoot' in patch ? (patch.repoRoot ?? null) : sub.targets.repoRoot,
          conversationId:
            'conversationId' in patch ? (patch.conversationId ?? null) : sub.targets.conversationId,
          dataDir: 'dataDir' in patch ? (patch.dataDir ?? null) : sub.targets.dataDir,
          reviewDir: 'reviewDir' in patch ? (patch.reviewDir ?? null) : sub.targets.reviewDir,
          brainDir: 'brainDir' in patch ? (patch.brainDir ?? null) : sub.targets.brainDir,
          worktreePaths:
            'worktreePaths' in patch && Array.isArray(patch.worktreePaths)
              ? [...patch.worktreePaths]
              : sub.targets.worktreePaths,
        };
        if (!sub.hasPendingPromotion && !sub.degraded && sameWatchTargets(sub.targets, merged)) {
          if (merged.conversationId !== sub.targets.conversationId) {
            sub.targets.conversationId = merged.conversationId;
          }
          return;
        }
        applyTargets(sub, merged);
      },
    };
  }

  function hasActiveWatch(repoRoot) {
    if (closed || !repoRoot || typeof repoRoot !== 'string') return false;
    const key = `R:${canonicalKey(repoRoot)}`;
    const entry = watchers.get(key);
    return Boolean(entry && entry.watcher && !entry.degraded && entry.refCount > 0);
  }

  function hasActiveWorktreeWatch(worktreePath) {
    if (closed || !worktreePath || typeof worktreePath !== 'string') return false;
    const realWt = canonicalKey(worktreePath);
    if (!realWt) return false;
    const entry = watchers.get(`R:${realWt}`);
    if (!entry || !entry.watcher || entry.degraded || entry.refCount <= 0) {
      return false;
    }
    if (entry.wtGitDirKey) {
      const gitEntry = watchers.get(entry.wtGitDirKey);
      if (!gitEntry || !gitEntry.watcher || gitEntry.degraded || gitEntry.refCount <= 0) {
        return false;
      }
    }
    return true;
  }

  function notifyMutation({ scope, repoRoot = null, conversationId = null } = {}) {
    if (closed || !scope) return;
    rev += 1;
    const targetRepoKey = repoRoot ? canonicalKey(repoRoot) : null;
    if (scope === 'git' && targetRepoKey) {
      emitRepoInvalidated(targetRepoKey, 'change');
    }

    for (const sub of subscribers) {
      if (sub.unsubscribed) continue;
      let match = false;
      if (scope === 'context') {
        match = sub.targets.conversationId === conversationId;
      } else if (scope === 'swarm') {
        match = conversationId != null && sub.targets.conversationId === conversationId;
      } else if (scope === 'state' || scope === 'git') {
        match = targetRepoKey != null && sub.repoKey === targetRepoKey;
      }
      if (match) {
        queueSubscriberEvent(sub, [scope], mutationDebounceMs);
      }
    }
  }

  function getRevision() {
    return rev;
  }

  function getStats() {
    let activeWatchers = 0;
    for (const entry of watchers.values()) {
      if (entry.watcher) activeWatchers += 1;
    }
    let degraded = Boolean(degradedFallbackTimer);
    if (!degraded) {
      for (const sub of subscribers) {
        if (sub.degraded) {
          degraded = true;
          break;
        }
      }
    }
    return {
      activeWatchers,
      subscribers: subscribers.size,
      degraded,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    if (degradedFallbackTimer) {
      clearInterval(degradedFallbackTimer);
      degradedFallbackTimer = null;
    }
    for (const sub of subscribers) {
      sub.unsubscribed = true;
      sub.hasPendingPromotion = false;
      clearSubscriberTimer(sub);
      sub.pendingScopes.clear();
      sub.watchKeys.clear();
    }
    subscribers.clear();

    const entries = Array.from(watchers.values());
    for (const entry of entries) {
      if (entry.graceTimer) {
        clearTimeout(entry.graceTimer);
        entry.graceTimer = null;
      }
      watchers.delete(entry.key);
      if (entry.watcher) {
        try {
          entry.watcher.close();
        } catch {
          // ignore
        }
        entry.watcher = null;
      }
    }
    invalidationListeners.clear();
    worktreeInvalidationListeners.clear();
  }

  return {
    subscribe,
    onRepoInvalidated,
    onWorktreeInvalidated,
    notifyMutation,
    hasActiveWatch,
    hasActiveWorktreeWatch,
    getRevision,
    getStats,
    close,
  };
}
