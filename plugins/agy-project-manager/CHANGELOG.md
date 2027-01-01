# Changelog

## v0.4.0 - 2026-12-29

`agy-project-manager` `v0.4.0` adds MCP App tool-cancellation handling with a dismissible retry banner, completes full 31-token host theme alignment and semantic controls, refreshes the plugin icon, and migrates core path containment checks to non-blocking async I/O.

### Highlights

- **Tool cancellation lifecycle & banner**: Registers `app.ontoolcancelled` before `app.connect()`, clears stale loading/busy state, guards `fetchState()` against out-of-order responses, and renders a dismissible `.banner.banner-info` notice with **Retry Refresh** and **Dismiss** controls.
- **Full 31-token host theme & semantic controls**: Binds all 31 MCP App `HOST_THEME_VARS` tokens in light and dark mode, adds `.btn-warning`, `.banner-info`, and `.surface-inverse`, and styles disabled buttons/checkboxes and danger/warning/success borders and focus rings with host semantic tokens.
- **WCAG 2.1 AA contrast & Astro-Plug icon**: Recalibrates muted text and status token contrast across light and dark themes (`326/326` automated contrast checks passing) and replaces `assets/logo.svg` with a 256×256 transparent `assets/logo.png` verified at package build time.
- **Non-blocking async path containment**: Introduces `isPathContainedAsync` / `assertSafeContainedPathAsync` with batch-scoped pre-resolved root realpaths across worktree inspection, cruft scanning, conversation disk sizing/purging, and environment cleanup.

### Changes

- **MCP App UI (`src/ui/app.js`, `src/ui/styles.css`)**
  - Handles `ui/notifications/tool-cancelled` cleanly by resetting transient `loading`, `refreshing`, and `busyKey` flags, cancelling pending hydration/cruft loaders, and displaying a status banner to retry or dismiss.
  - Adds fallback CSS custom properties for `--pm-bg-{inverse,disabled,info}`, `--pm-text-{inverse,disabled,info}`, `--pm-border-{inverse,info,danger,success,warning}`, and `--pm-ring-{info,danger,success,warning}`.
  - Remediates WCAG 2.1 AA contrast for `--pm-text-tertiary` (`#5c6a78` light / `#8b95a3` dark) and removes unused CSS selectors.
- **Core & Packaging (`src/core/`, `plugin.json`)**
  - Eliminates synchronous `fs.realpathSync` and `fs.lstatSync` calls from async MCP handlers (`git-worktree.mjs`, `cruft-scanner.mjs`, `conversations-store.mjs`, `conversations-purge.mjs`, `operations.mjs`) while preserving fail-closed containment semantics.
  - Updates `plugin.json` `logo` to `./assets/logo.png` (validated for square `>= 128x128` PNG integrity via `@agy/plugin-build`).

## v0.3.0 - 2026-12-27

`agy-project-manager` `v0.3.0` adds lazy-loaded cruft inspection, faster launch-time hydration, keyboard accessibility and narrow-pane layout improvements, a repository containment security fix, and broad backend and UI performance optimizations.

### Highlights

- **Lazy cruft inspection (`app_get_cruft_details`)**: Unreferenced worktrees, backup files, and empty directories now load on demand instead of slowing down initial project scans.
- **Instant launch hydration**: `open_project_manager` embeds `initialState` directly in `structuredContent` when within the 512 KiB payload cap (`OPEN_MANAGER_MAX_PAYLOAD_BYTES`), falling back to `app_get_state` for larger states.
- **Keyboard accessibility & narrow-pane support**: Adds modal focus trapping, `Escape` dismissal with focus restoration, `Arrow`/`Home`/`End` navigation across filter chips, purge presets, and accordions, inset `:focus-visible` outlines, ARIA live/state attributes, and `360px`-safe wrapping.
- **Hardened branch deletion**: `forceBranchOnly` `git branch -D` now resolves canonical registered repository paths and fails closed with `UNREGISTERED_REPO` when a path is outside registered projects.

### Changes

- **MCP & State Loading**
  - Added app-only tool `app_get_cruft_details` to retrieve detailed unreferenced worktree, backup, and empty-directory lists on demand.
  - Updated `list_projects` and `app_get_state` to use single-pass project loading and count-only cruft scans (`cruft.counts`, `cruft.detailsLoaded: false`) for faster responses.
  - Embedded `initialState` in `open_project_manager` responses up to 512 KiB so the UI renders immediately on launch.
- **UI & Accessibility**
  - Added in-place DOM patching for project collapse, inline delete confirmation, and cruft expand/selection, plus `requestAnimationFrame`-coalesced filtering and cached summary pill updates.
  - Reconciles UI state directly from cleanup mutation responses without triggering full post-mutation rescans.
  - Restores focus deterministically via `data-focus-key` across renders, traps `Tab`/`Shift+Tab` inside `#confirm-modal`, and prevents horizontal overflow in narrow side panes.
- **Performance & Reliability**
  - Added bounded parallel execution for git inspection (`DEFAULT_GIT_CONCURRENCY = 8`), cruft scanning (`DEFAULT_SCAN_CONCURRENCY = 8`), and archived conversation purging.
  - Scoped conversation SQLite queries by project, deferred brain directory sizing, reused `conv.diskBytes`, and added a per-purge Language Server transport circuit breaker.
  - Pre-indexed repository paths per state load and cruft scan to avoid redundant lookups.
- **Security**
  - Replaced `findDefaultBranchForRepoPath` with `resolveRegisteredRepoForPath` so forced branch deletions are strictly contained to registered, `realpath`-canonicalized project repositories (returning `UNREGISTERED_REPO` otherwise).

### Upgrade Notes

- Internal app-only contract change: `app_get_state` (`visibility: ["app"]`) now returns empty cruft detail arrays with `cruft.counts` and `cruft.detailsLoaded: false`; the bundled UI automatically loads details via `app_get_cruft_details`. Model-facing tool contracts (`open_project_manager`, `list_projects`) remain backward-compatible.

## v0.2.1 - 2026-12-25 (v0.1.0)

Initial release of agy-project-manager with the project inspector MCP server and single-file MCP App UI.
