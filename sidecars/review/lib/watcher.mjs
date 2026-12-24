import fs from 'node:fs';
import path from 'node:path';

const IGNORED_SEGMENTS = new Set(['node_modules', '.next', 'dist', 'build', 'target']);
const DEGRADED_ERROR_CODES = new Set([
  'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
  'ENOSPC',
  'EMFILE',
  'ENOENT',
]);

function safeRealpath(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return null;
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

function canonicalKey(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return null;
  return safeRealpath(dirPath) ?? path.resolve(dirPath);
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
  if (!targetDir || typeof targetDir !== 'string') return null;
  let current = path.resolve(targetDir);
  const stop = stopAtDir ? path.resolve(stopAtDir) : null;

  while (current) {
    if (isDirectory(current)) {
      return safeRealpath(current);
    }
    if (stop && current === stop) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
  return null;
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
    return safeRealpath(dotGit) ?? path.resolve(dotGit);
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
  return safeRealpath(resolved) ?? resolved;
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

function isIgnoredForBinding(binding, filename) {
  if (filename == null || filename === '') return false;
  const normalized = normalizeRelPath(filename);
  if (!normalized) return false;

  if (binding.scope === 'git') {
    if (binding.isGitDir) {
      if (
        normalized === 'objects' ||
        normalized.startsWith('objects/') ||
        normalized === 'logs' ||
        normalized.startsWith('logs/') ||
        normalized === 'index.lock'
      ) {
        return true;
      }
    }
    return isIgnoredWatchPath(normalized);
  }

  const base = normalized.split('/').pop() ?? '';
  return (
    base === '.DS_Store' ||
    base.endsWith('.lock') ||
    base.endsWith('.swp') ||
    base.endsWith('.tmp') ||
    base.endsWith('~')
  );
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
} = {}) {
  let rev = 0;
  let closed = false;
  let degradedFallbackTimer = null;

  /** @type {Set<(repoRoot: string, reason: 'change' | 'teardown') => void>} */
  const invalidationListeners = new Set();
  if (typeof initialInvalidationListener === 'function') {
    invalidationListeners.add(initialInvalidationListener);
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
        if (b.isRepoRoot || b.isWorktree) return true;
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
        let delivered = false;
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
          delivered = true;
          try {
            sub.onEvent({ rev, scopes: ['git'], degraded: true });
          } catch {
            // ignore
          }
        }
        if (!delivered && degradedFallbackTimer) {
          clearInterval(degradedFallbackTimer);
          degradedFallbackTimer = null;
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
  }

  function handleWatchEvent(entry, filename) {
    if (closed) return;
    const rawName = filename == null ? null : typeof filename === 'string' ? filename : filename.toString('utf8');

    const invalidatedRepos = new Set();
    const pendingBySub = new Map();

    for (const [sub, bindings] of entry.bindings.entries()) {
      if (sub.unsubscribed) continue;
      for (const binding of bindings) {
        if (isIgnoredForBinding(binding, rawName)) continue;
        if (binding.scope === 'git' && binding.repoRoot) {
          invalidatedRepos.add(binding.repoRoot);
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

    for (const [sub, scopes] of pendingBySub.entries()) {
      queueSubscriberEvent(sub, scopes, debounceMs);
    }
  }

  function attachOsWatcher(entry) {
    if (entry.watcher || entry.degraded) return;
    try {
      const options = entry.recursive ? { recursive: true } : undefined;
      const w = fs.watch(entry.dirPath, options, (_eventType, filename) => {
        handleWatchEvent(entry, filename);
      });
      w.on('error', (err) => {
        if (closed) return;
        const code = err?.code;
        if (entry.recursive && (DEGRADED_ERROR_CODES.has(code) || true)) {
          entry.degraded = true;
        }
        try {
          w.close();
        } catch {
          // ignore
        }
        if (entry.watcher === w) {
          entry.watcher = null;
        }
        syncDegradedTimer();
      });
      entry.watcher = w;
    } catch (err) {
      const code = err?.code;
      if (entry.recursive && (DEGRADED_ERROR_CODES.has(code) || true)) {
        entry.degraded = true;
      }
      entry.watcher = null;
    }
  }

  function acquireWatch(key, spec, sub, binding) {
    let entry = watchers.get(key);
    if (!entry) {
      entry = {
        key,
        dirPath: spec.dirPath,
        recursive: spec.recursive,
        isRepoRoot: Boolean(binding.isRepoRoot),
        repoRoot: binding.isRepoRoot ? binding.repoRoot : null,
        refCount: 0,
        degraded: false,
        watcher: null,
        graceTimer: null,
        bindings: new Map(),
      };
      watchers.set(key, entry);
      attachOsWatcher(entry);
    } else if (entry.graceTimer) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }

    if (binding.isRepoRoot) {
      entry.isRepoRoot = true;
      if (!entry.repoRoot && binding.repoRoot) {
        entry.repoRoot = binding.repoRoot;
      }
    }

    if (!entry.bindings.has(sub)) {
      entry.bindings.set(sub, new Set());
      entry.refCount += 1;
    }
    entry.bindings.get(sub).add(binding);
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
    if (repoRoot) {
      realRepo = safeRealpath(repoRoot);
      if (realRepo && isDirectory(realRepo)) {
        addBinding(realRepo, true, {
          scope: 'git',
          repoKey,
          repoRoot,
          isRepoRoot: true,
          isGitDir: false,
          isWorktree: false,
        });
      }

      const gitDir = resolveGitDir(repoRoot);
      if (gitDir && isDirectory(gitDir)) {
        addBinding(gitDir, false, {
          scope: 'git',
          repoKey,
          repoRoot,
          isRepoRoot: false,
          isGitDir: true,
          isWorktree: false,
        });

        const refsHeads = path.join(gitDir, 'refs', 'heads');
        if (isDirectory(refsHeads)) {
          const realRefsHeads = safeRealpath(refsHeads) ?? refsHeads;
          addBinding(realRefsHeads, false, {
            scope: 'git',
            repoKey,
            repoRoot,
            isRepoRoot: false,
            isGitDir: true,
            isWorktree: false,
          });
        }
      }
    }

    if (Array.isArray(worktreePaths)) {
      const seenWt = new Set();
      for (const wt of worktreePaths) {
        if (!wt || typeof wt !== 'string') continue;
        const realWt = safeRealpath(wt);
        if (!realWt || !isDirectory(realWt)) continue;
        if (realWt === realRepo || seenWt.has(realWt)) continue;
        seenWt.add(realWt);
        addBinding(realWt, true, {
          scope: 'git',
          repoKey,
          repoRoot: repoRoot ?? wt,
          isRepoRoot: false,
          isGitDir: false,
          isWorktree: true,
        });
      }
    }

    if (dataDir) {
      const realData = safeRealpath(dataDir);
      if (realData && isDirectory(realData)) {
        addBinding(realData, false, {
          scope: 'state',
          repoKey: null,
          repoRoot: null,
          isRepoRoot: false,
          isGitDir: false,
          isWorktree: false,
        });
      }
    }

    if (reviewDir) {
      const targetReview = resolveNearestExistingDir(reviewDir, dataDir);
      if (targetReview) {
        addBinding(targetReview, false, {
          scope: 'state',
          repoKey: null,
          repoRoot: null,
          isRepoRoot: false,
          isGitDir: false,
          isWorktree: false,
        });
      }
    }

    if (brainDir) {
      const realBrain = safeRealpath(brainDir);
      if (realBrain && isDirectory(realBrain)) {
        addBinding(realBrain, false, {
          scope: 'swarm',
          repoKey: null,
          repoRoot: null,
          isRepoRoot: false,
          isGitDir: false,
          isWorktree: false,
        });

        const swarmDir = path.join(realBrain, '.system_generated', 'swarm');
        if (isDirectory(swarmDir)) {
          const realSwarm = safeRealpath(swarmDir) ?? swarmDir;
          addBinding(realSwarm, false, {
            scope: 'swarm',
            repoKey: null,
            repoRoot: null,
            isRepoRoot: false,
            isGitDir: false,
            isWorktree: false,
          });
        }
      }
    }

    return map;
  }

  function applyTargets(sub, nextTargets) {
    if (closed || sub.unsubscribed) return;
    sub.targets = nextTargets;
    sub.repoKey = nextTargets.repoRoot ? canonicalKey(nextTargets.repoRoot) : null;

    const nextSpecs = computeTargetSpecs(nextTargets);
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
            if (!entry.repoRoot && b.repoRoot) {
              entry.repoRoot = b.repoRoot;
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
        clearSubscriberTimer(sub);
        sub.pendingScopes.clear();
        subscribers.delete(sub);
        for (const key of sub.watchKeys) {
          releaseWatch(key, sub);
        }
        sub.watchKeys.clear();
        syncDegradedTimer();
      },
      updateTargets(patch = {}) {
        if (closed || sub.unsubscribed) return;
        const merged = {
          repoRoot: 'repoRoot' in patch ? patch.repoRoot : sub.targets.repoRoot,
          conversationId:
            'conversationId' in patch ? patch.conversationId : sub.targets.conversationId,
          dataDir: 'dataDir' in patch ? patch.dataDir : sub.targets.dataDir,
          reviewDir: 'reviewDir' in patch ? patch.reviewDir : sub.targets.reviewDir,
          brainDir: 'brainDir' in patch ? patch.brainDir : sub.targets.brainDir,
          worktreePaths:
            'worktreePaths' in patch && Array.isArray(patch.worktreePaths)
              ? [...patch.worktreePaths]
              : sub.targets.worktreePaths,
        };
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

  function notifyMutation({ scope, repoRoot = null, conversationId = null } = {}) {
    if (closed || !scope) return;
    if (scope === 'git' && repoRoot) {
      emitRepoInvalidated(repoRoot, 'change');
    }

    const targetRepoKey = repoRoot ? canonicalKey(repoRoot) : null;
    for (const sub of subscribers) {
      if (sub.unsubscribed) continue;
      let match = false;
      if (scope === 'context' || scope === 'swarm') {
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
  }

  return {
    subscribe,
    onRepoInvalidated,
    notifyMutation,
    hasActiveWatch,
    getRevision,
    getStats,
    close,
  };
}
