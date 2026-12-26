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

Download a plugin archive from GitHub Releases and verify its signed build provenance attestation with the GitHub CLI:

```bash
gh attestation verify <plugin>-v<version>.zip --repo ankemp/agy-plugins
```

Unpack the verified archive (each archive has `plugin.json` at its root and zero `node_modules/`), then install it:

```bash
agy plugin install ./<unpacked-plugin-dir>
```

### Cutting a Release

Each plugin defines an Nx `release` target (`scripts/release-plugin.mjs`) that bumps its version files, runs `typecheck`, `build`, `test`, `validate`, and `plugins:zip`, commits, cuts an annotated `<plugin>-v<version>` tag, and pushes to `origin`:

```bash
# Release a single plugin (explicit semver or patch|minor|major)
pnpm nx run agy-todo:release -- --version=1.0.1
pnpm nx run agy-todo:release -- --version=patch --dry-run

# Inspect plugins affected since a tag or release them sequentially
pnpm nx show projects --affected --base=v0.1.0 --head=HEAD --projects='plugins/*'
pnpm nx affected -t release --base=v0.1.0 --parallel=1 -- --version=patch
```

Pushing `<plugin>-v<version>` (or running the **Release** workflow via `workflow_dispatch`) triggers GitHub Actions to:

1. Typecheck, build, test, and bundle-validate the targeted plugin.
2. Package `dist/releases/<plugin>-v<version>.zip`, `SHA256SUMS.txt`, and `manifest.json`.
3. Generate and publish signed GitHub Artifact Attestations (`actions/attest-build-provenance`) for every packaged release zip archive.
4. Merge the updated plugin entry into `marketplace.json` without clobbering untouched plugins.
5. Publish the GitHub Release assets and commit the merged `marketplace.json` back to `main` (`[skip ci]`).

Validate the published catalog anytime after pulling `main`:

```bash
agy plugin validate ./marketplace.json
```
