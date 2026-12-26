/**
 * Parse a single SSE event block (delimited by `\n\n`) into an event payload,
 * a comment-only keepalive marker, or `null` if the block contains neither.
 *
 * @param {string} block
 * @returns {{ event: string, data: string } | { keepalive: true } | null}
 */
export function parseSseBlock(block) {
  let event = 'message';
  const dataLines = [];
  let sawComment = false;

  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    if (line.startsWith(':')) {
      sawComment = true;
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      event = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return sawComment ? { keepalive: true } : null;
  }
  return { event, data: dataLines.join('\n') };
}

/**
 * Read a `text/event-stream` Fetch `Response`, normalizing split CRLF chunk
 * boundaries, flushing any dangling trailing `\r` at EOF, firing `onKeepalive`
 * once per comment-only block, canceling the reader on error or abort, and
 * always releasing the reader lock in `finally`.
 *
 * @param {Response} response
 * @param {{
 *   onEvent: (event: { event: string, data: string }) => void,
 *   onKeepalive?: () => void,
 *   signal?: AbortSignal | null,
 * }} options
 * @returns {Promise<void>}
 */
export async function readSseStream(response, { onEvent, onKeepalive, signal }) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    throw new Error('SSE response missing readable body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let trailingCr = false;
  let shouldCancel = false;

  const appendChunkText = (chunk) => {
    if (!chunk) return;
    let normalized = trailingCr ? `\r${chunk}` : chunk;
    trailingCr = false;
    if (normalized.endsWith('\r')) {
      trailingCr = true;
      normalized = normalized.slice(0, -1);
    }
    buffer += normalized.replace(/\r\n/g, '\n');
  };

  const dispatchBlock = (block) => {
    const parsed = parseSseBlock(block);
    if (!parsed) return;
    if ('keepalive' in parsed) {
      onKeepalive?.();
      return;
    }
    onEvent(parsed);
  };

  try {
    while (true) {
      if (signal?.aborted) {
        shouldCancel = true;
        break;
      }
      const { value, done } = await reader.read();
      if (done) break;
      appendChunkText(decoder.decode(value, { stream: true }));

      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        dispatchBlock(block);
        if (signal?.aborted) {
          shouldCancel = true;
          break;
        }
        sepIdx = buffer.indexOf('\n\n');
      }
      if (shouldCancel) break;
    }

    if (!shouldCancel && !signal?.aborted) {
      appendChunkText(decoder.decode());
      if (trailingCr) {
        buffer += '\r';
        trailingCr = false;
      }
      if (buffer.trim().length > 0) {
        dispatchBlock(buffer);
      }
    } else {
      shouldCancel = true;
    }
  } catch (err) {
    shouldCancel = true;
    throw err;
  } finally {
    if (shouldCancel || signal?.aborted) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors on aborted/closed streams
      }
    }
    try {
      reader.releaseLock?.();
    } catch {
      // ignore release errors
    }
  }
}

/**
 * Create a visibility-aware exponential-backoff SSE reconnection controller
 * that manages `AbortController` teardown, reconnect timers, and visibility
 * pause/resume transitions.
 *
 * @param {{
 *   baseMs: number,
 *   maxMs: number,
 *   isHidden?: () => boolean,
 *   onConnect: () => void | Promise<void>,
 *   onPause?: () => void,
 *   onResume?: () => void,
 *   onScheduleReconnect?: (delayMs: number, attempt: number) => void,
 *   visibilityTarget?: { addEventListener: Function, removeEventListener?: Function } | null,
 * }} options
 */
export function createSseReconnectLoop({
  baseMs,
  maxMs,
  isHidden = () => false,
  onConnect,
  onPause,
  onResume,
  onScheduleReconnect,
  visibilityTarget = null,
}) {
  let activeController = null;
  let reconnectTimer = null;
  let attempt = 0;
  let paused = false;
  let disposed = false;
  let listening = false;

  const clearTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const abort = () => {
    clearTimer();
    if (activeController) {
      const ctrl = activeController;
      activeController = null;
      ctrl.abort();
    }
  };

  const beginAttempt = () => {
    abort();
    if (disposed) return null;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeController = controller;
    return controller;
  };

  const isCurrent = (controller) => !disposed && activeController === controller;

  const finishAttempt = (controller) => {
    if (activeController === controller) {
      activeController = null;
    }
  };

  const isActive = () => activeController !== null;

  const resetBackoff = () => {
    attempt = 0;
  };

  const pause = () => {
    paused = true;
    abort();
    onPause?.();
  };

  const resume = () => {
    if (disposed) return;
    paused = false;
    if (onResume) {
      onResume();
    } else {
      void onConnect();
    }
  };

  const syncVisibility = () => {
    if (disposed) return;
    const hidden = isHidden();
    if (!hidden && paused) {
      resume();
    } else if (hidden && !paused) {
      pause();
    }
  };

  const scheduleReconnect = (delayOverride = null) => {
    clearTimer();
    if (disposed) return false;
    if (isHidden()) {
      pause();
      return false;
    }

    let delay;
    let currentAttempt = attempt;
    if (delayOverride !== null && delayOverride !== undefined) {
      delay = delayOverride;
    } else {
      delay = Math.min(maxMs, baseMs * 2 ** attempt);
      attempt += 1;
      currentAttempt = attempt;
    }

    onScheduleReconnect?.(delay, currentAttempt);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (disposed) return;
      if (isHidden()) {
        pause();
        return;
      }
      void onConnect();
    }, delay);

    return true;
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isHidden()) {
      pause();
    } else {
      resume();
    }
  };

  const start = () => {
    if (disposed || listening || !visibilityTarget) return;
    listening = true;
    visibilityTarget.addEventListener('visibilitychange', onVisibilityChange);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    abort();
    if (
      listening &&
      visibilityTarget &&
      typeof visibilityTarget.removeEventListener === 'function'
    ) {
      visibilityTarget.removeEventListener('visibilitychange', onVisibilityChange);
    }
    listening = false;
  };

  return {
    abort,
    clearTimer,
    beginAttempt,
    isCurrent,
    finishAttempt,
    isActive,
    resetBackoff,
    scheduleReconnect,
    pause,
    resume,
    syncVisibility,
    isPaused: () => paused,
    start,
    dispose,
  };
}
