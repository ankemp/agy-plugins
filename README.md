# AGY Review Board

Plan- and Swarm-aware local code review board for Google Antigravity.

AGY Review Board pairs a compact `AUX_PANE` launcher inside Antigravity with a full-width browser diff workspace powered by React and `@pierre/diffs` (`@pierre/highlights`, zero WASM). It tracks accumulated branch changes, uncommitted work, Swarm waves, worker briefs, live `"share"` worktrees, plan artifacts (`implementation_plan.md`, `design_spec.md`, `walkthrough.md`), and iterative review rounds without writing any files or trailers into target Git repositories.

## Installation

### From Antigravity Plugin Installer

The built UI bundle in `sidecars/review/dist/` is committed to the repository, so installation requires zero build steps:

```bash
agy plugin install /path/to/agy-review-board
```

### Local Symlink (Development)

```bash
ln -sfn /Users/akemp/Workspace/agy-review-board ~/.gemini/config/plugins/agy-review-board
```

After installing or symlinking, reload or enable **AGY Review Board** in Antigravity Customizations.

## Usage

1. Open the side pane launcher from Antigravity using:

   ```
   [Review Board](sidecar://agy-review-board/review/)
   ```

2. The `AUX_PANE` launcher displays the active repository, branch, changed file count, unresolved comment count, Swarm wave status, and open review round badge.
3. Click **Open Review in Browser** to launch the full-width `/review` workspace on `127.0.0.1` (the URL `?token=` is stored in `sessionStorage` and stripped immediately from the address bar while preserving `conversationId` and `repo`).
4. Review changes across five pivots:
   - **All:** Accumulated branch diff plus uncommitted working-tree changes.
   - **Wave:** Commits grouped by Swarm wave (`plan.json` threads and board gate posts).
   - **Worker:** Changes grouped by worker roster name, including collapsible briefs, **Jump to Plan** anchors, and live `"share"` worktrees.
   - **Provenance:** Commits grouped into `Plan`, `Review Follow-up`, `One-off / Unplanned`, and `Uncommitted`.
   - **Round:** Compare current state against any prior review round's `post` or `pre` SHA.
5. Leave inline line/range, file-level, or general comments, then open **Send Review** to dispatch a **Quick Fix**, start a **Plan Follow-up (`/plan`)**, or **Copy Markdown**.

### Keyboard Shortcuts

- `]` / `[` — Next / previous file in the active scope
- `v` — Toggle **Viewed** on the selected file
- `p` — Toggle the **Plan & Spec** drawer
- `Esc` — Close open drawer/modal or cancel inline comment composer

## Architecture

- **Static `AUX_PANE` Launcher (`sidecars/review/launcher/`):** Zero-bundler HTML/CSS/JS synced to Antigravity Hub light/dark theme tokens via `preload.js` and `window.sidecar.*`.
- **Zero-Dependency Node ESM Backend (`sidecars/review/`):**
  - `lib/env.mjs` — Conversation ID validation, app-data discovery, collision-free repo keys, and `realpathSync` path-containment guards.
  - `lib/git.mjs` — Async Git engine, base-ref resolution (`override` > `recorded` > `fork-point` > `merge-base` > `empty-tree`), diff summaries, patch loading, and verified worktree inspection.
  - `lib/swarm.mjs` — Strictly read-only watcher over `.system_generated/swarm/` and allowlisted brain plan artifacts.
  - `lib/state.mjs` — External JSON state, provenance index, and exported `round-N.{md,json}` artifacts stored exclusively under `ANTIGRAVITY_EXECUTABLE_DATA_DIR`.
  - `lib/agent.mjs` — Async `agentapi` client for sending review turns with cached `projectId`.
  - `lib/router.mjs` — Authenticated `POST`-only API router (`X-Sidecar-Token`) with POST SSE streaming (`fs.watch` `ChangeHub`) and static asset serving for `/` and `/review`.
  - `main.mjs` — `SidecarApp` entrypoint (with standalone `127.0.0.1` HTTP server fallback for local dev/testing).
- **Single-Writer `Stop` Hook (`hooks/record-round.mjs`, `hooks.json`):** Fail-open command hook that detects landed follow-up commits for an open round and atomically writes `round-N-result.json` for ingestion by the sidecar.
- **Full-Width Review UI (`ui/` -> `sidecars/review/dist/`):** React + Vite + TypeScript + plain CSS / CSS Modules with `@pierre/diffs/react` (`@pierre/highlights`, ES worker, zero `.wasm` files), batched diffs, `<Virtualizer>`, quote+anchor comment re-anchoring, and `DOMPurify`-sanitized Markdown artifact rendering.

## Local Development

```bash
# Install UI dev/build dependencies
npm --prefix ui install

# Run UI unit tests (Vitest)
npm --prefix ui run test

# Typecheck UI
npm --prefix ui run typecheck

# Build production bundle into sidecars/review/dist/ (commit updates)
npm --prefix ui run build

# Run backend, launcher, and Stop hook tests (node:test)
node --test tests/*.test.mjs

# Validate plugin manifest, hooks, and sidecar configuration
agy plugin validate --strict .
```
