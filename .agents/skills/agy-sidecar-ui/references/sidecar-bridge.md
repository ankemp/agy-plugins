# AGY Sidecar SDK, Bridge & Poll-Safe Runtime

Runtime contract for `sidecar_sdk`, `/preload.js`, `window.sidecar.*`, live polling, downloads, and `srcdoc` iframes.

## 1. Sidecar Manifest (`sidecar.json`)

Register an `AUX_PANE` webview with snake_case keys. Feature flags interpolate via `"${flag:<flag-name>}"` into `"true"` / `"false"` strings in `process.env`:

```json
{
  "command": "node",
  "args": ["main.mjs"],
  "restart_policy": "always",
  "env": {
    "MY_FEATURE": "${flag:enable-my-feature}"
  },
  "agent_permissions": {
    "allows_user_interactions": false
  },
  "display_name": "My Sidecar",
  "description": "One-sentence description of what this sidecar panel displays.",
  "has_web_ui": true,
  "ui_config": {
    "display_name": "My Sidecar",
    "views": [
      {
        "path": "/",
        "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        "title": "My Sidecar"
      }
    ]
  }
}
```

## 2. Backend Entrypoint (`main.mjs` & `SidecarApp`)

Antigravity launches Node with `--import <sidecar_sdk>/register_loader.js` so bare `import { SidecarApp, Response } from 'sidecar_sdk'` resolves without local `node_modules`. Required env vars: `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_SIDECAR_WEB_PORT`. Optional: `ANTIGRAVITY_SIDECAR_UI_TOKEN`, `ANTIGRAVITY_EXECUTABLE_DATA_DIR` (`<appData>/sidecar_data/<plugin>/<sidecar>/data`), `ANTIGRAVITY_AGENTAPI_EXE`.

- `new SidecarApp()` binds `127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT}` on `app.run()`, serving `/preload.js` and `/_sidecar/*` automatically. Exposes `app.config` (`{ projectId, conversationId }`), `app.close()`, and `sendMessage` / `startConversation` / `getConversationMetadata`.
- `app.page(path, () => htmlOrResponse)` handles `GET` only with no request args and no `try/catch`; non-`Response` returns get `application/javascript` for `.js` else `text/html`.
- `app.api(path, async (data) => result, method = 'POST')` merges query params (stripping `token`) with parsed JSON body (body wins). Returns `405` on method mismatch, `500` on throw/bad JSON, `404` on unknown path. Accepts JSON values, `new Response(body, { contentType, status, headers })`, or duck-typed `{ contentType, body, status, headers }`.
- **Auth enforcement:** `GET` routes and `/preload.js` bypass token checks; non-`GET` routes require `X-Sidecar-Token` header or `?token=` matching `ANTIGRAVITY_SIDECAR_UI_TOKEN` (`401` on mismatch).
- **Production server patterns from `swarm_board/main.mjs`:**
  - Serve `/` via `app.page()` and static CSS/JS/binary assets via `app.api(route, () => new Response(buf, { contentType, headers }), 'GET')`. Validate file paths with `realpathSync` containment, extension allowlists, and byte caps.
  - Call `execFile(process.env.ANTIGRAVITY_AGENTAPI_EXE || 'agentapi', ...)` asynchronously with a timeout and cache rather than `SidecarApp`'s synchronous `execFileSync` helpers.
  - Reduce poll work with stat-keyed LRU caches (`${mtime}:${size}:${ino}`), last-good-parse caches for agent-written JSON, composite JSON ETags returning HTTP 200 `{ unchanged: true, etag }`, and append-only deltas (`?since=`).
- **Standalone local dev:** Either run `node --import <sidecar_sdk>/register_loader.js main.mjs` with dummy `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and `ANTIGRAVITY_SIDECAR_WEB_PORT` env vars, or fall back to `node:http` serving a mock `/preload.js` when those env vars are absent.

## 3. Frontend Bridge (`/preload.js` & `window.sidecar`)

Load `/preload.js` as a classic `<script src="/preload.js">` (never `type="module"`) first in `<head>` so `window.sidecar`, `theme-change`, and shortcut forwarding attach immediately.

| Member | Purpose & Gotchas |
|---|---|
| `window.sidecar.conversationId` | Current conversation UUID from `?conversationId=` |
| `window.sidecar.fetch(url, options)` | Injects `X-Sidecar-Token` and **unconditionally forces `Content-Type: application/json`** (use raw `fetch` + explicit token for non-JSON uploads) |
| `window.sidecar.getWorkspaceUris()` | Resolves `string[]` of active workspace URIs (`[]` standalone) |
| `window.sidecar.onWorkspaceChange(cb)` | Deduplicated workspace listener (async via microtask if already known); returns unsubscribe |
| `window.sidecar.agent.sendMessage(msg, convId?)` | Sends a message (awaits cached `projectId`); throws on `!res.ok` |
| `window.sidecar.agent.startConversation(msg, title)` | Starts a conversation (note SDK quirk: `preload.js` sends `title` while `index.mjs` reads `model`) |
| `window.sidecar.agent.getConversationMetadata(convId)` | Fetches conversation metadata; requires explicit `convId` (no default fallback) |
| `window.sidecar.ui.toggleConversation(convId, opts?)` | Opens/focuses a conversation in the Hub |
| `window.sidecar.ui.toggleAuxPane(request)` | Opens an aux pane (e.g. `{ tabType: 'fileView', uri }`) |
| `window.sidecar.ui.addArtifactComment({ uri, comment, selection, pageTitle })` | Queues an artifact comment for the user's next message |
| `window.sidecar.auth.requestCredentialRefresh()` | Fire-and-forget request asking the Hub to show its credential refresh flow |

**Global modifier shortcut forwarding (`sidecar-key-event`):** When embedded, `preload.js` forwards `Ctrl`/`Cmd`/`Alt` chords on `window` `keydown`/`keyup` to the Hub (excluding native clipboard/text-editing chords). Any sidecar claiming a modifier shortcut locally (e.g. `Cmd/Ctrl+K`) must call `e.preventDefault()` before `window` bubble phase so the Hub ignores the chord.

### Defensive Access & Storage Wrappers

```js
const params = new URLSearchParams(location.search);
const currentConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';

async function apiFetch(path, options = {}) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await f(path, options);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
```

## 4. Poll-Safe Live State & Sandboxed Downloads

- **Zero-dimension hidden-pane detection:** Collapsed or pre-warmed `AUX_PANE` iframes shrink to `0×0` while `document.hidden` stays `false`. Detect visibility with:
  ```js
  const isHidden = () => document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
  ```
  Use 3 polling cadences (`1500ms` active, `3000ms` empty, `60000ms` hidden keepalive or pause when hidden & idle). Wake immediately on `visibilitychange` and rAF-coalesced `resize`, deferring layout measurements (`clampsDirty = true`) until visible.
- **Reset on context switch:** Re-read `currentConv()` each tick and subscribe to `onWorkspaceChange()`; reset `etag`, scroll pin, and selections when the active conversation or workspace changes.
- **O(1) signature guards & lazy tabs:** Compute compact state digests (`etag\0offset\0len`, filter/chip signatures) and skip DOM work when unchanged; skip rendering inactive tabs and render lazily on `selectTab()`.
- **Scroll-anchored DOM updates:** On prepend, save `prevBottom = docEl.scrollHeight - window.scrollY` and restore `docEl.scrollHeight - prevBottom`. On top-trim while scrolled up, anchor the first surviving row's `getBoundingClientRect().top` and call `window.scrollBy(0, afterTop - beforeTop)`.
- **Preserve inputs, selects & clocks:** Capture `{ selectionStart, selectionEnd }` before re-rendering a focused input and re-focus with `{ preventScroll: true }`; coalesce single-flight pagination/lazy fetches with an identity token (`const flight = {}`); hoist `Intl.DateTimeFormat` to module scope with a hidden-gated `5000ms` ticker for relative times.
- **Sandboxed-iframe download workaround:** Host `AUX_PANE` iframes omit `allow-downloads` (blocking `<a download>`) while allowing `allow-popups` + `allow-popups-to-escape-sandbox`. Open `const popup = window.open('', '_blank')` **synchronously inside the click handler** before async generation loses user activation, hand off the Blob URL to trigger download inside the unsandboxed popup (revoking on `pagehide`), or fall back to a modal dialog if popups fail.

## 5. Hardened `srcdoc` Iframe Embedding (Optional)

When rendering agent-generated or untrusted HTML (like `/swarm`'s Narrator page):

1. **Seamless frame chrome:** Pair a `28px` `.ov-label` top bar (`border: 1px solid var(--ui-card-border); border-bottom: 0; border-radius: var(--r-lg) var(--r-lg) 0 0`) directly above `.ov-frame` (`border-radius: 0 0 var(--r-lg) var(--r-lg)`), restoring full radius via `.ov-label.hidden + .ov-frame`.
2. **CSP & safe inlining:** Set `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'">` on the outer page, mount `<iframe sandbox="allow-scripts" srcdoc="...">`, and prepend a strict `srcdoc` CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'`). Escape `<` → `\u003c`, `\u2028`, `\u2029` in inlined JSON and `</script` → `<\/script` in inlined JS.
3. **Non-reloading handshake:** On `DOMContentLoaded`, child posts `READY`; parent replies with validated `THEME` tokens (`v.length <= 200`, rejecting `/[;{}<>\\]|url\(|expression/i`; child validates keys with `/^--[a-z0-9-]{1,40}$/`) and `DATA_UPDATE`; child notifies subscribers and replies `RENDERED { height }` (parent clamps `120–20000px`). Debounce child `ResizeObserver` via rAF with a `2px` deadband.
4. **Watchdog & self-healing overlay:** Arm a `3s` `READY`/`RENDERED` fallback timer only when visible; treat `frame.loads > 1` as a self-navigation failure and fall back to a trusted renderer until content changes. Re-append injected overlay controls if `!btn.isConnected`.
5. **Anti-spoofing activation gate:** Because `navigator.userActivation.isActive` is page-wide, clicking parent chrome would let an untrusted iframe spoof navigation. Track `parentInputAt` on parent `pointerdown`/`mousedown`/`touchstart`/`keydown` (`{ capture: true, passive: true }`), and require: `e.source === frame.contentWindow`, size cap, closed action allowlist, `>= 250ms` spacing, `navigator.userActivation?.isActive`, single-use `!frame.spent`, `document.activeElement === frame.el`, `receivedAt - parentInputAt > 5500`, and a `100ms` settle timer that re-checks `parentInputAt < receivedAt` before executing.
