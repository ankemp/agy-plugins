# AGENTS.md — `agy-plugins` Rules & Invariants

Governing invariants, boundaries, and verification protocols for local Antigravity agents and Stitch Loop cloud agents working in `agy-plugins`. For scripts, versions, and setup details, read [`package.json`](package.json) and [`README.md`](README.md).

---

## 1. Monorepo Architecture & Surface Boundaries

All code is Node ESM (`"type": "module"`, Node `>=22.20.0`). `pnpm` workspaces orchestrate scripts across three workspace roots:

- **`apps/*` (public web surfaces):**
  - `@agy/site` — public GitHub Pages landing page, built into `dist/site/`.
- **`packages/*` (shared libraries):**
  - `@agy/plugin-build` — esbuild Node/browser/inline-HTML bundlers, filtered copy helpers, strict bundle validator, and `agy plugin validate` runner.
  - `@agy/plugin-utils` — atomic file/JSON writes, advisory locks, `file://` URI decoding, git repo root canonicalization, SHA-256 keys, and path containment checks.
  - `@agy/sidecar-server` — `sidecar_sdk` env detection, direct-execution guard, bounded body reader, MIME lookup, constant-time token check, mock `/preload.js`, gzip responses, HTTP router attachment, and SSE helpers.
  - `@agy/sidecar-ui` — canonical 20-token `--ui-*` Hub CSS ([`packages/sidecar-ui/src/tokens.css`](packages/sidecar-ui/src/tokens.css)), luminance-based `syncScheme()` / `observeHostTheme()`, and `createSidecarClient()` ([`packages/sidecar-ui/src/client.mjs`](packages/sidecar-ui/src/client.mjs)).
  - `@agy/mcp-app` — `APP_MIME_TYPE`, `APP_ONLY_META`, `createEntrypointMeta()`, and `registerSingleFileUiResource()`.
- **`plugins/*` (shippable plugins & UI surfaces):**
  - `agy-todo` — `AUX_PANE` sidecar + stdio MCP server + `/todo` skill.
  - `agy-review-board` — `AUX_PANE` launcher + standalone full-width React/Vite diff SPA (`/review`) + `Stop` hook.
  - `agy-project-manager` — MCP server + single-file MCP App UI.

**UI routing:** Before editing any UI surface, CSS token sheet, or theme sync code, read [`DESIGN.md`](DESIGN.md) to stay within that surface's contract. For `AUX_PANE` sidecar webviews (`agy-todo`, `agy-review-board` launcher), also read [`.agents/skills/agy-sidecar-ui/SKILL.md`](.agents/skills/agy-sidecar-ui/SKILL.md). For `@agy/site` (`apps/site/`) layout, markup, CSS, or copy changes, load and follow the `gemini-frontend-design` skill and verify the rendered page visually across desktop and mobile (`390×844`) viewports via `pnpm --filter @agy/site preview` (port `4322`).

---

## 2. Packaging & Manifest Invariants

Every shipped bundle under `dist/plugins/<name>/` must remain self-contained and loadable directly by Antigravity:

1. **Zero `node_modules/` in `dist/plugins/<name>/`:** Bundle Node/browser dependencies with `@agy/plugin-build` (esbuild/Vite) instead of shipping runtime dependency trees.
2. **Keep `sidecar_sdk` external:** Sidecar entry bundles pass `external: ['sidecar_sdk']` because Antigravity injects `sidecar_sdk` at runtime via `--import <sidecar_sdk>/register_loader.js`.
3. **Manifest path & secret placeholders:** In `mcp_config.json`, use `${PLUGIN_ROOT}` for plugin-relative paths, `${PLUGIN_DATA}` for persistent plugin data directories, and `${VAR}` placeholders for secrets.
4. **No dev/test artifacts in `dist/`:** Never ship `scripts/preview.mjs`, fixtures, or test files inside `dist/plugins/*`.
5. **Strict `plugin.json` schema:** Keep top-level keys strictly within Antigravity's 10 allowed fields: `name`, `description`, `logo`, `suggestedPrompts`, `displayName`, `version`, `author`, `homepage`, `repository`, `disabled`. Unknown top-level keys are silently discarded by the loader.

---

## 3. Shared-Package Single Source of Truth (`@agy/*`)

Reuse `@agy/sidecar-ui`, `@agy/sidecar-server`, `@agy/mcp-app`, `@agy/plugin-utils`, and `@agy/plugin-build` rather than copying helpers or token blocks into plugins.

> **Legacy drift note:** `agy-todo` (`plugins/agy-todo/sidecars/panel/public/styles.css`, `app.js`) and the `agy-review-board` launcher (`plugins/agy-review-board/sidecars/review/launcher/launcher.css`, `launcher.js`) still contain duplicated `:root` token blocks and inlined theme-sync helpers (`syncScheme`, `MutationObserver`, `computeThemeFromColor`) even though build scripts already prepend `packages/sidecar-ui/src/tokens.css`. Consolidate those duplicates into `@agy/sidecar-ui` when touching those files rather than extending the copies.

---

## 4. Verification Commands (Local vs. Cloud Sandbox / CI)

Run checks through root `pnpm` scripts so builds, tests, and validators run in a consistent order:

- **Local (with `agy` CLI installed):**
  ```bash
  pnpm lint && pnpm format:check
  pnpm check
  # or validation only:
  pnpm validate
  ```
  Run `pnpm format` to auto-format files with Biome. Git pre-commit hooks in `.githooks/pre-commit` (installed automatically via `pnpm install` / `pnpm run prepare`) run `biome check --staged` on every local commit.
  `pnpm check` and `pnpm validate` both run `agy plugin validate ./marketplace.json` without `--strict`. Use `pnpm validate:strict` when you want strict warning enforcement on `./marketplace.json` (which currently fails on `agy-project-manager`'s pre-existing 33-character MCP tool prefix warning).
- **Cloud sandbox / CI (no `agy` CLI):**
  ```bash
  pnpm lint && pnpm format:check
  AGY_SKIP_CLI_VALIDATE=1 pnpm run check:ci
  ```
  CI runs `pnpm lint`, `pnpm format:check`, and `AGY_SKIP_CLI_VALIDATE=1 pnpm run check:ci` on both `main` pushes and pull requests (`verify` runs on `ubuntu-latest` and `macos-latest`, with lint and format checks scoped to Linux).
- **Single-plugin verification (including transitive `@agy/*` dependencies):**
  ```bash
  pnpm --filter "<plugin>..." --if-present run <script>
  ```
  Use the trailing `...` dependency selector when running `typecheck`, `build`, `test`, or `validate` for a single plugin (matching `.github/workflows/release.yml` and `scripts/release-plugin.mjs`; prefix with `AGY_SKIP_CLI_VALIDATE=1` when `agy` CLI is unavailable).

---

## 5. Local Seeded Browser Previews

Each plugin exposes an isolated preview server (`scripts/preview.mjs`) bound strictly to `127.0.0.1` using temporary data directories (never touching user workspaces or `~/.gemini/`). Use these for live visual QA and Stitch `run-web-app` captures:

- `pnpm --filter agy-todo preview` — port `4810` (`plugins/agy-todo/scripts/preview.mjs`)
- `pnpm --filter agy-review-board preview` — port `4173` (`plugins/agy-review-board/scripts/preview.mjs`, serves launcher `/` and SPA `/review`)
- `pnpm --filter agy-project-manager preview` — port `4820` (`plugins/agy-project-manager/scripts/preview.mjs`, serves mock MCP Apps host iframe)
- `pnpm --filter @agy/site preview` — port `4322` (`http://127.0.0.1:4322/agy-plugins/`, built static preview of `dist/site/`)

Open the exact URLs printed to stdout (including generated `workspace=`, `repo=`, and `token=` query params). See [`DESIGN.md`](DESIGN.md) for the viewport and theme-switching matrix.

---

## 6. PR & Automation Guardrails

- **Zero unapproved runtime dependencies:** Prefer Node built-ins and existing workspace packages; get explicit approval before adding external npm dependencies.
- **Release ownership:** Never hand-edit `marketplace.json`, bump plugin `version` fields, or cut git tags manually. All releases go through [`.agents/skills/release/SKILL.md`](.agents/skills/release/SKILL.md) (`pnpm --filter <plugin> release`).
- **Clean git tree for captures:** Save screenshots, DOM dumps, and temporary verification files under `/tmp` — never inside the git tree.

---

## 7. Repo Skills & Stitch Pointer

- **Sidecar UI contract (`AUX_PANE` webviews):** [`.agents/skills/agy-sidecar-ui/SKILL.md`](.agents/skills/agy-sidecar-ui/SKILL.md)
- **Stitch Canvas & Loop workflows:** [`.agents/skills/stitch/SKILL.md`](.agents/skills/stitch/SKILL.md)
- **Plugin release & marketplace sync:** [`.agents/skills/release/SKILL.md`](.agents/skills/release/SKILL.md)
- **Pinned Stitch Loop workspace:** [`.stitch.json`](.stitch.json) (`ed6e3496-5f1d-47c0-99f4-990d410268a4`)
