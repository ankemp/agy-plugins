export const DEFAULT_INITIAL_FALLBACK_DELAY_MS = 150;
export const DEFAULT_TOOL_INPUT_FALLBACK_DELAY_MS = 5000;

/**
 * Extract a validated initial full state payload from an `open_project_manager` tool result.
 *
 * @param {unknown} result
 * @returns {{ projects: Array<object>, cruft: object, summary: object } | null}
 */
export function extractHydratedState(result) {
  const candidate = result?.structuredContent?.initialState;
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }
  if (!Array.isArray(candidate.projects)) {
    return null;
  }
  if (!candidate.cruft || typeof candidate.cruft !== 'object') {
    return null;
  }
  if (!candidate.summary || typeof candidate.summary !== 'object') {
    return null;
  }
  return candidate;
}

/**
 * Coordinate initial UI state hydration from `app.ontoolresult` with automatic fallback to
 * `app_get_state` (`onFallbackFetch`) when the host omits initial state or never sends a tool result.
 *
 * @param {{
 *   onHydrate: (initialState: { projects: Array<object>, cruft: object, summary: object }) => void,
 *   onFallbackFetch: () => void | Promise<void>,
 *   fallbackDelayMs?: number,
 *   toolInputFallbackDelayMs?: number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 * }} options
 */
export function createInitialHydrationController({
  onHydrate,
  onFallbackFetch,
  fallbackDelayMs = DEFAULT_INITIAL_FALLBACK_DELAY_MS,
  toolInputFallbackDelayMs = DEFAULT_TOOL_INPUT_FALLBACK_DELAY_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let settled = false;
  let connected = false;
  let toolInputSeen = false;
  let needsImmediateFetch = false;
  let timer = null;

  function clearTimer() {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function scheduleFallback(delayMs) {
    clearTimer();
    timer = setTimeoutFn(() => {
      timer = null;
      if (settled) return;
      settled = true;
      onFallbackFetch();
    }, delayMs);
  }

  return {
    handleToolInput() {
      toolInputSeen = true;
      if (connected && !settled && timer !== null) {
        scheduleFallback(toolInputFallbackDelayMs);
      }
    },

    handleToolResult(result) {
      const initialState = extractHydratedState(result);
      if (initialState) {
        clearTimer();
        settled = true;
        needsImmediateFetch = false;
        onHydrate(initialState);
        return true;
      }

      if (!settled) {
        clearTimer();
        if (connected) {
          settled = true;
          onFallbackFetch();
        } else {
          needsImmediateFetch = true;
        }
      }
      return false;
    },

    onConnected() {
      connected = true;
      if (settled) {
        return;
      }
      if (needsImmediateFetch) {
        needsImmediateFetch = false;
        settled = true;
        onFallbackFetch();
        return;
      }
      scheduleFallback(toolInputSeen ? toolInputFallbackDelayMs : fallbackDelayMs);
    },

    markFetched() {
      clearTimer();
      settled = true;
      needsImmediateFetch = false;
    },
  };
}
