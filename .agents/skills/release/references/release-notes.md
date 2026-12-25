# Release Notes Standard (`agy-plugins`)

Write release notes for **Antigravity users installing or upgrading a plugin** from the `ankemp-agy-plugins` marketplace or GitHub Release zip, not as a raw git log.

## Quality Principles

- **Verify from code, not commit titles**: Confirm every MCP tool name, UI behavior, skill/slash command, hook event, config key, and requirement directly against `git diff` / `git show`.
- **Lead with user impact**: State what the release adds, fixes, or alters for someone running the plugin in Antigravity (including improvements inherited from shared `@agy/*` packages).
- **Surface caveats and upgrade steps**: Call out breaking changes, new config/environment requirements, or manual steps (such as restarting a sidecar or re-enabling a plugin).
- **Filter internal noise**: Omit internal workspace chores (CI tweaks, test-only refactors, lockfile churn, `[skip ci]` `marketplace.json` commits) unless they affect plugin users or installation.
- **No duplicate title heading**: Start directly with the one-sentence summary paragraph. GitHub already renders the release title (`<plugin>-v<VERSION>`) as the page heading.

## Section Structure (Per-Plugin Release)

````markdown
<One concise summary sentence naming `<plugin>` and the primary capability or fix in `v<VERSION>`.>

### Highlights

- <2–5 crisp bullets summarizing the top user-visible additions or fixes, naming key tools, commands, hooks, or UI controls in backticks.>

### Changes

- <Group notable additions, behavior changes, or fixes clearly. Reference exact MCP tool names, slash commands, config keys, or sidecar behaviors verified from the diff.>

### Upgrade Notes

- <Include only when breaking changes, data/config migrations, or manual post-upgrade steps apply. Omit the entire section if none.>

### Installation

Install or update via the marketplace catalog (`marketplace.json`), or download and unpack `<plugin>-v<VERSION>.zip` from the release assets below:

```bash
agy plugin install ./<unpacked-plugin-dir>
```

Verify archive integrity against `SHA256SUMS.txt`.
````

## Section Adaptations

- **Patch / bugfix-only releases**: Rename `### Changes` to `### Fixes`.
- **Aggregate monorepo releases (`vX.Y.Z` backfills)**: Include a `### Plugin Versions` table (`Plugin | Version | Status`) before `### Highlights`, and group `### Changes` under `#### \`<plugin>\` (\`v<version>\`)` headings for changed plugins only.

## Inspecting or Repairing Existing Releases

Inspect prior releases for tone and formatting:

```bash
gh release list --limit 10
gh release view "${TAG}" --json tagName,name,body --jq '.body'
```

Repair an existing release body in place without re-running CI:

```bash
gh release edit "${TAG}" --notes-file "$NOTES_FILE"
```
