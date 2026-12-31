# Changelog

## v0.7.0 - 2026-12-31

`agy-review-board` `v0.7.0` adds a full-lifecycle MCP server and `/review-board` skill for importing and resolving findings, a human triage and Outside-Diff context workflow, configurable round dispatch with model discovery, comment navigation, major backend and UI performance optimizations, and WCAG 2.1 AA contrast fixes.

### Highlights

- **MCP server & `/review-board` skill**: Ships a bundled stdio MCP server (`review`) with `import_findings`, `list_comments`, `reply_to_comment`, and `resolve_comment`, plus the `/review-board` skill for pushing findings and resolving approved comments.
- **Finding triage, Outside-Diff context & reply threading**: AI findings land as `proposed` with server-extracted anchors and dedup fingerprints, complete with triage controls (`Approve`, `Save & Approve`, `Dismiss`, `Approve All`, `Dismiss All`), an `Outside Diff (Context)` file viewer, linked agent/human replies, and a pending findings pill (`#proposed-badge`) in the `AUX_PANE` launcher.
- **Configurable round dispatch & preferences**: Adds `SettingsPopover` (`Dispatch & navigation settings`) and updated `SendReviewModal` controls for per-action (`Quick Fix`, `Plan Follow-up (/plan)`) default `model` (via `agy models` discovery, tier aliases, or custom ID) and chat `target` (`Current chat` / `New chat`), persisted in `<dataDir>/preferences.json`.
- **Comment navigation & sidebar `Comments` tab**: Adds `CommentStepper` (`Needs attention` / `All`, `n` / `N` shortcuts), a sidebar `Comments` tab sortable by `File` or `Severity`, virtualized jump-to-comment handling, and optional auto-advance on Approve/Dismiss.
- **Performance, live reload & WCAG 2.1 AA contrast**: Batches git, anchor, and snapshot diff I/O with LRU caching, viewport-gates context-file loading, keys `Since #N → now` refreshes on `diffEtag`, surfaces a live `/review` reload banner on `uiBuildId` changes, removes container opacity in favor of opaque semantic tokens, and raises `--ui-ring` opacity to `0.75`.

### Changes

- **MCP Server & `/review-board` Skill (`mcp_config.json`, `skills/review-board/SKILL.md`)**
  - Registers the `review` stdio MCP server (`node ${PLUGIN_ROOT}/mcp/server.mjs`, protocol `2024-11-05`) with optional `--data-dir` override and `AGY_REVIEW_BOARD_DATA_DIR` support.
  - Exposes `import_findings` (with server-side git/file quote extraction, 2-line anchors, dedup fingerprints, `replaceProposedForSource`, and `forceReopenDismissed`), `list_comments` (filterable by `triageStatus`, `resolved`, `source`, `roundId`, `filePath`, and `includeReplies`), `reply_to_comment` (appends linked `author: 'agent'` replies), and `resolve_comment` (marks top-level human/approved comments resolved with an optional `resolutionNote`).
  - Adds `/review-board` with two flows: batch-importing verified findings via `import_findings` and resolving approved/human `[id: ...]` items via `reply_to_comment` and `resolve_comment`.
  - Updates `agent.mjs` round dispatch prompts to instruct agents to reply to and resolve addressed `[id: ...]` comments via MCP.
- **Triage, Outside-Diff Viewer, Launcher & Live Reload**
  - Persists comments with `triageStatus` (`proposed`, `approved`, `dismissed`), `severity` (`critical`, `warning`, `suggestion`, `note`), and linked replies in `branch-state.json` under `.branch-state.lock`. Round-eligible comments exclude child replies, `proposed`, and `dismissed` items.
  - Adds `POST /api/review/comments/triage`, `POST /api/review/comments/triage-bulk`, and `POST /api/review/context-file` (workspace-contained, `1 MiB` max with `8 KiB` binary probing).
  - Adds a triage bar (severity/source/resolved filters, `Show dismissed (N)`, `Approve All`, `Dismiss All`), `Outside Diff (Context)` file cards (`ContextFileCard`), linked reply composers, and `proposedCommentCount` pills (`1 proposed finding` / `<N> proposed findings`) in the `AUX_PANE` launcher.
  - Detects rebuilt `/review` dist assets (`uiBuildId`) and renders a dismissible `Review Board was updated. Reload to get the latest UI.` banner with a `Reload` action.
- **Preferences, Model Discovery & Round Dispatch**
  - Adds `preferences.json` (`.preferences.lock`) with defaults `dispatch.plan` / `dispatch.quickFix` (`model: null`, `target: 'current'`) and `navigation.autoAdvanceTriage: true`, exposed via `POST /api/review/preferences` and `POST /api/review/preferences/update`.
  - Discovers available models via `agy models` (`POST /api/review/models`, 5 min cache, 5s timeout), falling back to tier aliases (`pro`, `flash`, `flash_lite`) and custom model IDs when unavailable.
  - Extends `POST /api/review/rounds/send` with `target` (`current` / `new`) and `model`: `current` with a model passes `--model=<id>` to `agentapi send-message`; `new` launches a conversation via `agentapi new-conversation` (capped 80-char title) and registers it as the open round.
  - Adds `SettingsPopover` (`Dispatch & navigation settings`) and per-modal `Model`, `Chat target`, and `Save as default` controls in `SendReviewModal`, plus a notice for excluded proposed findings.
- **Comment Navigation & Keyboard Shortcuts**
  - Adds `CommentStepper` (`Needs attention` / `All` scope with `aria-live="polite"` counter) and a sidebar `Comments` tab (sortable by `File` / `Severity`, active-branch only) with virtualized jump scrolling across general, orphan, file-level, inline diff, and outside-diff context comments.
  - Supports `n` / `N` (next/previous comment), `]` / `[` (next/previous file), `v` (toggle viewed), `p` (toggle plan drawer), and `Escape`, and auto-advances after Approve/Dismiss when `navigation.autoAdvanceTriage` is enabled.
- **Performance & `Since #N` Stability**
  - Batches diff patches and caps blob reads (`MAX_CONCURRENT_IO = 8`) with per-file caching in `anchor-extract.mjs`.
  - Adds `probeWorkingTreeFile` (`8 KiB` `O_RDONLY | O_NOFOLLOW` probe, concurrency `8`, coalesced identical probes) so context-file metadata checks avoid reading full files over `1 MiB`.
  - Batches committed `numstat`, patches, `ls-tree`, and `cat-file --batch` with async bounded I/O (`CAPTURE_IO_CONCURRENCY = 8`) and content-keyed `snapshotNumstatCache` / `snapshotPatchCache` (`MAX_PATCH_CACHE = 128`).
  - Viewport-gates `POST /api/review/context-file` requests (max `3` concurrent, `20`-entry LRU cache protecting the active file) via `useContextFileQueue`.
  - Bounds `turnsCache` with LRU (`MAX_TURNS_CACHE = 64`) and pre-projects turn summaries and `turnId` maps to avoid cloning overlay maps during warm snapshots and state-only SSE rebuilds.
  - Adds `diffEtag` to `finalizeReviewSnapshot` payloads so `Since #N → now` only refetches `/api/review/turn-files` when the repository diff actually changes.
- **WCAG 2.1 AA Contrast Fixes**
  - Replaces translucent soft badge and fill tokens in `ui/src/styles/tokens.css` with opaque `color-mix()` surface mixes and adds `1px` semantic borders for nested badges/pills.
  - Removes container-level `opacity` from `.commentResolved`, `.commentDismissed`, and `.fileRowViewed` in favor of semantic surface and text tokens so child labels and badges remain at full opacity.
  - Raises `--ui-ring` opacity to `0.75` in both light and dark themes so focus outlines meet WCAG 2.1 AA 1.4.11 (`>= 3.0:1`).

### Upgrade Notes

- Reload or restart Antigravity after upgrading so the new `review` stdio MCP server (`${PLUGIN_ROOT}/mcp/server.mjs`) registers and the `AUX_PANE` sidecar restarts with the new routes and live-reload asset manager.
- Live model discovery in `SettingsPopover` and `SendReviewModal` uses `agy models` on `PATH`; when unavailable, it falls back to tier aliases (`pro`, `flash`, `flash_lite`) and custom model IDs.
- Existing optional `AGY_REVIEW_BOARD_DATA_DIR` also overrides storage for `mcp/server.mjs` and `preferences.json`. No breaking changes apply to existing `branch-state.json` or `turns.json` files.

## v0.6.1 - 2026-12-30

`agy-review-board` `v0.6.1` fixes per-turn diff capture when turns pause for background tasks, subagents, or plan-execute handoffs, disables Git ANSI color output in diff runners, and makes turn prompt rendering null-safe.

### Highlights

- **Preserve turn baseline across mid-turn wakeups**: `PreInvocation` (`hooks/record-turn-start.mjs`) now keeps the original pending snapshot and `startedAt` timestamp across reactive wakeups (background commands, subagent replies, plan-execute handoffs, and `Stop` continuations) instead of overwriting `beforeState` and causing `0 files` diffs.
- **Git color suppression**: Disables `color.ui` and `color.diff` in both `turns.mjs` and `git.mjs` diff runners so user Git color settings (`color.ui=always` or `color.diff=always`) cannot break unified diff batching, `--no-index` header normalization, or snapshot diffs.
- **Null-safe turn prompts and clearer scope toggle**: Adds a shared `(Automated / subagent turn)` fallback for empty or missing prompts (while preserving leading indentation inside `<pre>` in `DiffWorkspace`) and updates the sidebar chat filter button to `Show this chat` / `Show all chats`.

### Fixes

- **Pending turn preservation and crash recovery**: `hooks/record-turn-start.mjs` stamps pending turns with `pendingId` and the latest explicit `USER_INPUT` step key from `transcriptPath`, skipping git calls on wakeups while still replacing stale pending files after a crash or repeated identical prompt.
- **Cleanup race and blob GC expiry**: `hooks/record-round.mjs` passes `pendingId` to `clearPendingTurn` so an overlapping `Stop` hook cannot delete a newer turn's pending file. `pruneUnreferencedBlobs` now expires abandoned `pending/*.json` files older than 24 hours even before `blobs/` exists and falls back to file `mtimeMs` on future-skewed timestamps.
- **False `awaiting_reply` guard**: When capture or `appendTurn` fails for an open-round repository during `Stop`, `hooks/record-round.mjs` bails out instead of writing a zero-edit `awaiting_reply` result.
- **Server-side prompt coercion**: `summarizeTurns` in `router.mjs` coerces non-string `prompt` values to `''` before sending snapshots to the review SPA.

## v0.6.0 - 2026-12-30

`agy-review-board` `v0.6.0` adds automatic per-turn diff history with smart thread-aware tabs, improves WCAG AA contrast across the review SPA and launcher, and supports standalone workspace query parameters.

### Highlights

- **Per-turn diff history (`Turns`)**: New `PreInvocation` hook (`hooks/record-turn-start.mjs`) and updated `Stop` hook (`hooks/record-round.mjs`) capture code and image changes per prompt turn, with a `This turn` vs `Since #N → now` compare toggle and full verbatim prompt display.
- **Smart thread-aware tabs**: Shows `[All | Turns]` in direct chat and adds `Wave` and `Worker` only when Swarm threads, worktrees, or provenance exist, automatically returning to `All` if Swarm context disappears.
- **Round completion on uncommitted fixes**: `Send Review` rounds now complete when uncommitted edits are recorded (including unborn and detached `HEAD` repositories) and link to turns via `Review #N` pills.
- **WCAG AA contrast updates**: Updates light and dark accent tokens, soft badge tints, dark `--ui-fg-muted`, and `.countBadge` background (`--ui-primary-badge-bg`) in the SPA, and replaces launcher `.btn-primary` hover brightening with a `color-mix` darkening background.

### Changes

- **Turn storage and live updates**: Stores delta-only snapshots under `<dataDir>/blobs/` (10 MiB per-file limit, keeping `.git/` read-only with `GIT_OPTIONAL_LOCKS=0`), retains up to 100 turns / 30 days per branch, and watches `turns.json` over the existing SSE stream. Supports overriding hook storage with `AGY_REVIEW_BOARD_DATA_DIR`.
- **Turns sidebar UX**: Lists turns newest first, scopes to the active chat by default (with an `All chats` / `This chat` toggle when multiple chats have turns), hides zero-edit turns behind a toggle, and shows cached `+/-` totals and `img` badges.
- **Snapshot API and expiration handling**: Adds `POST /api/review/turn-files` and extends `/api/review/file-diff`, `/api/review/file-diffs`, and `/api/review/file-blob` with `branch`, `turnId`, and `turnMode`. Returns HTTP `410` (`BLOB_EXPIRED`) for pruned image blobs and displays expiration or size-limit notices instead of mislabeling modified images as `Added` or `Deleted`.
- **Historical diff permissions**: Commenting stays enabled in `All` and `Since #N → now`; `This turn` is read-only. `Viewed` checkboxes and the `v` shortcut are disabled across `Turns` so turn-level hashes do not overwrite branch-level state.
- **Standalone launcher boot**: `boot()` now reads workspace URIs via `sidecarClient`, enabling `?workspace=` and `?workspaceUri=` query parameters when `window.sidecar` is absent.

### Upgrade Notes

- **Removed tabs and modal actions**: The `Provenance` tab, standalone `Round` tab (`pre`/`post` round comparison), and `Reclassify completed round` workflow have been removed. `ReclassifyRoundModal` now only closes an open round, and its TopBar button appears only when an open round exists.
- **Host hook requirement**: Automatic turn capture requires the Antigravity host to fire `PreInvocation` with `invocationNum`, `conversationId`, `workspacePaths`, `cwd`, `artifactDirectoryPath`, and `lastUserInput`. Legacy `state.json` round entries normalize `turnId: null` automatically.
- **API change**: Passing a non-empty `worktreePath` alongside `turnId` to `/api/review/file-diff`, `/api/review/file-diffs`, or `/api/review/file-blob` now returns HTTP `400`.
- **Snapshot expiration**: Unreferenced blobs are garbage-collected after 10 minutes, and `git gc` may prune base commits for older turns.

## v0.5.2 - 2026-12-29

`agy-review-board` `v0.5.2` fixes the `403 Forbidden` regression introduced in `v0.5.1` when running the sidecar inside Antigravity's `AUX_PANE` webview.

### Highlights

- **Fixes `403 Forbidden` in Antigravity `AUX_PANE`**: Scopes the strict loopback `Host`/`Origin`/`Sec-Fetch-Site` guard (`isAllowedLoopbackRequest`) to standalone mode so host-managed webview and proxy requests (including `POST /api/context`, SSE streams, and `/_sidecar/*` fallback routes) work again inside Antigravity.
- **Preserves standalone CSRF & host-mode auth protections**: Standalone servers continue enforcing strict loopback origin/host/fetch-site checks, while `SidecarApp` host mode keeps header-only `X-Sidecar-Token` authentication (`401`), `Content-Type: application/json` validation on non-empty `POST` bodies (`415`), and `405` on `GET` requests to `POST`/stream routes.

### Fixes

- **Sidecar host-mode compatibility (`sidecars/review/main.mjs`)**:
  - Added `enforceLoopbackGuard` option to `attachRouterHttpHandler()` (default `true` for standalone servers).
  - Passed `enforceLoopbackGuard: false` in `startMain()`'s `SidecarApp` (`hasSidecarEnv`) branch, aligning with `agy-todo` and `SidecarApp`'s host contract.
  - Preserved `isAllowedLoopbackRequest()` enforcement on `createStandaloneServer()` and standalone `/preload.js`.

### Upgrade Notes

- Reload or restart Antigravity after updating from `v0.5.1` so the sidecar restarts with the fixed bundle.

## v0.5.1 - 2026-12-29

`agy-review-board` `v0.5.1` hardens standalone `/preload.js` token isolation and API CSRF/token checks, fixes sticky file-header and `TopBar` layout behavior in the diff view, aligns UI round Markdown comment ordering with the sidecar, and refreshes the plugin icon and WCAG 2.1 AA contrast tokens.

### Highlights

- **Standalone token isolation & CSRF hardening**: Restricts `/preload.js` to same-origin requests (`Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, `Sec-Fetch-Site`/`Origin` checks), scopes `window.sidecar.fetch` token injection to same-origin URLs, enforces non-empty `uiToken` in `createStandaloneServer`, defaults non-GET API auth to `X-Sidecar-Token` headers only, rejects cross-site/cross-origin non-GET requests (`403`), and requires `Content-Type: application/json` for non-empty `POST` bodies (`415`).
- **Sticky file headers & `TopBar` overlap fix**: Pins each file card's header flush to the scrollport top (`overflow: clip` on `.fileCard` with single-row header truncation), lets the Scope commits panel scroll away cleanly, and adds `flex: 0 0 auto` to `.topBar` so wrapped header rows no longer overlap the sidebar.
- **Consistent round Markdown & WCAG AA contrast**: Extracts a shared `round-markdown.mjs` formatter so `SendReviewModal` previews match backend round Markdown comment sorting, consolidates launcher styles onto `@agy/sidecar-ui` `base.css`, remediates WCAG 2.1 AA contrast tokens, and replaces `assets/logo.svg` with a 256×256 transparent `assets/logo.png`.

### Fixes

- **Sidecar Server & Standalone Security (`sidecars/review/main.mjs`, `@agy/sidecar-server`)**
  - Fails closed (`401`) when `ANTIGRAVITY_SIDECAR_UI_TOKEN` is empty or missing in `isTokenValid`, while keeping `startMain()` non-crash-looping in host mode and requiring non-empty `uiToken` in `createStandaloneServer`.
  - Enforces same-origin `Sec-Fetch-Site` and `Origin` validation on `/preload.js` and non-GET API routes (`403`), header-only `X-Sidecar-Token` on non-GET routes (`?token=` retained only for `GET`), and `Content-Type: application/json` in `readJsonRequestBody` (`415`).
- **Diff Workspace & Launcher UI**
  - Moved scrollport padding to `.workspace` so `.fileHeader` sticks at `top: 0` without a gap, removed the obsolete `ResizeObserver` `--scope-banner-offset` tracking, and prevented `.topBar` flex shrinking at `1280×800` / `1280×600`.
  - Unified `SendReviewModal` preview formatting with `sidecars/review/lib/state.mjs` via `sidecars/review/shared/round-markdown.mjs`.
  - Consolidated `AUX_PANE` launcher base styles onto `@agy/sidecar-ui` `base.css` and remediated WCAG 2.1 AA contrast across sidecar and SPA tokens.
  - Updated `plugin.json` `logo` to `./assets/logo.png`.

### Upgrade Notes

- Standalone API callers sending non-GET requests (such as `POST /api/review/comments` or `POST /api/review/viewed`) must pass `X-Sidecar-Token` in the request header (query `?token=` is no longer accepted for non-GET routes), match the loopback origin, and set `Content-Type: application/json` when sending a request body.

## v0.5.0 - 2026-12-27

`agy-review-board` `v0.5.0` delivers full keyboard navigation and modal accessibility across the `/review` workspace, visual polish and scroll-clearance fixes, substantial sidecar and SPA performance improvements (cutting archive size from 873 KiB to 634 KiB), and launcher consolidation onto `@agy/sidecar-ui`.

### Highlights

- **Keyboard navigation & ARIA overhaul**: Adds dialog focus trapping, `Escape` dismissal with focus restoration, roving tablist navigation (`Arrow`/`Home`/`End`) in `TopBar`, `PlanDrawer`, and `ReclassifyRoundModal`, sibling checkbox + button rows in `ScopeSidebar`, global shortcut blocking while `PlanDrawer` is open, and live-region status updates.
- **Typography, scroll clearance & reduced motion**: Applies `tabular-nums` to counts and diff stats, dynamically tracks sticky `.scopeBanner` height via `ResizeObserver` (`--scope-banner-offset`) so file cards scroll cleanly beneath it, and respects `prefers-reduced-motion: reduce` for anchor scrolling.
- **Major runtime performance wins**: Offloads gzip compression asynchronously via `@agy/sidecar-server`, skips redundant git spawns on state-only SSE updates, isolates linked-worktree watcher invalidations, parallelizes `POST /api/review/file-diffs`, and restricts syntax highlighting to the ES worker.
- **Smaller bundle**: Splits vendor chunks and drops main-thread syntax highlighting, shrinking the release archive to `633.6 KiB` (down from `873 KiB`).

### Changes

- **Accessibility & UI Polish**
  - Added `useDialogFocusTrap` and `useRovingTablist` hooks across `ModalDialog` (`SendReviewModal`, `ReclassifyRoundModal`), `PlanDrawer`, and `TopBar`.
  - Blocked global diff shortcuts (`[`, `]`, `v`) while `PlanDrawer` is open, and added `Home`/`End`/`Tab` handling in `BaseRefCombobox`.
  - Refactored `ScopeSidebar` rows to sibling checkbox + button controls with `ArrowUp`/`ArrowDown`/`Home`/`End` navigation, removing nested interactive elements.
  - Added `tabular-nums` formatting across counts/badges/stats, dynamic `--scope-banner-offset` clearance, consistent status badge colors and disabled button states, and `prefers-reduced-motion` handling.
- **Performance & Bundle**
  - Inherited async `zlib.gzip` offloading in `sendGzippableResponse` from `@agy/sidecar-server`, reducing event-loop stalls on large `/api/review/file-diffs` responses.
  - Cached git/swarm state per SSE stream for state-only updates (`viewed`/comments) on both `/api/review/stream` and `/api/launcher/stream`.
  - Scoped linked-worktree watcher invalidations, cached per-worktree diffs, deduplicated rebase probes, guarded unchanged `ChangeHub` target rebuilds, and parallelized `POST /api/review/file-diffs`.
  - Disabled unused `deltaEntries` collection in review snapshots, restricted syntax highlighting to the ES worker, stabilized `<FileDiff>` callbacks with `snapshotRef`, and `WeakMap`-indexed snapshot patch keys.
- **Shared Package Consolidation & Behavior Notes**
  - Migrated the `AUX_PANE` launcher onto bundled `@agy/sidecar-ui` tokens and theme sync, and migrated sidecar server/file helpers onto `@agy/sidecar-server` and `@agy/plugin-utils` (`tryRealpath`/`isWithinRoot` hardening).
  - Removed deprecated `document.execCommand('copy')` fallback in `SendReviewModal` (uses `navigator.clipboard.writeText`; shows a failure toast and Markdown preview if unavailable).

## v0.4.0 - 2026-12-25 (v0.1.0)

Initial release of agy-review-board with the AUX_PANE launcher, local browser diff workspace, and Stop review-round hook.
