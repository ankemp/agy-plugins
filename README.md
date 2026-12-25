# agy-plugins

Monorepo for personal Antigravity plugins built with `pnpm` workspaces and lightweight `Nx` orchestration.

## Included Plugins

| Plugin | Version | Primitives |
| :--- | :--- | :--- |
| `agy-project-manager` | `0.2.1` | MCP server + single-file MCP App UI |
| `agy-todo` | `1.0.0` | AUX_PANE sidecar + stdio MCP server + `/todo` skill |
| `agy-review-board` | `0.4.0` | AUX_PANE launcher + React/Vite diff SPA + `Stop` hook |

Excluded by design: `agy-atlassian` (internal/proprietary), `agy-plan-exec` (pure Markdown, zero-build), `agy-context-monitor` (Python/`uv`-heavy), and `agy-kanban` (inactive).

## Shared Packages (`packages/*`)

- `@agy/plugin-build` — esbuild Node/browser/inline-HTML bundlers, filtered copying, strict bundle validator, and `agy plugin validate` runner.
- `@agy/plugin-utils` — atomic file/JSON writes, advisory file locks, `file://` URI decoding, git repo root canonicalization, SHA-256 keys, and path containment checks.
- `@agy/sidecar-server` — `sidecar_sdk` env detection, ESM direct-execution guard, bounded body reader, MIME lookup, constant-time token check, mock `/preload.js`, gzip responses, HTTP router attachment, and SSE stream helpers.
- `@agy/sidecar-ui` — canonical 20-token `--ui-*` Hub CSS (`tokens.css`), luminance-based `syncScheme()` / `observeHostTheme()`, and `createSidecarClient()`.
- `@agy/mcp-app` — `APP_MIME_TYPE`, `APP_ONLY_META`, `createEntrypointMeta()`, `registerSingleFileUiResource()`, and `connectInMemoryMcpPair()`.

## Build Outputs

Every plugin compiles into a self-contained, zero-`node_modules/` directory under `dist/plugins/<name>/` (gitignored). Sidecar bundles keep `sidecar_sdk` external because Antigravity injects it at runtime.

## Common Commands

```bash
pnpm install
pnpm build          # Build all plugins into dist/plugins/<name>/
pnpm test           # Run all plugin test suites
pnpm typecheck      # Run TypeScript checks
pnpm validate       # Run bundle validators + agy plugin validate
pnpm plugins:link   # Symlink dist/plugins/<name> -> ~/.gemini/config/plugins/<name>
pnpm plugins:zip    # Package dist/plugins/<name> into dist/releases/<name>-v<version>.zip
```

### Day-to-Day Watch Mode

```bash
pnpm nx run agy-todo:dev
```

Because `~/.gemini/config/plugins/<name>` symlinks directly to `dist/plugins/<name>/`, rebuilding updates the installed plugin in place while preserving your `config.json` enable/disable state and `sidecar_data/` directories.

### Unlink or Dry-Run

```bash
pnpm plugins:link -- --dry-run
pnpm plugins:link -- --unlink
```

### Installing from a Release Zip

Download and unpack a plugin archive from GitHub Releases (each archive has `plugin.json` at its root and zero `node_modules/`), then install it:

```bash
agy plugin install ./<unpacked-plugin-dir>
```

### Cutting a Release

Push a semver tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`) or run the **Release** workflow manually via `workflow_dispatch`. GitHub Actions will:

1. Typecheck, build, test, and bundle-validate all 3 plugins.
2. Package `dist/releases/<name>-v<version>.zip`, `SHA256SUMS.txt`, and `manifest.json`.
3. Update `marketplace.json` with the exact release download URLs and `sha256` digests.
4. Publish the GitHub Release assets and commit the updated `marketplace.json` back to `main` (`[skip ci]`).

Validate the published catalog anytime with:

```bash
agy plugin validate ./marketplace.json
```
