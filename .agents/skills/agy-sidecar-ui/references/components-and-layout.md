# Shell, Chrome, Controls & Core States

Core shell and control patterns for native-feeling `AUX_PANE` webviews. For dashboards, feeds, directories, media reels/lightboxes, playback scrubbers, pan/zoom stages, or raw viewers, read [rich-views.md](rich-views.md).

## 1. Centered Responsive Column (`360px` to Wide Panes)

Use a single `--inline` gutter so content stays flush in `360px` panes and centers cleanly up to `760px` in wide panes:

```css
:root {
  --pad-x: 16px;
  --col: 760px;
  --inline: max(var(--pad-x), calc((100% - var(--col)) / 2));
}
@media (max-width: 420px) {
  :root { --pad-x: 14px; }
  .select select { max-width: 140px; }
}
.header { padding: 14px var(--inline) 0; }
.main { padding: 12px var(--inline) 32px; }
```

Use native `title="..."` attributes (including `\n` lines and SVG `<title>`) so tooltips stay unclipped at `360px`.

## 2. Sticky Header & Full-Bleed Sticky Sub-Toolbar

Pin `.header` (`z-index: 10`) and optional `.toolbar` (`z-index: 9`) underneath it. Write `--header-h` onto the app root container (`appEl`) rather than `:root` so header resizes leave `:root`'s theme `MutationObserver` quiet:

```css
.header {
  position: sticky; top: 0; z-index: 10;
  background: var(--ui-bg);
  border-bottom: 1px solid var(--ui-line);
  padding: 14px var(--inline) 0;
  display: flex; flex-direction: column; gap: 2px;
}
.header-row { display: flex; align-items: center; gap: 12px; min-width: 0; }
.pane-title {
  flex: 1 1 auto; min-width: 0; margin: 0;
  font-size: var(--text-base); font-weight: 600; line-height: 20px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}

.toolbar {
  position: sticky; top: var(--header-h, 0px); z-index: 9;
  display: flex; flex-direction: column; gap: 8px;
  margin-top: -12px; padding: 12px 0;
  background: var(--ui-bg);
  box-shadow: 0 0 0 100vmax var(--ui-bg);
  clip-path: inset(0 -100vmax -1px);
}
.toolbar.stuck {
  box-shadow: 0 0 0 100vmax var(--ui-bg), 0 1px 0 100vmax var(--ui-line);
}
```

```js
new ResizeObserver(() => {
  appEl.style.setProperty('--header-h', `${headerEl.offsetHeight}px`);
}).observe(headerEl);

window.addEventListener('scroll', () => {
  toolbarEl?.classList.toggle('stuck', window.scrollY > 0);
}, { passive: true });
```

## 3. Underline Tabs, Counts, Badges & Roving `tabindex`

```css
.tabs { display: flex; gap: 20px; margin-top: 6px; overflow-x: auto; scrollbar-width: none; }
.tabs::-webkit-scrollbar { display: none; }
.tab {
  position: relative; flex: none;
  display: inline-flex; align-items: center; gap: 6px;
  height: 34px; padding: 0; border: 0; background: transparent;
  color: var(--ui-fg-muted); font-size: var(--text-sm); font-weight: 500;
  transition: color 0.12s ease;
}
.tab::after {
  content: ""; position: absolute; left: 0; right: 0; bottom: -1px;
  height: 2px; border-radius: 2px 2px 0 0; background: transparent;
  transition: background-color 0.12s ease;
}
.tab:hover, .tab.active { color: var(--ui-fg); }
.tab.active::after { background: var(--ui-fg); }
.tab:focus-visible { outline-offset: -2px; border-radius: var(--r-sm); }
.tab-count { font-size: var(--text-xs); font-weight: 400; font-variant-numeric: tabular-nums; color: var(--ui-fg-muted); }
.tab-count:empty, .tab-badge:empty { display: none; }
.tab-badge {
  min-width: 16px; height: 16px; padding: 0 5px; border-radius: 8px;
  font-size: var(--text-2xs); font-weight: 600; line-height: 16px; text-align: center;
  font-variant-numeric: tabular-nums; background: var(--ui-fill); color: var(--ui-fg);
}
.tab-body { display: none; }
.tab-body.active { display: block; animation: fade-in 0.16s ease-out; }
@keyframes fade-in { from { opacity: 0; } }
```

**Companion keyboard JS:** Filter tab buttons to visible tabs (`!el.classList.contains('hidden')`) so hidden feature-flagged tabs are skipped. On `ArrowLeft` / `ArrowRight` / `Home` / `End`, call `e.preventDefault(); e.stopPropagation();`, update `aria-selected` + `tabIndex = on ? 0 : -1`, and focus only on keyboard moves. Record `state.tabChosen = true` on explicit clicks/keys (and honor validated `?tab=` URL params via `CSS.escape`) so automatic state changes respect user selection.

## 4. Live Status Dot (`.stale` Hysteresis & `.flash`)

Give the container `role="status"`. Only flip to `.stale` (`Reconnecting`) after `Date.now() - lastOk > POLL_MS * 4` so single transient failures stay calm; add `.flash` for `600ms` when fresh items arrive:

```css
.live {
  flex: none; display: inline-flex; align-items: center; gap: 6px;
  height: 20px; font-size: var(--text-xs); color: var(--ui-fg-muted);
  transition: color 0.15s ease;
}
.live.flash { color: var(--ui-fg); }
.live-dot {
  position: relative; flex: none;
  width: 6px; height: 6px; border-radius: 50%; background: var(--ui-success);
}
.live-dot::after {
  content: ""; position: absolute; inset: 0; border-radius: 50%;
  background: inherit; opacity: 0.5;
  animation: ping 2.4s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}
@keyframes ping {
  0% { transform: scale(1); opacity: 0.5; }
  70%, 100% { transform: scale(2.6); opacity: 0; }
}
.live.stale .live-dot { background: var(--ui-warning); }
.live.stale .live-dot::after { animation: none; }
```

## 5. Form & Toolbar Controls

### Search Input, Filter Toggle & Collapsible Filter Tray

```css
.search {
  flex: 1 1 auto; min-width: 0;
  display: flex; align-items: center; gap: 8px;
  height: 32px; padding: 0 10px; border-radius: var(--r-lg);
  background: var(--ui-field); border: 1px solid transparent;
  color: var(--ui-fg-muted);
  transition: border-color 0.12s ease, background-color 0.12s ease;
}
.search .icon { width: 14px; height: 14px; }
.search:focus-within {
  background: var(--ui-bg);
  border-color: color-mix(in srgb, var(--ui-primary) 55%, transparent);
}
.search input {
  flex: 1; min-width: 0; height: 100%; border: 0; outline: none;
  background: transparent; font-size: var(--text-sm); color: var(--ui-fg);
}
.search input::placeholder { color: var(--ui-fg-muted); }
.search input::-webkit-search-cancel-button { filter: grayscale(1); opacity: 0.6; cursor: pointer; }

.filter-toggle { position: relative; width: 32px; height: 32px; color: var(--ui-fg-muted); }
.filter-toggle[aria-expanded="true"] { background: var(--ui-fill); color: var(--ui-fg); }
.filter-dot {
  position: absolute; top: 7px; right: 7px;
  width: 6px; height: 6px; border-radius: 50%;
  background: var(--ui-primary); box-shadow: 0 0 0 2px var(--ui-bg);
  display: none;
}
.filter-toggle.active .filter-dot { display: block; }
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; animation: fade-in 0.12s ease-out; }
```

### Borderless Select with CSS Chevron

Snapshot `const prev = sel.value` before rebuilding dynamic `<option>` lists, restore `prev` if still present, and toggle `.set` whenever `sel.value !== ''`:

```css
.select { position: relative; display: inline-flex; min-width: 0; }
.select select {
  appearance: none; -webkit-appearance: none;
  height: 28px; max-width: 180px; padding: 0 22px 0 8px;
  border: 0; border-radius: var(--r-md); background: transparent;
  color: var(--ui-fg-muted); font-size: var(--text-sm);
  text-overflow: ellipsis; white-space: nowrap; overflow: hidden; cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.select.sm select { height: 26px; font-size: var(--text-xs); }
.select select:hover { background: var(--ui-hover); color: var(--ui-fg); }
.select select.set { color: var(--ui-fg); background: var(--ui-fill); }
.select::after {
  content: ""; position: absolute; right: 8px; top: 50%;
  width: 7px; height: 7px; margin-top: -5px;
  border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
  color: var(--ui-fg-faint); transform: rotate(45deg) scale(0.8); pointer-events: none;
}
.select option { background: var(--ui-card); color: var(--ui-fg); }
```

### Accessible Switch (Full-Label Hit Target)

Span an invisible `<input type="checkbox">` over the entire `<label>` so clicks, screen readers, and automated drivers hit the real checkbox:

```css
.switch {
  position: relative; display: inline-flex; align-items: center; gap: 6px;
  font-size: var(--text-xs); color: var(--ui-fg-muted);
  cursor: pointer; user-select: none; white-space: nowrap;
}
.switch input {
  position: absolute; inset: 0; z-index: 1; opacity: 0;
  width: 100%; height: 100%; margin: 0; cursor: pointer;
}
.switch-track {
  position: relative; flex: none; width: 24px; height: 14px; border-radius: 999px;
  background: color-mix(in srgb, var(--ui-fg) 18%, transparent);
  transition: background-color 0.15s ease; pointer-events: none;
}
.switch-track::after {
  content: ""; position: absolute; left: 2px; top: 2px;
  width: 10px; height: 10px; border-radius: 50%;
  background: var(--ui-bg); transition: transform 0.15s ease;
}
.switch input:checked + .switch-track { background: var(--ui-fg-2); }
.switch input:checked + .switch-track::after { transform: translateX(10px); }
.switch input:focus-visible + .switch-track { outline: 2px solid var(--ui-ring); outline-offset: 2px; }
```

### Segmented Control & Toolkit Buttons

Use `var(--text-xs)` sans for view switchers and `var(--ui-mono)` + `var(--text-2xs)` for filename switchers:

```css
.segmented { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-lg); background: var(--ui-fill); }
.segmented button {
  height: 24px; padding: 0 10px; border: 0; border-radius: var(--r-md);
  background: transparent; color: var(--ui-fg-muted); font-size: var(--text-xs);
}
.segmented.mono button { font-family: var(--ui-mono); font-size: var(--text-2xs); }
.segmented button:hover { color: var(--ui-fg); }
.segmented button.on { background: var(--ui-bg); color: var(--ui-fg); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

.icon-btn, .ghost-btn, .pill-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border: 0; background: transparent; color: var(--ui-fg-muted);
  border-radius: var(--r-md); transition: background-color 0.12s ease, color 0.12s ease;
}
.icon-btn { width: 28px; height: 28px; }
.icon-btn.sm { width: 26px; height: 26px; color: var(--ui-fg-faint); }
.icon-btn.play { background: var(--ui-fill); color: var(--ui-fg); }
.icon-btn:disabled { opacity: 0.35; cursor: default; }
.ghost-btn { height: 28px; padding: 0 8px; font-size: var(--text-xs); font-weight: 400; text-decoration: none; }
.ghost-btn.sm { height: 24px; padding: 0 6px; font-size: var(--text-2xs); }
.ghost-btn:disabled { opacity: 0.45; cursor: default; }
.icon-btn:not(:disabled):hover, .ghost-btn:not(:disabled):hover, .pill-btn:hover { background: var(--ui-hover); color: var(--ui-fg); }
.icon-btn:not(:disabled):active, .ghost-btn:not(:disabled):active { background: var(--ui-press); }

.btn-secondary {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px;
  border: 0; border-radius: var(--r-md); font-size: var(--text-sm); font-weight: 500;
  background: var(--ui-secondary); color: var(--ui-fg-2);
}
.btn-more {
  height: 24px; padding: 0 8px; margin: 6px 0 0 -8px; border: 0; border-radius: var(--r-md);
  background: transparent; font-size: var(--text-xs); font-weight: 500; color: var(--ui-fg-muted);
}
.btn-more:hover { background: var(--ui-secondary); color: var(--ui-fg); }
.pill-btn { height: 26px; padding: 0 10px; border-radius: 999px; font-size: var(--text-xs); }
.pill-btn.on { background: var(--ui-fill); color: var(--ui-fg); }
.link-btn { padding: 0; border: 0; background: none; color: var(--ui-primary); font-size: inherit; }
.link-btn:hover { text-decoration: underline; }
```

### Edge-Fade Filter Chips & Secondary Sub-Tab Strip

Restore focus via `container.querySelector(\`[data-key="\${CSS.escape(k)}"]\`)?.focus()` after toggling a chip if the strip re-renders:

```css
.chips, .sub-tabs {
  display: flex; overflow-x: auto; overscroll-behavior-x: contain;
  mask-image: linear-gradient(to right, #000 calc(100% - 24px), transparent);
}
.chips { gap: 4px; padding-bottom: 2px; }
.chips:empty { display: none; }
.chip {
  flex: none; display: inline-flex; align-items: center; gap: 6px;
  height: 26px; padding: 0 10px; border-radius: 999px; border: 0;
  background: var(--ui-fill); color: var(--ui-fg); font-size: var(--text-xs); white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.chip:hover { background: var(--ui-press); }
.chip .chip-count { font-variant-numeric: tabular-nums; color: var(--ui-fg-muted); }
.chip.dim { background: transparent; color: var(--ui-fg-faint); box-shadow: inset 0 0 0 1px var(--ui-line); }
.chip.dim .chip-count { color: var(--ui-fg-faint); }

.sub-tabs { gap: 2px; }
.sub-tab {
  flex: none; display: inline-flex; align-items: center; gap: 6px;
  height: 26px; padding: 0 10px; border: 0; border-radius: var(--r-md);
  background: transparent; color: var(--ui-fg-muted); font-size: var(--text-xs); white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.sub-tab:hover { background: var(--ui-hover); color: var(--ui-fg); }
.sub-tab.on { background: var(--ui-fill); color: var(--ui-fg); font-weight: 500; }
.sub-tab:focus-visible { outline: 2px solid var(--ui-ring); outline-offset: -2px; }
```

## 6. Inline SVG Icons, Markdown & Shimmer Text

```css
.icon {
  width: 16px; height: 16px; flex: none;
  fill: none; stroke: currentColor; stroke-width: 1.5;
  stroke-linecap: round; stroke-linejoin: round;
}
.icon .fill { fill: currentColor; stroke: none; }

code {
  font-size: 0.9em; padding: 1px 4px; border-radius: var(--r-sm);
  background: var(--ui-fill); color: var(--ui-code-fg);
}
pre {
  margin: 6px 0; padding: 10px 12px; font-size: var(--text-xs); line-height: 1.6;
  overflow-x: auto; border-radius: var(--r-md); background: var(--ui-fill);
}
pre code { padding: 0; background: none; }
.md p { margin: 0 0 6px; }
.md p:last-child, .md ul:last-child, .md pre:last-child { margin-bottom: 0; }
.md ul { margin: 2px 0 6px; padding-left: 18px; }
.md li { margin: 2px 0; }
.md li::marker { color: var(--ui-fg-faint); }
.md h1, .md h2, .md h3, .md h4 { margin: 8px 0 4px; font-size: var(--text-base); font-weight: 600; line-height: 1.4; }
.md strong { font-weight: 600; }
```

**In-progress shimmer text (matches Hub `ShimmerText`):** Set `style="animation-delay:-${Date.now() % 1900}ms"` inline so polling re-renders keep the sweep continuous:

```css
@keyframes shimmer-text {
  0% { -webkit-mask-position: 100% 50%; mask-position: 100% 50%; }
  68%, 100% { -webkit-mask-position: 0% 50%; mask-position: 0% 50%; }
}
.animate-shimmer-text {
  color: var(--ui-fg);
  -webkit-mask-image: linear-gradient(90deg,
    rgb(0 0 0 / 0.45) 0%, rgb(0 0 0 / 0.45) 35%, rgb(0 0 0 / 0.8) 43%, rgb(0 0 0 / 1) 50%,
    rgb(0 0 0 / 0.8) 57%, rgb(0 0 0 / 0.45) 65%, rgb(0 0 0 / 0.45) 100%);
  mask-image: linear-gradient(90deg,
    rgb(0 0 0 / 0.45) 0%, rgb(0 0 0 / 0.45) 35%, rgb(0 0 0 / 0.8) 43%, rgb(0 0 0 / 1) 50%,
    rgb(0 0 0 / 0.8) 57%, rgb(0 0 0 / 0.45) 65%, rgb(0 0 0 / 0.45) 100%);
  -webkit-mask-size: 300% 100%;
  mask-size: 300% 100%;
  animation: shimmer-text var(--shimmer-ms, 1900ms) linear infinite;
}
```

## 7. Skeleton Loader, Empty / Onboarding States, Modal Dialog & Toast

### Structural Skeleton (`aria-live="polite" aria-busy="true"`)

```html
<div id="loading" class="loading" aria-live="polite" aria-busy="true">
  <div class="skel-header"><span class="skel" style="width:160px;height:18px"></span><span class="skel" style="width:48px;height:14px"></span></div>
  <div class="skel-tabs"><span class="skel" style="width:68px;height:14px"></span><span class="skel" style="width:54px;height:14px"></span></div>
  <div class="skel-rows">
    <div class="skel-stack"><span class="skel" style="width:40%;height:13px"></span><span class="skel" style="width:92%;height:12px"></span></div>
  </div>
  <p class="loading-caption">Connecting…</p>
</div>
```

```css
.loading { padding: 16px var(--inline); }
.skel {
  display: block; border-radius: var(--r-sm);
  background: linear-gradient(110deg, var(--ui-fill) 25%, color-mix(in srgb, var(--ui-fg) 11%, transparent) 40%, var(--ui-fill) 55%);
  background-size: 200% 100%;
  animation: shimmer 1.5s ease-in-out infinite;
}
@keyframes shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
.skel-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
.skel-tabs { display: flex; gap: 20px; padding-bottom: 10px; border-bottom: 1px solid var(--ui-line); margin-bottom: 16px; }
.skel-rows { display: flex; flex-direction: column; gap: 16px; }
.skel-stack { display: flex; flex-direction: column; gap: 8px; }
.loading-caption { margin: 16px 0 0; font-size: var(--text-xs); color: var(--ui-fg-muted); }
```

### Empty State, Filtered Empty & First-Run Onboarding

```css
.empty { display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 24px 20px; }
.empty-card { max-width: 300px; text-align: center; display: flex; flex-direction: column; align-items: center; gap: 6px; animation: rise 0.3s ease-out; }
.empty-icon { color: var(--ui-fg-faint); margin-bottom: 4px; }
.empty-title { margin: 0; font-size: var(--text-base); font-weight: 600; color: var(--ui-fg); }
.empty-body { margin: 0; font-size: var(--text-sm); color: var(--ui-fg-muted); }
.empty-hint { display: inline-flex; align-items: center; gap: 6px; margin-top: 8px; font-size: var(--text-xs); color: var(--ui-fg-faint); }
@keyframes rise { from { opacity: 0; transform: translateY(6px); } }

/* In-list filtered empty state */
.feed-empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 48px 16px; text-align: center; color: var(--ui-fg-muted); font-size: var(--text-sm); }
.feed-empty-title { color: var(--ui-fg); font-weight: 500; }
.feed-empty .ghost-btn { margin-top: 4px; color: var(--ui-fg); background: var(--ui-fill); }

/* First-run onboarding (3-step icon list) */
.onb { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 28px 12px; gap: 12px; }
.onb h2 { margin: 0; font-size: 18px; font-weight: 600; color: var(--ui-fg); }
.onb-steps { list-style: none; margin: 8px 0 0; padding: 0; width: 100%; max-width: 340px; text-align: left; display: flex; flex-direction: column; gap: 12px; }
.onb-steps li { display: grid; grid-template-columns: 32px minmax(0, 1fr); column-gap: 12px; align-items: start; }
```

### Modal Dialog & Toast

Mount modals directly on `document.body` so periodic `innerHTML` updates inside tab panels preserve open dialogs. Capture `const back = document.activeElement` on open, listen for `Escape` in capture phase (`document.addEventListener('keydown', onKey, true)`), and restore focus on close to `back?.isConnected ? back : document.querySelector(fallbackSelector)`.

```html
<div class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="modal-title">
  <div class="modal-card">
    <div class="modal-head">
      <div class="modal-titles"><div id="modal-title" class="modal-title">Title</div><div class="modal-meta">Meta</div></div>
      <button type="button" class="icon-btn" aria-label="Close">✕</button>
    </div>
    <div class="modal-body">…</div>
    <div class="modal-foot"><span class="modal-hint">Hint</span><span class="spacer"></span><button type="button" class="ghost-btn sm">Action</button></div>
  </div>
</div>
```

```css
.modal { position: fixed; inset: 0; z-index: 45; display: grid; place-items: center; padding: 16px; background: rgba(0, 0, 0, 0.48); }
.modal-card {
  width: min(92vw, 760px); max-height: 90vh; display: flex; flex-direction: column; overflow: hidden;
  border-radius: var(--r-lg); background: var(--ui-card); color: var(--ui-fg);
  border: 1px solid var(--ui-card-border); box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
}
.modal-head, .modal-foot { display: flex; align-items: center; gap: 8px; padding: 10px 12px; }
.modal-head { border-bottom: 1px solid var(--ui-line); }
.modal-foot { border-top: 1px solid var(--ui-line); flex-wrap: wrap; }
.modal-titles { min-width: 0; flex: 1 1 auto; }
.modal-title { font-size: var(--text-sm); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.modal-meta, .modal-hint { font-size: var(--text-xs); color: var(--ui-fg-muted); }
.modal-body { padding: 12px; overflow: auto; display: flex; justify-content: center; align-items: center; background: var(--ui-bg); }

.toast {
  position: fixed; left: 50%; bottom: 16px; z-index: 50; transform: translateX(-50%);
  max-width: min(92vw, 520px); padding: 8px 12px; border-radius: var(--r-lg);
  font-size: var(--text-xs); background: var(--ui-fg); color: var(--ui-bg);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18);
}
```
