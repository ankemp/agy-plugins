---
name: agy-sidecar-ui
description: >-
  AGY sidecar AUX_PANE web UI design system. Use when creating or auditing a
  sidecar webview, syncing AGY host theme tokens and Hub typography, or wiring
  sidecar_sdk / preload.js and live polling.
---

# AGY Sidecar UI Design System

Craft `AUX_PANE` webviews that fit natively into Antigravity's Hub and match `/swarm`'s visual polish.

## Design Principles

- **Low-chrome monochrome surface.** Keep primary labels in foreground text, metadata muted, and dividers hairline. Reserve accent color for focus rings, primary actions, active progress, and "about you" highlights; derive status tints with `color-mix()` so cards and alerts stay legible in light and dark themes.
- **Host-synced tokens and Hub type.** Alias AGY's 20 host CSS variables on `:root` with light fallbacks, drive `:root[data-theme="dark"|"light"]` from `--background` luminance, override `preload.js`'s inline body styles, and use Hub typography with `tabular-nums` on counts and timestamps.
- **Narrow-safe layout.** Center content in a capped column that stays flush down to `360px`, guard flex/grid children against overflow, keep headers and sub-toolbars sticky, and rely on native `title` tooltips so narrow panes clip nothing.
- **Poll-safe, complete views.** Account for every state (loading skeleton, empty/onboarding, active, error, `prefers-reduced-motion`) and guard live updates so polling preserves scroll position, focus, carets, and open panels.

## Workflow

1. **Audit target files and map gaps.**
   Read the sidecar's `sidecar.json`, HTML entry, CSS, and frontend JS. Check every item before editing:
   - All 20 host tokens wired, mapping failures to `--error`
   - Luminance-based `data-theme` sync on `:root` driven by `--background`
   - `!important` overrides for `preload.js`'s inline `body.style.*` properties
   - Container-scoped sticky layout vars, keeping `:root` style mutations reserved for themes
   - Zero-dimension (`0x0`) hidden-pane detection in polling loops
   - Complete view states (skeleton, empty/onboarding, active, error), keyboard/ARIA hooks, `prefers-reduced-motion`, and `360px` overflow safety
   *Done when:* Every existing target file is read and every checklist gap is itemized (or, for a new sidecar, the planned files and required views are listed).

2. **Wire host tokens, dark/light sync, and Hub typography.**
   Read [references/tokens-and-theming.md](references/tokens-and-theming.md) for the 20-token host contract, `color-mix()` surface/status recipes, type/radii/shadow/z-index scales, `syncScheme()`, `<canvas>` token probing, `preload.js` body overrides, scrollbars, and reduced-motion rules.
   *Done when:* `:root` aliases all 20 host tokens with light fallbacks, `:root[data-theme]` updates from `--background` luminance via `MutationObserver`, Hub fonts load non-blocking with `!important` `body` overrides for `preload.js`, and `prefers-reduced-motion` disables animations/transitions and clears any shimmer masks.

3. **Build the shell, chrome, and core controls.**
   Read [references/components-and-layout.md](references/components-and-layout.md) for responsive shell geometry, sticky header/toolbar, underline tabs, live status dot, form controls, chips/sub-tabs, icons/markdown, and core states (skeleton, empty, onboarding, modal, toast).
   *Done when:* `--inline` column geometry and `min-width: 0` guards are applied, `--header-h` writes to the app container, loading/empty/active/error states exist, and every interactive control exposes `:focus-visible`, ARIA state, and keyboard handlers.

4. **Add rich views when the UI calls for them.**
   Read [references/rich-views.md](references/rich-views.md) when building overview/progress dashboards, SVG donut rings, collapsible task groups, dense feeds, searchable directories, media reels/lightboxes, playback scrubbers, pan/zoom stages, or raw code viewers.
   *Done when:* Every rich view in scope ships its HTML, CSS, and matching companion JS (batched clamping for feeds, body-mounted lightboxes + `?token=` image URLs for media, cursor-anchored zoom for stages, iframe-safe copy for code viewers), or Step 4 is skipped when no rich views apply.

5. **Connect the sidecar bridge and poll-safe runtime.**
   Read [references/sidecar-bridge.md](references/sidecar-bridge.md) when editing `sidecar.json`, `main.mjs`, `/preload.js` integration, `window.sidecar.*` calls, `0x0`-aware polling and DOM reconciliation, file exports/downloads, or sandboxed `srcdoc` iframes.
   *Done when:* `sidecar.json` and `main.mjs` routes/auth match `SidecarApp`, `/preload.js` loads first as a classic script, API calls guard `window.sidecar`, hidden `0x0` panes throttle polling, O(1) signature guards and scroll/caret helpers preserve live state, downloads use the popup-handoff workaround when needed, and any `srcdoc` iframe enforces CSP plus the anti-spoofing activation gate.

6. **Verify themes, widths, keyboard paths, and tests.**
   Check light and dark modes (overriding `--background` on `:root`), inspect `360px` and `900px` widths, exercise `Tab` / `ArrowLeft` / `ArrowRight` / `Home` / `End` / `Escape` navigation, and run the project's test suite.
   *Done when:* Light and dark modes flip `data-theme` cleanly, `360px` and `900px` widths satisfy `scrollWidth <= clientWidth`, keyboard paths work without traps, and project tests (when present) pass with zero console errors.
