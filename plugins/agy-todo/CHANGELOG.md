# Changelog

## v1.2.2 - 2026-12-31

`agy-todo` `v1.2.2` improves hover text contrast for destructive and file-link controls to meet WCAG AA and routes sidecar workspace startup through `sidecarClient` to eliminate a premature empty-state flash.

### Highlights

- **WCAG AA hover contrast**: Blends `.file-name:hover`, `.link-remove-btn:hover`, `.todo-delete-btn:hover`, and `.file-delete-btn:hover` with `--ui-fg` so hover states maintain accessible contrast in both light and dark themes.
- **Unified workspace startup (`sidecarClient`)**: Routes workspace URI discovery, change events, and conversation metadata lookups through `@agy/sidecar-ui`'s `sidecarClient`, preventing an empty-state flash on startup and enabling `?workspace=` / `?workspaceUri=` query fallbacks in standalone mode.

### Fixes

- **Hover contrast (`sidecars/panel/public/styles.css`)**: Updated `.link-remove-btn:hover`, `.todo-delete-btn:hover`, and `.file-delete-btn:hover` to `color-mix(in srgb, var(--ui-error) 85%, var(--ui-fg))` and `.file-name:hover` to `color-mix(in srgb, var(--ui-primary) 80%, var(--ui-fg))`.
- **Workspace bridge sequencing (`sidecars/panel/public/app.js`)**: Replaced direct `window.sidecar` startup calls with `initWorkspaces()` backed by `sidecarClient.getWorkspaceUris()`, `sidecarClient.onWorkspaceChange()`, and `sidecarClient.getConversationMetadata()`, falling back cleanly when host workspace calls return empty or reject and deferring `enqueueWorkspaceUris([])` until both host and conversation lookups complete.

## v1.2.1 - 2026-12-30

`agy-todo` `v1.2.1` fixes keyboard navigation and focus restoration in the board drawer, composer, and file menu, and improves light-mode text contrast.

### Highlights

- Preserves focus and text selection in the lane-management drawer across re-renders, with fallbacks when controls or lanes disappear.
- Adds `Escape` to cancel the add-card composer (when not submitting) and closes `.open-with-menu` on `Tab` or focus loss.
- Raises light-mode contrast for `.live.stale`, `.link-anchor:hover`, and `.notes-editor .cm-md-link`.

### Fixes

- **Drawer focus preservation**: Uses delegated focus tracking and `data-drawer-role` markers (`rename`, `done`, `move-left`, `move-right`, `delete`, `add-input`, `add-submit`) in `board.js` so re-renders keep focus on the active control and restore `selectionStart`/`selectionEnd`/`selectionDirection` on text inputs. Background refreshes stay paused while focus is inside drawer controls.
- **Composer and menu keyboard handling**: Pressing `Escape` in `.kanban-add-form` cancels and returns focus to `+ Add card`; pressing `Tab` inside `.open-with-menu` closes the menu and restores focus to `.open-split-toggle` so native `Tab` / `Shift+Tab` moves onward. Clicking outside `.open-with-menu` closes it via `focusout`.
- **Light-mode contrast**: Blends `.live.stale` (`80% --ui-warning`), `.link-anchor:hover` (`80% --ui-primary`), and `.notes-editor .cm-md-link` (`85% --ui-primary`) with `--ui-fg` for WCAG AA text contrast.
- **Clipboard helper**: `copyTextToClipboard()` delegates directly to shared `sidecarUi.copyTextSafe()` and removes the duplicate inline clipboard fallback.

## v1.2.0 - 2026-12-29

`agy-todo` `v1.2.0` hardens the standalone sidecar server with token/CSRF protections, optimizes 500-card Kanban rendering and backend I/O, improves keyboard focus and WCAG 2.1 AA accessibility, and adds resilient error recovery and visibility-aware polling.

### Highlights

- **Standalone server security hardening**: Enforces a non-empty per-session `uiToken` (with fail-closed token validation), `Host` and same-origin `Origin` CSRF guards, `Cross-Origin-Resource-Policy: same-origin` on `/preload.js`, strict `Content-Type: application/json` enforcement on non-empty `POST` bodies, and rejects ad-hoc `customCommand` overrides on `POST /api/files/open`.
- **Resilient `AUX_PANE` lifecycle & fallbacks**: Adds `0x0` hidden-pane polling pause with rAF-coalesced resize wake (`createVisibilityPoller`), a dedicated retryable `#error-state` recovery view, narrow `360px` multi-workspace select truncation, and iframe-safe clipboard (`copyTextSafe`) and Markdown export download (`downloadBlobSafe`) fallbacks.
- **60fps Kanban & faster backend I/O**: Replaces full Kanban rebuilds with keyed DOM reconciliation, delegated board events, bounded Markdown preview memoization, and rAF-coalesced drag auto-scroll; adds an async pre-gzipped static asset cache, a 60s TTL-cached async editor resolver with `ENOENT` retry, and registration-only `index.json` writes.
- **Keyboard, ARIA, layout & WCAG AA fixes**: Restores focus on inline form dismissal, traps focus in Card Detail and Export modals, adds `role="tabpanel"` and synced `aria-labelledby` attributes, centers Kanban boards on wide viewports, fixes WCAG 2.1 AA contrast failures, and replaces `assets/logo.svg` with a 256×256 transparent `assets/logo.png`.

### Changes

- **Sidecar UI & Kanban Board**
  - Consolidated shared `AUX_PANE` base styles and helpers onto `@agy/sidecar-ui` (`base.css`, `createVisibilityPoller`, `copyTextSafe`, `downloadBlobSafe`), and unified `board-schema.mjs` between backend and frontend.
  - Added `#error-state` (`role="alert"`) with a **Retry** action when `/api/scratchpad` fails to load, and capped `.workspace-select` / `.select select` width at `140px` below `420px` viewports.
  - Centered `.todos-section.is-kanban` headers, `.kanban-lanes-drawer`, `.todos-board-track`, and `.kanban-jump-pills` on wide viewports using `safe center`.
  - Fixed capture-phase `Escape` handling, modal `Tab`/`Shift+Tab` focus trapping, inline form focus restoration, and WCAG 2.1 AA contrast on `.live-text`, `.kanban-lane-role`, and `.kanban-modal-delete-btn:not(:disabled):hover`.
- **Sidecar Server, Storage & Security**
  - Standalone `startServer()` now always ensures a non-empty `uiToken` (logging `/?token=...` on startup) and restricts `/preload.js` with `Cache-Control: no-store` and `Cross-Origin-Resource-Policy: same-origin`; `@agy/sidecar-server` fails closed when `expectedToken` is empty.
  - Enforces `Host` (`127.0.0.1:<port>` / `localhost:<port>`), same-origin `Origin`, and `Content-Type: application/json` (returning `403` / `415`) on standalone `/api/*` routes, and restricts `POST /api/files/open` to saved settings or preset editors (`400` on body `customCommand`).
  - Parallelized `/api/files` and `/api/scratchpad` fetches on workspace refresh, pre-gzipped static assets into memory at startup, and decoupled `<projectKey>.json.lock` from `index.json.lock`.
- **Packaging**
  - Replaced `./assets/logo.svg` with `./assets/logo.png` in `plugin.json` (verified against `@agy/plugin-build` logo integrity checks).

### Upgrade Notes

- Standalone callers invoking `sidecars/panel/main.mjs` directly now require a valid `X-Sidecar-Token` (or `?token=`) on all `/api/*` requests, matching `Host`/`Origin` headers, and `Content-Type: application/json` for non-empty `POST` bodies. Antigravity host (`SidecarApp`) mode and MCP server tools are unaffected.

## v1.1.0 - 2026-12-27

`agy-todo` `v1.1.0` introduces an opt-in per-project Kanban board with four new MCP tools, fixes a Windows command-injection issue in system file opening, improves editor and I/O performance, and consolidates the sidecar onto shared `@agy/sidecar-ui` and `@agy/sidecar-server` helpers.

### Highlights

- **Opt-in Kanban board**: Toggle any project between `List` and `Kanban` views using a roving tablist, complete with horizontal lanes, lane jump pills, drag-and-drop with edge auto-scrolling, a lanes drawer, progressive-disclosure `+ Details` drawer, and Kanban-grouped Markdown export.
- **4 new MCP tools (`update_todo`, `move_todo`, `delete_todo`, `configure_board`)**: Full card and board lifecycle management alongside extended `add_todo` support for optional `description` and `lane` fields (13 MCP tools total).
- **Windows opener security fix**: Replaced `cmd /c start '' <filePath>` with direct non-shell `explorer.exe <filePath>` when opening files with the system handler, and rejected Windows-unsafe characters and reserved device names in `sanitizeFileName`.
- **Faster editing & non-blocking storage**: Scoped CodeMirror 6 Live Preview decorations to `view.visibleRanges`, replaced quadratic indent-guide scanning with a linear sweep, and converted file/scratchpad stores to async `fs.promises` I/O with cached async git root resolution.

### Changes

- **Kanban & Scratchpad UI**
  - Added `List | Kanban` roving tablist, muted 1-line Markdown previews in List mode, single-instance CodeMirror 6 reuse across inline and Card Detail Modal editing, and Kanban-grouped Markdown export with clipboard fallback and download handoff.
  - Added connecting caption, live status indicator, and `0x0`-aware 3-tier dynamic polling (`1500ms` active / `3000ms` empty / `60000ms` hidden) with stale hysteresis.
  - Added `POST /api/todos/move` and `POST /api/board/configure` endpoints, and extended `POST /api/todos/add` and `POST /api/todos/update` with `description`, `laneId`, and `lane`.
  - Consolidated sidecar theme tokens, theme sync, HTTP routing, token validation, and async gzip compression onto `@agy/sidecar-ui` and `@agy/sidecar-server`.
- **MCP Server & `/todo` Skill**
  - Added `update_todo`, `move_todo`, `delete_todo`, and `configure_board` MCP tools; extended `add_todo` with optional `description` and `lane`.
  - Updated the `/todo` skill to document card/board management and gate `configure_board` behind explicit user requests.
  - Derived MCP `SERVER_INFO.version` directly from `plugin.json`.
- **Storage, Security & Performance**
  - Added additive `v1` schema fields (`board`, `description`, `laneId`, `order`, `previousLaneId`) with lazy `board` materialization so existing projects remain untouched until Kanban mode or lane mutations are used.
  - Eliminated shell invocation on Windows in `editor.mjs` and hardened `sanitizeFileName` against `&|^%!<>:"?*` and reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`) across save, import, and rename operations.
  - Enforced `X-Sidecar-Token` (or `?token=`) on non-GET standalone requests when `ANTIGRAVITY_SIDECAR_UI_TOKEN` or `options.uiToken` is set.
  - Inherited async `zlib.gzip` response offloading, async atomic file writes, and `isWithinRoot`/`tryRealpath` hardening from `@agy/sidecar-server` and `@agy/plugin-utils`.

### Upgrade Notes

- Existing `v1` scratchpad files remain compatible without migration; `board` metadata is materialized lazily only when switching to Kanban or targeting a lane.
- Standalone callers running `sidecars/panel/main.mjs` with `ANTIGRAVITY_SIDECAR_UI_TOKEN` set must send `X-Sidecar-Token` (or `?token=`) on non-GET requests.

## v1.0.0 - 2026-12-25 (v0.1.0)

Initial release of agy-todo with the per-project AUX_PANE scratchpad sidecar, stdio MCP server, and /todo skill.
