# DESIGN.md — Surface-Branched Design & Visual Preview Contract

`agy-plugins` ships **three distinct UI surface archetypes**. Each surface binds to a different host runtime and token contract — **never bleed tokens, theme-sync mechanisms, or layout assumptions across surfaces.**

---

## Surface 1 — `AUX_PANE` Sidecars

Applies to:
- `plugins/agy-todo/sidecars/panel/public/`
- `plugins/agy-review-board/sidecars/review/launcher/`

**Authoritative contract:** [`.agents/skills/agy-sidecar-ui/SKILL.md`](.agents/skills/agy-sidecar-ui/SKILL.md) and its 4 references:
- [`.agents/skills/agy-sidecar-ui/references/tokens-and-theming.md`](.agents/skills/agy-sidecar-ui/references/tokens-and-theming.md)
- [`.agents/skills/agy-sidecar-ui/references/components-and-layout.md`](.agents/skills/agy-sidecar-ui/references/components-and-layout.md)
- [`.agents/skills/agy-sidecar-ui/references/sidecar-bridge.md`](.agents/skills/agy-sidecar-ui/references/sidecar-bridge.md)
- [`.agents/skills/agy-sidecar-ui/references/rich-views.md`](.agents/skills/agy-sidecar-ui/references/rich-views.md)

**Canonical shared layer:**
- [`packages/sidecar-ui/src/tokens.css`](packages/sidecar-ui/src/tokens.css) (prepended at build time)
- [`packages/sidecar-ui/src/client.mjs`](packages/sidecar-ui/src/client.mjs)
- Consolidate existing duplicated `:root` token blocks and inlined `syncScheme` / `MutationObserver` helpers into `@agy/sidecar-ui` when editing those files rather than adding new duplicates.

**Required invariants:**
- Alias all **20 Antigravity host tokens** (`--error`, never `--destructive`) with light fallbacks.
- Drive `:root[data-theme="dark"|"light"]` from `--background` luminance via `MutationObserver` on `:root`'s `style` attribute.
- Override `/preload.js` inline `body.style.*` assignments with `!important` on `background`, `color`, and `font-family`.
- Scope sticky layout vars (`--header-h`) to the app container element rather than `:root` so resizes do not trigger the theme observer.
- Keep layouts overflow-safe from `360px` to `760px` (`scrollWidth <= clientWidth`).
- Detect collapsed `0×0` hidden panes in polling loops and throttle/pause work while preserving scroll position, focus, carets, and open panels.
- Provide complete view states: loading skeleton, empty/onboarding, active, error, and `prefers-reduced-motion`.

---

## Surface 2 — Full-Width Diff SPA

Applies to:
- `plugins/agy-review-board/ui/` (served at `/review`)

**Token contract:**
- Standalone light/dark token sheet at [`plugins/agy-review-board/ui/src/styles/tokens.css`](plugins/agy-review-board/ui/src/styles/tokens.css), toggled via `:root[data-theme="dark"]`.
- Never bind to Antigravity sidecar host variables (`--background`, `--card`, `--foreground`, etc.) or import `@agy/sidecar-ui`'s sidecar host token sheet.

**Required invariants:**
- Desktop `1280px+` diff-first workspace.
- `font-variant-numeric: tabular-nums` on line numbers and counts.
- Explicit CSS `transition` properties (never `transition: all`) and `@media (prefers-reduced-motion: reduce)` handling.
- WCAG AA contrast (`>= 4.5:1` for body text and controls; `>= 3:1` for accents and diff badges).
- Full keyboard and focus-visible navigation across file list, diff workspace, drawers, and modals.

---

## Surface 3 — Single-File MCP App

Applies to:
- `plugins/agy-project-manager/src/ui/`

**Host variable contract:**
- Use `@modelcontextprotocol/ext-apps` (`applyDocumentTheme`, `applyHostStyleVariables`, `applyHostFonts`) bound to Antigravity's **31 injected MCP App host variables**:
  - 9 background tokens: `--color-background-{primary,secondary,tertiary,inverse,disabled,info,danger,success,warning}`
  - 9 text tokens: `--color-text-{primary,secondary,tertiary,inverse,disabled,info,danger,success,warning}`
  - 7 border tokens: `--color-border-{primary,secondary,inverse,info,danger,success,warning}`
  - 5 ring tokens: `--color-ring-{primary,info,danger,success,warning}`
  - 1 font token: `--font-sans`
- Provide `--pm-*` fallbacks in [`plugins/agy-project-manager/src/ui/styles.css`](plugins/agy-project-manager/src/ui/styles.css) (including `--pm-font-mono`, because Antigravity does not inject `--font-mono`).
- Never bind to Antigravity sidecar host variables (`--background`) or sidecar `--ui-*` tokens.

**Lifecycle & CSP invariants:**
- Register all `app.on*` handlers **before** calling `app.connect()`.
- Apply host theme and style variables both immediately after `app.connect()` (via `app.getHostContext()`) and inside `app.onhostcontextchanged`.
- Gate optional capabilities (e.g., `openLinks`, `message`, `updateModelContext`) via `app.getHostCapabilities()`.
- Build into a single self-contained inline HTML document (`<= 10 MiB`, `default-src 'none'`, zero external links/CDNs, zero `localStorage` persistence — persist mutations through app-only MCP tools).

---

## Preview & Visual Verification Matrix

Always open the **exact seeded URLs printed to stdout** by `preview.mjs` (`agy-todo` and `agy-review-board` emit temporary `workspace=`, `repo=`, and `token=` query parameters). Save any captured screenshots to `/tmp`, never inside the repository.

| Plugin & Surface | Command | Port | URL / Theme-Switching Mechanism | Required Viewports |
| :--- | :--- | :--- | :--- | :--- |
| `agy-todo` (`AUX_PANE`) | `pnpm --filter agy-todo preview` | `4810` | Printed `Light:` (`/?theme=light&workspace=...&token=...`) and `Dark:` (`/?theme=dark&workspace=...&token=...`) URLs | `360×800`, `900×800` |
| `agy-review-board` launcher (`AUX_PANE`) | `pnpm --filter agy-review-board preview` | `4173` | Printed `Launcher (Light):` (`/?theme=light&workspace=...&token=...`) and `Launcher (Dark):` (`/?theme=dark&workspace=...&token=...`) URLs | `360×800`, `900×800` |
| `agy-review-board` SPA (`/review`) | `pnpm --filter agy-review-board preview` | `4173` | Printed `Review SPA:` (`/review?repo=...&token=...`); switch theme via browser `prefers-color-scheme` emulation or TopBar theme toggle button (`/review` does not read `?theme=`) | `1280×800` |
| `agy-project-manager` MCP App | `pnpm --filter agy-project-manager preview` | `4820` | Printed `Light:` (`/?theme=light`) and `Dark:` (`/?theme=dark`) mock-host URLs | `1280×800` |
