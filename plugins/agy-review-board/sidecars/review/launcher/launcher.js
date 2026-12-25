(() => {
  'use strict';

  const STALE_MS = 10000;
  const FLASH_MS = 600;
  const BASE_RECONNECT_MS = 1000;
  const MAX_BACKOFF_MS = 30000;
  const CONV_CHECK_MS = 1000;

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
    booted: false,
    syncInFlightCount: 0,
    contextReady: false,
    contextGen: 0,
    reconnectTimer: null,
    convCheckTimer: null,
    flashTimer: null,
    resizeRaf: null,
    reRegisterBackoffMs: 0,
    nextReRegisterAt: 0,
    errorStreak: 0,
    windowFocused: true,
    streamAbortController: null,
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
        resumeFromVisible();
      } else if (hidden && !state.wasHidden) {
        pauseForHidden();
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
        pauseForHidden();
      } else {
        resumeFromVisible();
      }
    });

    window.addEventListener('blur', () => {
      state.windowFocused = false;
      document.documentElement.classList.add('launcher-unfocused');
    });

    window.addEventListener('focus', () => {
      state.windowFocused = true;
      document.documentElement.classList.remove('launcher-unfocused');
      if (!isPaneHidden() && state.booted && state.syncInFlightCount === 0) {
        const switched = checkConversationSwitch();
        if (!switched && !state.streamAbortController) {
          void openSummaryStream();
        }
      }
    });
  }

  function buildFetchHeaders() {
    const hasSidecarFetch = typeof window.sidecar?.fetch === 'function';
    const headers = { 'Content-Type': 'application/json' };
    if (!hasSidecarFetch) {
      const token = params.get('token');
      if (token) {
        headers['X-Sidecar-Token'] = token;
      }
    }
    return {
      fetchImpl: hasSidecarFetch ? window.sidecar.fetch.bind(window.sidecar) : fetch,
      headers,
    };
  }

  async function apiPost(route, payload, opts = {}) {
    const { fetchImpl, headers } = buildFetchHeaders();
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

  async function readSseStream(response, { onEvent, onKeepalive, signal }) {
    if (!response.body || typeof response.body.getReader !== 'function') {
      throw new Error('SSE stream body is unavailable');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let trailingCr = false;

    const dispatchBlock = (block) => {
      if (!block) return;
      const lines = block.split('\n');
      let eventType = '';
      const dataLines = [];
      for (const line of lines) {
        if (!line) continue;
        if (line.startsWith(':')) {
          onKeepalive?.();
          continue;
        }
        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') {
          eventType = value;
        } else if (field === 'data') {
          dataLines.push(value);
        }
      }
      if (dataLines.length > 0) {
        onEvent({ event: eventType || 'message', data: dataLines.join('\n') });
      }
    };

    try {
      while (true) {
        if (signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        let chunk = decoder.decode(value, { stream: true });
        if (trailingCr) {
          chunk = '\r' + chunk;
          trailingCr = false;
        }
        if (chunk.endsWith('\r')) {
          trailingCr = true;
          chunk = chunk.slice(0, -1);
        }
        buffer += chunk.replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          dispatchBlock(block);
          if (signal?.aborted) break;
          boundary = buffer.indexOf('\n\n');
        }
      }
      if (!signal?.aborted && buffer.trim().length > 0) {
        dispatchBlock(buffer.replace(/\r\n/g, '\n'));
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors on aborted/closed streams
      }
    }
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
      : 'Live streaming active';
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

  function clearReconnectTimer() {
    if (state.reconnectTimer !== null) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function abortStream() {
    if (state.streamAbortController) {
      const ctrl = state.streamAbortController;
      state.streamAbortController = null;
      ctrl.abort();
    }
  }

  function stopConvCheckTimer() {
    if (state.convCheckTimer !== null) {
      clearInterval(state.convCheckTimer);
      state.convCheckTimer = null;
    }
  }

  function startConvCheckTimer() {
    if (state.convCheckTimer !== null || isPaneHidden()) return;
    state.convCheckTimer = setInterval(() => {
      if (isPaneHidden()) {
        pauseForHidden();
        return;
      }
      checkConversationSwitch();
    }, CONV_CHECK_MS);
  }

  function pauseForHidden() {
    state.wasHidden = true;
    abortStream();
    clearReconnectTimer();
    stopConvCheckTimer();
  }

  function resumeFromVisible() {
    state.wasHidden = false;
    startConvCheckTimer();
    if (!state.booted || state.syncInFlightCount > 0) return;
    const switched = checkConversationSwitch();
    if (!switched && !state.streamAbortController) {
      void openSummaryStream();
    }
  }

  function scheduleReconnect(delayOverride = null) {
    clearReconnectTimer();
    if (isPaneHidden()) {
      state.wasHidden = true;
      stopConvCheckTimer();
      return;
    }
    const delay =
      delayOverride !== null
        ? delayOverride
        : Math.min(MAX_BACKOFF_MS, BASE_RECONNECT_MS * (2 ** Math.max(0, state.errorStreak - 1)));
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      if (isPaneHidden()) {
        pauseForHidden();
        return;
      }
      void openSummaryStream();
    }, delay);
  }

  function checkConversationSwitch() {
    const convId = currentConv();
    if (convId === state.lastConvId) {
      return false;
    }
    state.contextGen += 1;
    state.lastConvId = convId;
    state.contextReady = false;
    state.etag = '';
    state.selectedRepoRoot = '';
    state.activeRepoRoot = '';
    state.reRegisterBackoffMs = 0;
    state.nextReRegisterAt = 0;
    abortStream();
    clearReconnectTimer();
    if (state.workspaceUris.length > 0) {
      void syncContext(state.workspaceUris, true);
    } else {
      void openSummaryStream({ forceReset: true });
    }
    return true;
  }

  async function syncContext(workspaceUris, force = false) {
    const normalized = Array.isArray(workspaceUris)
      ? workspaceUris.filter((u) => typeof u === 'string' && u.length > 0)
      : [];
    const nextKey = normalized.join('\0');
    const convId = currentConv();
    const convChanged = convId !== state.lastConvId;
    if (!force && !convChanged && state.workspaceKey !== null && nextKey === state.workspaceKey) {
      return;
    }

    if (convChanged) {
      state.lastConvId = convId;
      state.etag = '';
      state.selectedRepoRoot = '';
      state.activeRepoRoot = '';
      state.contextReady = false;
      state.reRegisterBackoffMs = 0;
      state.nextReRegisterAt = 0;
    }

    abortStream();
    clearReconnectTimer();
    const gen = ++state.contextGen;
    state.workspaceUris = normalized;
    state.workspaceKey = nextKey;
    state.lastConvId = convId;
    state.selectedRepoRoot = '';
    state.activeRepoRoot = '';
    state.etag = '';

    state.syncInFlightCount += 1;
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
      if (!isPaneHidden()) {
        startConvCheckTimer();
        void openSummaryStream({ forceReset: true });
      } else {
        state.wasHidden = true;
      }
    } catch (err) {
      if (gen !== state.contextGen) return;
      state.contextReady = false;
      state.errorStreak += 1;
      handleStreamError(err);
      scheduleReconnect();
    } finally {
      state.syncInFlightCount = Math.max(0, state.syncInFlightCount - 1);
    }
  }

  function handleStreamError(err) {
    const isStale = Date.now() - state.lastOk > STALE_MS;
    updateLiveIndicator(isStale);
    if (!state.hasLoaded || isStale) {
      showShell();
      setError(err instanceof Error ? err.message : 'Unable to reach review server.');
    }
  }

  async function openSummaryStream({ forceReset = false } = {}) {
    if (isPaneHidden()) {
      pauseForHidden();
      return;
    }

    if (checkConversationSwitch()) {
      return;
    }

    if (!state.contextReady && state.workspaceUris.length > 0) {
      if (Date.now() >= state.nextReRegisterAt) {
        const nextBackoff =
          state.reRegisterBackoffMs === 0
            ? BASE_RECONNECT_MS
            : Math.min(state.reRegisterBackoffMs * 2, MAX_BACKOFF_MS);
        state.reRegisterBackoffMs = nextBackoff;
        state.nextReRegisterAt = Date.now() + nextBackoff;
        void syncContext(state.workspaceUris, true);
      } else {
        scheduleReconnect(Math.max(BASE_RECONNECT_MS, state.nextReRegisterAt - Date.now()));
      }
      return;
    }

    abortStream();
    clearReconnectTimer();

    if (forceReset) {
      state.etag = '';
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.streamAbortController = controller;
    const gen = state.contextGen;
    const convId = currentConv();
    let hadLoaded = state.hasLoaded;
    let streamError = null;

    const { fetchImpl, headers } = buildFetchHeaders();
    const payload = {
      conversationId: convId || null,
      ...(state.selectedRepoRoot ? { repoRoot: state.selectedRepoRoot } : {}),
      ...(!forceReset && state.etag ? { lastEtag: state.etag } : {}),
    };

    try {
      const res = await fetchImpl('/api/launcher/stream', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      });

      if (gen !== state.contextGen || state.streamAbortController !== controller || controller?.signal.aborted) {
        return;
      }

      if (!res.ok) {
        let message = `/api/launcher/stream: ${res.status}`;
        try {
          const text = await res.text();
          const json = text ? JSON.parse(text) : null;
          if (json && typeof json.error === 'string') {
            message = json.error;
          }
        } catch {
          // ignore body read/parse error
        }
        const err = new Error(message);
        err.status = res.status;
        throw err;
      }

      await readSseStream(res, {
        signal: controller?.signal,
        onKeepalive: () => {
          if (gen !== state.contextGen || state.streamAbortController !== controller || controller?.signal.aborted) {
            return;
          }
          state.lastOk = Date.now();
        },
        onEvent: ({ event, data }) => {
          if (gen !== state.contextGen || state.streamAbortController !== controller || controller?.signal.aborted) {
            return;
          }
          if (checkConversationSwitch()) {
            return;
          }
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = null;
          }

          if (event === 'summary' && parsed) {
            state.lastOk = Date.now();
            state.hasLoaded = true;
            state.errorStreak = 0;
            state.reRegisterBackoffMs = 0;
            state.nextReRegisterAt = 0;
            state.etag = typeof parsed.etag === 'string' ? parsed.etag : '';
            updateLiveIndicator(false);
            setError('');
            renderSummary(parsed);
            if (hadLoaded) {
              flashLive();
            }
            hadLoaded = true;
          } else if (event === 'unchanged') {
            state.lastOk = Date.now();
            state.hasLoaded = true;
            state.errorStreak = 0;
            state.reRegisterBackoffMs = 0;
            state.nextReRegisterAt = 0;
            if (parsed && typeof parsed.etag === 'string') {
              state.etag = parsed.etag;
            }
            updateLiveIndicator(false);
            setError('');
          } else if (event === 'error') {
            streamError = new Error(
              parsed && typeof parsed.error === 'string' ? parsed.error : 'Stream error',
            );
            if (controller) {
              controller.abort();
            }
          }
        },
      });

      if (streamError) {
        throw streamError;
      }

      if (gen !== state.contextGen || state.streamAbortController !== controller || controller?.signal.aborted) {
        return;
      }
      // Server closed stream unexpectedly without error while visible.
      state.streamAbortController = null;
      state.errorStreak += 1;
      scheduleReconnect();
    } catch (err) {
      const effectiveErr = streamError || err;
      if (!streamError && ((err && err.name === 'AbortError') || controller?.signal.aborted)) return;
      if (gen !== state.contextGen || state.streamAbortController !== controller) return;

      state.streamAbortController = null;
      if (!streamError && effectiveErr && effectiveErr.status === 403 && state.workspaceUris.length > 0) {
        state.contextReady = false;
        if (Date.now() >= state.nextReRegisterAt) {
          const nextBackoff =
            state.reRegisterBackoffMs === 0
              ? BASE_RECONNECT_MS
              : Math.min(state.reRegisterBackoffMs * 2, MAX_BACKOFF_MS);
          state.reRegisterBackoffMs = nextBackoff;
          state.nextReRegisterAt = Date.now() + nextBackoff;
          void syncContext(state.workspaceUris, true);
          return;
        }
        handleStreamError(effectiveErr);
        scheduleReconnect(Math.max(BASE_RECONNECT_MS, state.nextReRegisterAt - Date.now()));
        return;
      }

      state.errorStreak += 1;
      handleStreamError(effectiveErr);
      scheduleReconnect();
    } finally {
      if (state.streamAbortController === controller) {
        state.streamAbortController = null;
      }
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
      void openSummaryStream({ forceReset: true });
    });

    el.openBtn.addEventListener('click', () => {
      void handleOpenReview();
    });

    const retry = () => {
      state.etag = '';
      state.errorStreak = 0;
      state.reRegisterBackoffMs = 0;
      state.nextReRegisterAt = 0;
      setError('');
      void syncContext(state.workspaceUris, true);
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
    state.booted = true;

    if (typeof window.sidecar?.onWorkspaceChange === 'function') {
      window.sidecar.onWorkspaceChange((uris) => {
        void syncContext(uris);
      });
    }

    if (!isPaneHidden()) {
      startConvCheckTimer();
    } else {
      state.wasHidden = true;
    }
  }

  void boot();
})();
