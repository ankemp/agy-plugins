---
name: release
description: Cut individual or affected agy-plugins releases via pnpm release scripts, publish curated GitHub release notes, and validate marketplace.json.
disable-model-invocation: true
argument-hint: "[<plugin> <version> | affected]"
---

# Release `agy-plugins`

Supports two modes:

- **Single plugin**: `<plugin> <version>` (e.g. `agy-todo 1.0.1` or `agy-todo patch`; strip any leading `v` so `TAG=<plugin>-v<VERSION>`).
- **Affected batch**: `affected` or no arguments — inspects every plugin with `pnpm --filter "...[<PREV_TAG>]"` since that plugin's own last tag, proposes bumps for changed plugins, and releases confirmed plugins one by one.

If a plugin name is omitted with a bare `<version>`, or `<version>` contains a placeholder (`1.x.0`), discover affected plugins first and confirm the exact `(plugin, version)` plan before running the `release` script.

## 1. Preflight & Affected Scope

1. Confirm you are on `main` with a clean working tree (`git status --porcelain` is empty) and authenticated GitHub CLI (`gh auth status`).
2. Sync remote state and tags, and verify `main` is not behind `origin/main`:
   ```bash
   git fetch origin --tags
   git rev-list --left-right --count origin/main...HEAD
   ```
3. **Notes backfill check**: if the requested tag (`<plugin>-v<VERSION>`, or an aggregate `v<VERSION>`) already exists on `origin` (`gh release view "$TAG"`), resolve `PREV_TAG` as the immediately preceding tag for that plugin (or repository root if none) and jump to Step 4.
4. For each candidate plugin (the named plugin in single mode, or every plugin directory under `plugins/*/` with a `plugin.json`), resolve its base tag and check affected status:
   ```bash
   PREV_TAG=$(git tag --list "${PLUGIN}-v*" --sort=-v:refname | head -n 1)
   PREV_TAG="${PREV_TAG:-$(git tag --list 'v*' --sort=-v:refname | head -n 1)}"
   pnpm --filter "...[${PREV_TAG}]" list --depth -1 --parseable | grep -F "/plugins/${PLUGIN}" || true
   git log "${PREV_TAG}..HEAD" --oneline
   git diff --name-only "${PREV_TAG}..HEAD"
   ```
   `pnpm --filter "...[${PREV_TAG}]"` propagates changes from shared `packages/*` `workspace:*` dependencies to consuming plugins while ignoring unrelated root files (`marketplace.json`, `.github/`). Inspect `git diff --name-only "${PREV_TAG}..HEAD"` to confirm real plugin or shared-package changes before proposing a bump.
5. Present a concise release table (`plugin`, `PREV_TAG`, `current -> target`, `tag`, one-line rationale) and confirm with the user before executing any write. (In single-plugin mode where both `<plugin>` and an exact semver were supplied and the plugin is affected, confirm only if unaffected or if a bump keyword needs review.)

_Completion criterion_: `main` is clean and synced with `origin/main`, `gh` auth is verified, and every target `(plugin, current -> target, TAG, PREV_TAG)` is confirmed.

## 2. Draft `CHANGELOG.md` Entry

Read [`references/release-notes.md`](references/release-notes.md) before drafting.

1. Audit the code delta from `${PREV_TAG}` to `HEAD` for `${PLUGIN}` and any shared `packages/*` it consumes (inspect actual diffs, not just commit subjects):
   ```bash
   git log "${PREV_TAG}..HEAD" --oneline
   git diff --stat "${PREV_TAG}..HEAD"
   ```
   Inspect `git show <sha>` for every user-facing commit affecting `${PLUGIN}` to verify exact MCP tool names, UI behaviors, sidecar routes, skills, hooks, config keys, and breaking caveats.
2. Add the new `## v<VERSION> - YYYY-MM-DD` section at the top of `plugins/${PLUGIN}/CHANGELOG.md` (strictly descending semver order, omitting `### Installation` because CI appends it automatically). Keep any edits limited strictly to `plugins/${PLUGIN}/CHANGELOG.md`.

_Completion criterion_: `plugins/${PLUGIN}/CHANGELOG.md` contains a verified `## v<VERSION> - YYYY-MM-DD` entry without `### Installation`.

## 3. Run the Plugin `release` Script

Execute the plugin's `release` script (preview first with `--dry-run` once `plugins/${PLUGIN}/CHANGELOG.md` has the target version entry):

```bash
pnpm --filter "${PLUGIN}" release -- --version="${VERSION}" --dry-run
pnpm --filter "${PLUGIN}" release -- --version="${VERSION}"
```

`scripts/release-plugin.mjs` handles the full local cut atomically:
- Validates that `plugins/<plugin>/CHANGELOG.md` contains a valid `## v<VERSION> - YYYY-MM-DD` entry (including under `--dry-run`) and allows `plugins/<plugin>/CHANGELOG.md` as the sole uncommitted change.
- Bumps `plugins/<plugin>/plugin.json`, `plugins/<plugin>/package.json`, and the plugin's row in `README.md` (runtime code imports `plugin.json` directly; `marketplace.json` stays untouched for CI).
- Runs `pnpm --filter "${PLUGIN}..." --if-present run typecheck|build|test|validate` and `pnpm run validate:contrast` with local `agy` CLI validation enabled (`AGY_SKIP_CLI_VALIDATE` unset).
- Packages `dist/releases/${PLUGIN}-v${VERSION}.zip` via `scripts/zip-plugins.mjs` and verifies `dist/releases/manifest.json`.
- Stages `plugins/<plugin>/CHANGELOG.md` (when modified/untracked) alongside the version files, commits (`chore(release): bump ${PLUGIN} to ${VERSION}`), creates annotated tag `${PLUGIN}-v${VERSION}`, and pushes `origin main "${TAG}"`.

When releasing multiple plugins in **affected batch** mode, complete Steps 2–5 sequentially for one plugin before starting the next so each release picks up the previous plugin's CI-merged `marketplace.json` commit on `main`.

_Completion criterion_: `pnpm --filter "${PLUGIN}" release` exits `0`, and `main` + `${TAG}` are pushed to `origin`.

## 4. Wait for Release CI & Verify Published Notes

Wait for `.github/workflows/release.yml` to finish. For per-plugin releases, `release.yml` runs `scripts/extract-release-notes.mjs` to extract the `## v<VERSION> - YYYY-MM-DD` entry from `plugins/${PLUGIN}/CHANGELOG.md`, appends the standard `### Installation` block, and publishes it directly as the GitHub Release body (with `generate_release_notes: false`):

```bash
gh run list --workflow=release.yml --limit 5 \
  --json databaseId,headBranch,event,status,conclusion,url
gh run watch "<RUN_ID>" --compact --exit-status

gh release view "${TAG}" \
  --json tagName,name,url,body,assets \
  --jq '{tagName, name, url, body_length: (.body | length), asset_count: (.assets | length)}'
```

Locate the run where `event == "push"` and `headBranch == "${TAG}"`.

For **repairing or backfilling an already-published per-plugin GitHub Release** (`<plugin>-v<VERSION>`, never for normal new releases), keep `plugins/${PLUGIN}/CHANGELOG.md` in sync and update the release body in place via `--notes-file`:

```bash
NOTES_FILE=$(mktemp /tmp/release-notes-XXXXXX.md)
node scripts/extract-release-notes.mjs --plugin "${PLUGIN}" --version "${VERSION}" --out "$NOTES_FILE"
gh release edit "${TAG}" --title "${TAG}" --notes-file "$NOTES_FILE"
rm -f "$NOTES_FILE"
```

Aggregate `v<VERSION>` release backfills do not use `scripts/extract-release-notes.mjs`; update those with a manually authored `--notes-file` passed to `gh release edit "${TAG}" --notes-file "$NOTES_FILE"`.

_Completion criterion_: The `Release` workflow run for `${TAG}` concludes `success`, and `gh release view` confirms the full unmangled Markdown body plus `${PLUGIN}-v${VERSION}.zip`, `SHA256SUMS.txt`, `marketplace.json`, and `manifest.json`.

## 5. Sync `marketplace.json` & Validate Live Catalog

Pull the CI-merged `marketplace.json` commit back to local `main` and validate every live catalog entry and SHA-256 checksum end-to-end:

```bash
git pull --ff-only origin main
agy plugin validate ./marketplace.json
```

Run `agy plugin validate ./marketplace.json` without `--strict` (matching `README.md`) so `agy-project-manager`'s pre-existing 33-character MCP tool prefix warning reports as a warning while any broken URL, checksum mismatch, or manifest error still fails non-zero.

_Completion criterion_: Local `main` matches `origin/main` with updated `marketplace.json`, `agy plugin validate ./marketplace.json` exits `0` with `0 failed`, and the final summary reports each released plugin's commit SHA, tag, version transition, GitHub Release URL, and workflow run URL.
