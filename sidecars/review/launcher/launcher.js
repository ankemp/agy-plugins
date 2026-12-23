(() => {
  'use strict';

  const ACTIVE_POLL_MS = 1500;
  const IDLE_POLL_STEP1_MS = 3000;
  const IDLE_POLL_STEP2_MS = 6000;
  const UNFOCUSED_POLL_MS = 10000;
  const EMPTY_POLL_MS = 3000;
  const HIDDEN_POLL_MS = 60000;
  const STALE_MS = 10000;
  const FLASH_MS = 600;
  const MAX_BACKOFF_MS = 30000;

  const params = new URLSearchParams(window.location.search);
  const currentConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  const el = {
    app: document.getElementById('app'),
    loading: document.getElementById('loading'),
    shell: document.getElementById('shell'),
    header: document.getElementById('header'),
    live: document.getElementById('live'),
    liveLabel: document.getElementById('live-label'),
    errorBanner: document.getElementById('error-banner'),
    errorMessage: document.getElementById('error-message'),
    retryBtn: document.getElementById('retry-btn'),
    emptyView: document.getElementById('empty-view'),
    emptyRetryBtn: document.getElementById('empty-retry-btn'),
    activeView: document.getElementById('active-view'),
    repoName: document.getElementById('repo-name'),
    repoSelectWrap: document.getElementById('repo-select-wrap'),
    repoSelect: document.getElementById('repo-select'),
    branchPill: document.getElementById('branch-pill'),
    swarmTitle: document.getElementById('swarm-title'),
    changedCount: document.getElementById('changed-count'),
    changedLabel: document.getElementById('changed-label'),
    commentCount: document.getElementById('comment-count'),
    commentLabel: document.getElementById('comment-label'),
    badgesRow: document.getElementById('badges-row'),
    swarmPill: document.getElementById('swarm-pill'),
    swarmPillText: document.getElementById('swarm-pill-text'),
    roundBadge: document.getElementById('round-badge'),
    openBtn: document.getElementById('open-btn'),
    openBtnLabel: document.getElementById('open-btn-label'),
    actionError: document.getElementById('action-error'),
  };

  const state = {
    workspaceUris: [],
    workspaceKey: null,
    selectedRepoRoot: '',
    activeRepoRoot: '',
    etag: '',
    lastConvId: '',
    lastOk: Date.now(),
    hasLoaded: false,
    pollFlight: null,
    pendingPoll: false,
    contextReady: false,
    contextGen: 0,
    pollTimer: null,
    flashTimer: null,
    resizeRaf: null,
    reRegisterBackoffMs: 0,
    nextReRegisterAt: 0,
    unchangedStreak: 0,
    errorStreak: 0,
    windowFocused: true,
    pollAbortController: null,
    wasHidden: false,
    opening: false,
  };

  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();

    const nums = (computed.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = computed.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }

  function isPaneHidden() {
    return document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
  }

  function initObservers() {
    syncScheme();
    new MutationObserver(() => {
      syncScheme();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

    if (typeof ResizeObserver === 'function' && el.header && el.app) {
      const updateHeaderHeight = () => {
        el.app.style.setProperty('--header-h', `${el.header.offsetHeight}px`);
      };
      updateHeaderHeight();
      new ResizeObserver(updateHeaderHeight).observe(el.header);
    }

    const onResize = () => {
      const hidden = isPaneHidden();
      if (!hidden && state.wasHidden) {
        state.wasHidden = false;
        resumePolling(true);
      } else if (hidden && !state.wasHidden) {
        state.wasHidden = true;
        scheduleNextPoll();
      }
    };

    window.addEventListener('resize', () => {
      if (state.resizeRaf !== null) return;
      state.resizeRaf = requestAnimationFrame(() => {
        state.resizeRaf = null;
        onResize();
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (isPaneHidden()) {
        state.wasHidden = true;
        scheduleNextPoll();
      } else {
        state.wasHidden = false;
        resumePolling(true);
      }
    });

    window.addEventListener('blur', () => {
      state.windowFocused = false;
      document.documentElement.classList.add('launcher-unfocused');
      if (!state.pollFlight) {
        scheduleNextPoll();
      }
    });

    window.addEventListener('focus', () => {
      state.windowFocused = true;
      state.unchangedStreak = 0;
      document.documentElement.classList.remove('launcher-unfocused');
      resumePolling(true);
    });
  }

  async function apiPost(route, payload, opts = {}) {
    const hasSidecarFetch = typeof window.sidecar?.fetch === 'function';
    const fetchImpl = hasSidecarFetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const headers = { 'Content-Type': 'application/json' };
    if (!hasSidecarFetch) {
      const token = params.get('token');
      if (token) {
        headers['X-Sidecar-Token'] = token;
      }
    }
    const fetchOpts = {
      method: 'POST',
      headers,
      body: JSON.stringify(payload || {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    };
    const res = await fetchImpl(route, fetchOpts);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const message = json && typeof json.error === 'string' ? json.error : `${route}: ${res.status}`;
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  function showShell() {
    if (el.loading) el.loading.classList.add('hidden');
    if (el.shell) el.shell.classList.remove('hidden');
  }

  function setError(message) {
    if (!el.errorBanner || !el.errorMessage) return;
    if (message) {
      el.errorMessage.textContent = message;
      el.errorBanner.classList.remove('hidden');
    } else {
      el.errorBanner.classList.add('hidden');
      el.errorMessage.textContent = '';
    }
  }

  function setActionError(message) {
    if (!el.actionError) return;
    if (message) {
      el.actionError.textContent = message;
      el.actionError.classList.remove('hidden');
    } else {
      el.actionError.classList.add('hidden');
      el.actionError.textContent = '';
    }
  }

  function updateLiveIndicator(isStale) {
    if (!el.live || !el.liveLabel) return;
    el.live.classList.toggle('stale', isStale);
    el.liveLabel.textContent = isStale ? 'Reconnecting' : 'Live';
    el.live.title = isStale
      ? 'Connection interrupted — retrying automatically'
      : 'Live polling active';
  }

  function flashLive() {
    if (!el.live) return;
    el.live.classList.add('flash');
    if (state.flashTimer !== null) {
      clearTimeout(state.flashTimer);
    }
    state.flashTimer = setTimeout(() => {
      el.live.classList.remove('flash');
      state.flashTimer = null;
    }, FLASH_MS);
  }

  function renderRepos(repos, activeRepo) {
    const list = Array.isArray(repos) ? repos : [];
    const multi = list.length > 1;

    if (multi) {
      const target = activeRepo?.repoRoot || state.selectedRepoRoot || list[0].repoRoot;
      while (el.repoSelect.firstChild) {
        el.repoSelect.removeChild(el.repoSelect.firstChild);
      }
      for (const repo of list) {
        const option = document.createElement('option');
        option.value = repo.repoRoot;
        option.textContent = repo.name || repo.repoRoot;
        option.title = repo.repoRoot;
        el.repoSelect.appendChild(option);
      }
      const hasTarget = list.some((r) => r.repoRoot === target);
      const nextVal = hasTarget ? target : list[0].repoRoot;
      el.repoSelect.value = nextVal;
      el.repoSelect.classList.toggle('set', nextVal !== '');
      el.repoSelect.title = nextVal;
      el.repoName.classList.add('hidden');
      el.repoSelectWrap.classList.remove('hidden');
    } else {
      el.repoSelectWrap.classList.add('hidden');
      el.repoName.classList.remove('hidden');
      el.repoName.textContent = activeRepo?.name || '';
      el.repoName.title = activeRepo?.repoRoot || '';
    }
  }

  function formatRoundStatus(status) {
    if (status === 'awaiting_reply') return 'Awaiting reply';
    if (!status || status === 'open') return 'Open';
    return status;
  }

  function renderSummary(data) {
    showShell();
    const activeRepo = data?.activeRepo || null;
    const repos = Array.isArray(data?.repos) ? data.repos : [];

    if (!activeRepo) {
      state.activeRepoRoot = '';
      el.activeView.classList.add('hidden');
      el.emptyView.classList.remove('hidden');
      return;
    }

    state.activeRepoRoot = activeRepo.repoRoot || '';
    if (!state.selectedRepoRoot || !repos.some((r) => r.repoRoot === state.selectedRepoRoot)) {
      state.selectedRepoRoot = state.activeRepoRoot;
    }

    el.emptyView.classList.add('hidden');
    el.activeView.classList.remove('hidden');

    renderRepos(repos, activeRepo);

    const branchText = activeRepo.branch || (activeRepo.headSha ? activeRepo.headSha.slice(0, 7) : 'HEAD');
    el.branchPill.textContent = branchText;
    el.branchPill.title = branchText;

    const changed = Number.isFinite(data.changedFileCount) ? data.changedFileCount : 0;
    el.changedCount.textContent = String(changed);
    el.changedLabel.textContent = changed === 1 ? 'changed file' : 'changed files';

    const unresolved = Number.isFinite(data.unresolvedCommentCount) ? data.unresolvedCommentCount : 0;
    el.commentCount.textContent = String(unresolved);
    el.commentLabel.textContent = 'unresolved';

    const swarmSummary = data.swarmSummary && data.swarmSummary.active ? data.swarmSummary : null;
    if (swarmSummary && swarmSummary.title) {
      el.swarmTitle.textContent = swarmSummary.title;
      el.swarmTitle.title = swarmSummary.title;
      el.swarmTitle.classList.remove('hidden');
    } else {
      el.swarmTitle.textContent = '';
      el.swarmTitle.title = '';
      el.swarmTitle.classList.add('hidden');
    }

    let badgeVisible = false;
    if (swarmSummary) {
      const wavePart = swarmSummary.activeWave ? swarmSummary.activeWave : 'Swarm active';
      const workersPart =
        Number.isFinite(swarmSummary.totalWorkerCount) && swarmSummary.totalWorkerCount > 0
          ? ` · ${swarmSummary.activeWorkerCount}/${swarmSummary.totalWorkerCount} active`
          : '';
      const label = `${wavePart}${workersPart}`;
      el.swarmPillText.textContent = label;
      el.swarmPill.title = swarmSummary.title ? `${swarmSummary.title}\n${label}` : label;
      el.swarmPill.classList.remove('hidden');
      badgeVisible = true;
    } else {
      el.swarmPillText.textContent = '';
      el.swarmPill.title = '';
      el.swarmPill.classList.add('hidden');
    }

    const openRound = data.openRound || null;
    if (openRound) {
      const statusText = formatRoundStatus(openRound.status);
      const label = Number.isFinite(openRound.index)
        ? `Round ${openRound.index} · ${statusText}`
        : `${openRound.roundId || 'Round'} · ${statusText}`;
      el.roundBadge.textContent = label;
      el.roundBadge.title = openRound.mode ? `${label} (${openRound.mode})` : label;
      el.roundBadge.classList.remove('hidden');
      badgeVisible = true;
    } else {
      el.roundBadge.textContent = '';
      el.roundBadge.title = '';
      el.roundBadge.classList.add('hidden');
    }

    el.badgesRow.classList.toggle('hidden', !badgeVisible);
  }

  function currentPollDelay() {
    if (isPaneHidden()) return HIDDEN_POLL_MS;
    if (state.errorStreak > 0) {
      return Math.min(MAX_BACKOFF_MS, ACTIVE_POLL_MS * (2 ** state.errorStreak));
    }
    if (!state.windowFocused) return UNFOCUSED_POLL_MS;
    if (!state.activeRepoRoot) return EMPTY_POLL_MS;
    if (state.unchangedStreak >= 6) return IDLE_POLL_STEP2_MS;
    if (state.unchangedStreak >= 3) return IDLE_POLL_STEP1_MS;
    return ACTIVE_POLL_MS;
  }

  function stopPolling() {
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    stopPolling();
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      if (isPaneHidden()) {
        state.wasHidden = true;
        scheduleNextPoll();
        return;
      }
      void pollSummary();
    }, currentPollDelay());
  }

  async function syncContext(workspaceUris, force = false) {
    const normalized = Array.isArray(workspaceUris)
      ? workspaceUris.filter((u) => typeof u === 'string' && u.length > 0)
      : [];
    const nextKey = normalized.join('\0');
    if (!force && state.workspaceKey !== null && nextKey === state.workspaceKey) {
      return;
    }

    const gen = ++state.contextGen;
    const convId = currentConv();
    state.workspaceUris = normalized;
    state.workspaceKey = nextKey;
    state.lastConvId = convId;
    state.selectedRepoRoot = '';
    state.activeRepoRoot = '';
    state.etag = '';

    try {
      const res = await apiPost('/api/context', {
        conversationId: convId || null,
        workspaceUris: normalized,
      });
      if (gen !== state.contextGen) return;
      state.contextReady = true;
      state.reRegisterBackoffMs = 0;
      state.nextReRegisterAt = 0;
      setError('');
      if (Array.isArray(res?.repos) && res.repos.length > 0) {
        state.selectedRepoRoot = res.repos[0].repoRoot;
      }
      await pollSummary({ force: true });
    } catch (err) {
      if (gen !== state.contextGen) return;
      state.contextReady = false;
      handlePollError(err);
      scheduleNextPoll();
    }
  }

  function handlePollError(err) {
    const isStale = Date.now() - state.lastOk > STALE_MS;
    updateLiveIndicator(isStale);
    if (!state.hasLoaded || isStale) {
      showShell();
      setError(err instanceof Error ? err.message : 'Unable to reach review server.');
    }
  }

  async function pollSummary({ force = false } = {}) {
    if (!force && isPaneHidden()) {
      state.wasHidden = true;
      scheduleNextPoll();
      return;
    }

    const convId = currentConv();
    if (convId !== state.lastConvId) {
      state.lastConvId = convId;
      state.contextReady = false;
      state.etag = '';
      state.selectedRepoRoot = '';
      state.activeRepoRoot = '';
      if (state.workspaceUris.length > 0) {
        void syncContext(state.workspaceUris, true);
        return;
      }
    }

    if (!state.contextReady && state.workspaceUris.length > 0) {
      if (Date.now() >= state.nextReRegisterAt) {
        void syncContext(state.workspaceUris, true);
      } else {
        scheduleNextPoll();
      }
      return;
    }

    if (state.pollFlight !== null && !force) {
      state.pendingPoll = true;
      return;
    }

    if (force && state.pollAbortController) {
      state.pollAbortController.abort();
      state.pollAbortController = null;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.pollAbortController = controller;

    const flight = {};
    state.pollFlight = flight;
    state.pendingPoll = false;
    const gen = state.contextGen;
    const hadLoaded = state.hasLoaded;

    try {
      const data = await apiPost(
        '/api/launcher/summary',
        {
          conversationId: convId || null,
          repoRoot: state.selectedRepoRoot || null,
          etag: state.etag,
        },
        controller ? { signal: controller.signal } : {},
      );
      if (gen !== state.contextGen || state.pollFlight !== flight) return;

      state.lastOk = Date.now();
      state.hasLoaded = true;
      state.reRegisterBackoffMs = 0;
      state.nextReRegisterAt = 0;
      state.errorStreak = 0;
      updateLiveIndicator(false);
      setError('');

      if (data && data.unchanged === true) {
        state.unchangedStreak += 1;
        return;
      }
      state.unchangedStreak = 0;
      state.etag = typeof data?.etag === 'string' ? data.etag : '';
      renderSummary(data);
      if (hadLoaded) {
        flashLive();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (gen !== state.contextGen || state.pollFlight !== flight) return;
      if (err && err.status === 403 && state.workspaceUris.length > 0) {
        state.contextReady = false;
        if (Date.now() >= state.nextReRegisterAt) {
          const nextBackoff =
            state.reRegisterBackoffMs === 0
              ? 1000
              : Math.min(state.reRegisterBackoffMs * 2, MAX_BACKOFF_MS);
          state.reRegisterBackoffMs = nextBackoff;
          state.nextReRegisterAt = Date.now() + nextBackoff;
          void syncContext(state.workspaceUris, true);
          return;
        }
      } else {
        state.errorStreak += 1;
      }
      handlePollError(err);
    } finally {
      if (state.pollAbortController === controller) {
        state.pollAbortController = null;
      }
      if (state.pollFlight === flight) {
        state.pollFlight = null;
        if (state.pendingPoll) {
          state.pendingPoll = false;
          void pollSummary();
        } else {
          scheduleNextPoll();
        }
      }
    }
  }

  function resumePolling(immediate) {
    stopPolling();
    if (isPaneHidden()) {
      state.wasHidden = true;
      scheduleNextPoll();
      return;
    }
    if (immediate) {
      void pollSummary();
    } else {
      scheduleNextPoll();
    }
  }

  async function handleOpenReview() {
    if (state.opening) return;
    state.opening = true;
    setActionError('');
    el.openBtn.disabled = true;
    el.openBtnLabel.textContent = 'Opening…';

    const useExternal = typeof window.sidecar?.ui?.openExternal === 'function';
    let popup = null;
    if (!useExternal) {
      popup = window.open('', '_blank');
      if (popup) {
        popup.opener = null;
      }
    }

    try {
      const convId = currentConv();
      const repoRoot = state.selectedRepoRoot || state.activeRepoRoot || null;
      const res = await apiPost('/api/launcher/open-url', {
        conversationId: convId || null,
        repoRoot,
      });
      const url = typeof res?.url === 'string' ? res.url : '';
      if (!url) {
        throw new Error('Server did not return a review URL.');
      }
      if (useExternal) {
        window.sidecar.ui.openExternal(url);
      } else if (popup && !popup.closed) {
        popup.location.href = url;
      } else {
        setActionError(`Popup blocked. Open this URL manually: ${url}`);
      }
    } catch (err) {
      if (popup && !popup.closed) {
        popup.close();
      }
      setActionError(err instanceof Error ? err.message : 'Failed to open review UI.');
    } finally {
      state.opening = false;
      el.openBtn.disabled = false;
      el.openBtnLabel.textContent = 'Open Review in Browser';
    }
  }

  function wireControls() {
    el.repoSelect.addEventListener('change', () => {
      const nextRepo = el.repoSelect.value;
      el.repoSelect.classList.toggle('set', nextRepo !== '');
      el.repoSelect.title = nextRepo;
      state.contextGen += 1;
      state.selectedRepoRoot = nextRepo;
      state.activeRepoRoot = '';
      state.etag = '';
      setActionError('');
      void pollSummary({ force: true });
    });

    el.openBtn.addEventListener('click', () => {
      void handleOpenReview();
    });

    const retry = () => {
      state.etag = '';
      state.reRegisterBackoffMs = 0;
      state.nextReRegisterAt = 0;
      setError('');
      void syncContext(state.workspaceUris, true);
      resumePolling(false);
    };

    el.retryBtn.addEventListener('click', retry);
    el.emptyRetryBtn.addEventListener('click', retry);
  }

  async function boot() {
    initObservers();
    wireControls();

    let initialUris = [];
    if (typeof window.sidecar?.getWorkspaceUris === 'function') {
      try {
        initialUris = await window.sidecar.getWorkspaceUris();
      } catch {
        initialUris = [];
      }
    }

    await syncContext(initialUris);

    if (typeof window.sidecar?.onWorkspaceChange === 'function') {
      window.sidecar.onWorkspaceChange((uris) => {
        void syncContext(uris);
      });
    }

    resumePolling(false);
  }

  void boot();
})();
