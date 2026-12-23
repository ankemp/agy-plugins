(() => {
  'use strict';

  const POLL_MS = 2500;
  const STALE_MS = 10000;
  const FLASH_MS = 600;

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
    lastOk: Date.now(),
    hasLoaded: false,
    inFlight: false,
    contextReady: false,
    contextGen: 0,
    pollTimer: null,
    flashTimer: null,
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

  function initObservers() {
    syncScheme();
    new MutationObserver(() => {
      syncScheme();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

    if (typeof ResizeObserver === 'function') {
      if (el.header && el.app) {
        const updateHeaderHeight = () => {
          el.app.style.setProperty('--header-h', `${el.header.offsetHeight}px`);
        };
        updateHeaderHeight();
        new ResizeObserver(updateHeaderHeight).observe(el.header);
      }

      new ResizeObserver(() => {
        const hidden = isPaneHidden();
        if (!hidden && state.wasHidden) {
          state.wasHidden = false;
          resumePolling(true);
        } else if (hidden) {
          state.wasHidden = true;
          stopPolling();
        }
      }).observe(document.documentElement);
    }

    document.addEventListener('visibilitychange', () => {
      if (isPaneHidden()) {
        state.wasHidden = true;
        stopPolling();
      } else {
        state.wasHidden = false;
        resumePolling(true);
      }
    });
  }

  function isPaneHidden() {
    const docEl = document.documentElement;
    return document.hidden || docEl.clientWidth === 0 || docEl.clientHeight === 0;
  }

  async function apiPost(route, payload) {
    const fetchImpl = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fetchImpl(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const message = json && typeof json.error === 'string' ? json.error : `${route}: ${res.status}`;
      throw new Error(message);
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
      const prev = el.repoSelect.value || state.selectedRepoRoot || (activeRepo?.repoRoot ?? '');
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
      const hasPrev = list.some((r) => r.repoRoot === prev);
      const nextVal = hasPrev ? prev : (activeRepo?.repoRoot || list[0].repoRoot);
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
      const label = Number.isFinite(openRound.index)
        ? `Round ${openRound.index} · ${openRound.status || 'open'}`
        : `${openRound.roundId || 'Round'} · ${openRound.status || 'open'}`;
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

  async function syncContext(workspaceUris, force = false) {
    const normalized = Array.isArray(workspaceUris)
      ? workspaceUris.filter((u) => typeof u === 'string' && u.length > 0)
      : [];
    const nextKey = normalized.join('\0');
    if (!force && state.workspaceKey !== null && nextKey === state.workspaceKey) {
      return;
    }

    const gen = ++state.contextGen;
    state.workspaceUris = normalized;
    state.workspaceKey = nextKey;
    state.selectedRepoRoot = '';
    state.activeRepoRoot = '';
    state.etag = '';

    const convId = currentConv();
    try {
      const res = await apiPost('/api/context', {
        conversationId: convId || null,
        workspaceUris: normalized,
      });
      if (gen !== state.contextGen) return;
      state.contextReady = true;
      setError('');
      if (Array.isArray(res?.repos) && res.repos.length > 0) {
        state.selectedRepoRoot = res.repos[0].repoRoot;
      }
      await pollSummary();
    } catch (err) {
      if (gen !== state.contextGen) return;
      state.contextReady = false;
      handlePollError(err);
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

  async function pollSummary() {
    if (state.inFlight || isPaneHidden()) return;
    state.inFlight = true;
    const gen = state.contextGen;
    const convId = currentConv();
    const hadLoaded = state.hasLoaded;

    try {
      const data = await apiPost('/api/launcher/summary', {
        conversationId: convId || null,
        repoRoot: state.selectedRepoRoot || null,
        etag: state.etag,
      });
      if (gen !== state.contextGen) return;

      state.lastOk = Date.now();
      state.hasLoaded = true;
      updateLiveIndicator(false);
      setError('');

      if (data && data.unchanged === true) {
        return;
      }
      state.etag = typeof data?.etag === 'string' ? data.etag : '';
      renderSummary(data);
      if (hadLoaded) {
        flashLive();
      }
    } catch (err) {
      if (gen !== state.contextGen) return;
      handlePollError(err);
    } finally {
      state.inFlight = false;
    }
  }

  function stopPolling() {
    if (state.pollTimer !== null) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function resumePolling(immediate) {
    stopPolling();
    if (isPaneHidden()) {
      state.wasHidden = true;
      return;
    }
    if (immediate) {
      void pollSummary();
    }
    state.pollTimer = setInterval(() => {
      if (isPaneHidden()) {
        state.wasHidden = true;
        stopPolling();
        return;
      }
      void pollSummary();
    }, POLL_MS);
  }

  async function handleOpenReview() {
    if (state.opening) return;
    state.opening = true;
    setActionError('');
    el.openBtn.disabled = true;
    el.openBtnLabel.textContent = 'Opening…';

    try {
      const convId = currentConv();
      const repoRoot = state.activeRepoRoot || state.selectedRepoRoot || null;
      const res = await apiPost('/api/launcher/open-url', {
        conversationId: convId || null,
        repoRoot,
      });
      const url = typeof res?.url === 'string' ? res.url : '';
      if (!url) {
        throw new Error('Server did not return a review URL.');
      }
      if (typeof window.sidecar?.ui?.openExternal === 'function') {
        window.sidecar.ui.openExternal(url);
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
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
      state.selectedRepoRoot = nextRepo;
      state.etag = '';
      setActionError('');
      void pollSummary();
    });

    el.openBtn.addEventListener('click', () => {
      void handleOpenReview();
    });

    const retry = () => {
      state.etag = '';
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

    if (typeof window.sidecar?.onWorkspaceChange === 'function') {
      window.sidecar.onWorkspaceChange((uris) => {
        void syncContext(uris);
      });
    }

    let initialUris = [];
    if (typeof window.sidecar?.getWorkspaceUris === 'function') {
      try {
        initialUris = await window.sidecar.getWorkspaceUris();
      } catch {
        initialUris = [];
      }
    }

    await syncContext(initialUris);
    resumePolling(false);
  }

  void boot();
})();
