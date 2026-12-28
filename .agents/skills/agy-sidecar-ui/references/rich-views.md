# Rich Sidecar Views & Interactive Widgets

Higher-level view patterns matching `/swarm`'s Overview, Board, Members, Reel, Replay, Stage, and Raw tabs.

## 1. Overview & Status Dashboard Cards

### Goal Summary Card & Section Headers

```html
<section class="goal-card">
  <div class="eyebrow">Goal</div>
  <b>Build unified sync pipeline</b>
  <p>Consolidating background workers and status reporting.</p>
</section>
<h3 class="section-h">Groups <em>4</em></h3>
```

```css
.goal-card { padding: 12px 14px; border-radius: var(--r-2xl); background: var(--ui-card); border: 1px solid var(--ui-card-border); }
.eyebrow { font-size: var(--text-2xs); font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--ui-fg-muted); }
.goal-card > b { display: block; margin-top: 3px; font-size: 15px; font-weight: 600; line-height: 1.35; color: var(--ui-fg); }
.goal-card > p { margin: 3px 0 0; font-size: var(--text-sm); line-height: 1.45; color: var(--ui-fg-muted); }

.section-h { all: unset; display: flex; align-items: center; gap: 8px; min-height: 28px; font-size: var(--text-sm); font-weight: 600; color: var(--ui-fg); margin: 0 0 8px; }
.section-h em { font-style: normal; font-weight: 400; color: var(--ui-fg-muted); font-variant-numeric: tabular-nums; }
```

### Hairline-Divided Active Work Card, `14px` Task Icons & Mini Progress Pills

```html
<section class="run-card">
  <div class="run-head">
    <span class="run-dot" aria-hidden="true"></span>
    <b>Running</b><em>3</em>
    <span class="phase-pill">Build · 2/4</span>
  </div>
  <p class="run-sum">Short status summary.</p>
  <ul class="run-list">
    <li class="run-row">
      <span class="task-icon running" aria-label="running"></span>
      <div class="run-main">
        <div class="run-top">
          <b class="run-title">Migrate API routes</b>
          <span class="mini-prog"><span class="mini-bar"><i style="width:60%"></i></span><span>3/5</span></span>
          <span class="owner-chip">@worker-1</span>
        </div>
        <p class="run-note"><span class="animate-shimmer-text">Running vitest suite…</span></p>
      </div>
    </li>
  </ul>
</section>
```

```css
.run-card { padding: 12px 14px; border-radius: var(--r-2xl); background: var(--ui-card); border: 1px solid var(--ui-card-border); }
.run-head { display: flex; align-items: center; gap: 8px; font-size: var(--text-sm); color: var(--ui-fg); }
.run-head > b { font-weight: 600; }
.run-head > em { font-style: normal; font-size: var(--text-xs); color: var(--ui-fg-muted); font-variant-numeric: tabular-nums; }
.run-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--ui-primary); flex: none; box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-primary) 20%, transparent); }
.phase-pill { margin-left: auto; font-size: 11.5px; color: var(--ui-fg-muted); font-variant-numeric: tabular-nums; padding: 1px 7px; border-radius: 999px; background: color-mix(in srgb, var(--ui-secondary) 70%, transparent); }
.run-sum { margin: 6px 0 0; font-size: 12.5px; line-height: 1.45; color: var(--ui-fg-2); }
.run-list { list-style: none; margin: 10px 0 0; padding: 0; display: flex; flex-direction: column; }
.run-row { display: flex; align-items: flex-start; gap: 9px; padding: 8px 0; border-top: 1px solid color-mix(in srgb, var(--ui-card-border) 75%, transparent); }
.run-row > .task-icon { margin-top: 4px; }
.run-main { flex: 1; min-width: 0; }
.run-top { display: flex; align-items: center; gap: 6px; min-height: 22px; }
.run-title { font-size: var(--text-sm); font-weight: 600; color: var(--ui-fg); min-width: 0; flex: 1 1 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.run-note { margin: 2px 0 0; font-size: var(--text-xs); line-height: 1.4; color: var(--ui-fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.task-icon { width: 14px; height: 14px; flex: none; border-radius: 999px; display: grid; place-items: center; font-size: 9px; font-weight: 700; }
.task-icon.done { background: color-mix(in srgb, var(--ui-success) 22%, transparent); color: var(--ui-success); }
.task-icon.running { border: 2px solid var(--ui-primary); border-right-color: transparent; animation: ui-spin 1.2s linear infinite; }
.task-icon.blocked { border: 2px solid var(--ui-warning); }
.task-icon.queued { border: 1.5px dashed var(--ui-fg-faint); }
@keyframes ui-spin { to { transform: rotate(360deg); } }

.mini-prog { display: inline-flex; align-items: center; gap: 5px; height: 19px; padding: 0 6px; border-radius: 999px; font-size: var(--text-2xs); font-weight: 500; color: var(--ui-fg-muted); font-variant-numeric: tabular-nums; background: color-mix(in srgb, var(--ui-primary) 12%, transparent); flex: none; }
.mini-bar { width: 22px; height: 3.5px; border-radius: 999px; background: var(--ui-secondary); overflow: hidden; display: inline-block; }
.mini-bar > i { display: block; height: 100%; border-radius: 999px; background: var(--ui-primary); }
.owner-chip { display: inline-flex; align-items: center; gap: 3px; height: 22px; padding: 0 7px; border-radius: 999px; font-size: var(--text-2xs); font-weight: 500; color: var(--ui-fg-2); background: color-mix(in srgb, var(--ui-secondary) 75%, transparent); white-space: nowrap; }
```

### Expandable Progress Card with Multi-Segment SVG Donut Ring

For `r="7"`, circumference is `C = 2 * Math.PI * 7 ≈ 43.98`. Each segment draws `stroke-dasharray="${len} ${C}"` with `stroke-dashoffset="${-offset}"`. When 100% done, swap the SVG for `<span class="prog-ring full" aria-hidden="true">✓</span>`.

```css
.prog-card { border-radius: var(--r-xl); background: var(--ui-card); border: 1px solid var(--ui-card-border); overflow: hidden; }
.prog-head { all: unset; box-sizing: border-box; width: 100%; display: flex; align-items: center; gap: 9px; padding: 9px 12px; cursor: pointer; font-size: var(--text-sm); color: var(--ui-fg-2); transition: background-color 0.12s ease; }
.prog-head:hover { background: var(--ui-hover); color: var(--ui-fg); }
.prog-title { font-variant-numeric: tabular-nums; white-space: nowrap; }
.prog-title b { font-weight: 600; color: var(--ui-fg); }
.prog-right { margin-left: auto; display: inline-flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 2px 8px; min-width: 0; }
.chev { margin-left: auto; width: 7px; height: 7px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; color: var(--ui-fg-faint); transform: rotate(-45deg); flex: none; transition: transform 0.14s ease; }
.prog-right .chev { margin-left: 2px; transform: rotate(45deg); margin-top: -2px; }
.prog-card.open .prog-right .chev { transform: rotate(-135deg); margin-top: 3px; }
.prog-ring { flex: none; transform: rotate(-90deg); }
.prog-ring .trk { stroke: var(--ui-secondary); }
.prog-ring .seg.done { stroke: var(--ui-success); }
.prog-ring .seg.running { stroke: var(--ui-primary); }
.prog-ring .seg.blocked { stroke: var(--ui-warning); }
.prog-ring.full { transform: none; width: 18px; height: 18px; border-radius: 999px; display: inline-grid; place-items: center; background: color-mix(in srgb, var(--ui-success) 22%, transparent); color: var(--ui-success); font-size: 10px; font-weight: 700; }
.pchip { display: inline-flex; align-items: center; gap: 5px; font-size: var(--text-xs); color: var(--ui-fg-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.pchip > i { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
.pchip.warn { color: var(--ui-warning); font-weight: 500; }
.pchip.bad { color: var(--ui-error); font-weight: 500; }
.pchip.info { color: var(--ui-primary); }
.prog-body { padding: 4px 12px 10px; border-top: 1px solid var(--ui-card-border); }
.done-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.done-list li { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-top: 1px solid color-mix(in srgb, var(--ui-card-border) 55%, transparent); }
.done-list li:first-child { border-top: 0; }
.done-meta { flex: 1; min-width: 0; }
.done-meta b { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-size: 12.5px; font-weight: 500; line-height: 1.4; color: var(--ui-fg); overflow: hidden; overflow-wrap: anywhere; }
.done-meta span { display: block; font-size: 11.5px; color: var(--ui-fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
```

### Collapsible Group Card, Proportional Micro-Bar, Callouts & Alerts

Default expansion smartly (`const open = openMap[id] ?? isUrgent`) and cap long sub-lists (e.g. `slice(0, 8)`) behind an inline `.btn-more` (`+{n} more`) toggle:

```css
.group-card { padding: 10px 12px 12px; border-radius: var(--r-xl); background: var(--ui-card); border: 1px solid var(--ui-card-border); }
.group-card.waiting { border-color: color-mix(in srgb, var(--ui-warning) 40%, var(--ui-card-border)); }
.group-card.stuck { border-color: color-mix(in srgb, var(--ui-error) 35%, var(--ui-card-border)); }
.group-card.done { background: transparent; }
.group-head { all: unset; box-sizing: border-box; width: 100%; display: flex; align-items: center; gap: 8px; min-height: 26px; border-radius: var(--r-md); cursor: pointer; }
.group-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; background: var(--ui-fg-faint); }
.group-dot.running { background: var(--ui-primary); }
.group-dot.waiting { background: var(--ui-warning); }
.group-dot.stuck { background: var(--ui-error); }
.group-dot.done { background: var(--ui-success); }
.group-title { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.group-title b { font-size: var(--text-base); font-weight: 600; color: var(--ui-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.group-title em { font-style: normal; font-size: var(--text-xs); color: var(--ui-fg-muted); white-space: nowrap; }
.group-card.waiting .group-title em { color: var(--ui-warning); }
.group-card.stuck .group-title em { color: var(--ui-error); }
.group-count { display: inline-flex; align-items: center; gap: 6px; font-size: var(--text-xs); color: var(--ui-fg-muted); font-variant-numeric: tabular-nums; flex: none; }
.micro-bar { display: inline-flex; gap: 1px; width: 26px; height: 4px; border-radius: 999px; overflow: hidden; background: var(--ui-secondary); }
.micro-bar i { display: block; height: 100%; } /* set inline style="flex:<count>" */
.micro-bar i.done { background: var(--ui-success); }
.micro-bar i.running { background: var(--ui-primary); }
.micro-bar i.blocked { background: var(--ui-warning); }
.micro-bar i.queued { background: color-mix(in srgb, var(--ui-fg-faint) 45%, transparent); }
.group-card.open .chev { transform: rotate(45deg); margin-top: -4px; }

.callout-btn {
  all: unset; box-sizing: border-box; width: calc(100% - 16px);
  display: flex; align-items: center; gap: 10px; margin: 10px 0 0 16px; padding: 8px 10px;
  border-radius: var(--r-lg); background: color-mix(in srgb, var(--ui-warning) 8%, transparent);
  cursor: pointer; transition: background-color 0.12s ease;
}
.callout-btn:hover { background: color-mix(in srgb, var(--ui-warning) 14%, transparent); }
.callout-btn.issue { background: color-mix(in srgb, var(--ui-error) 6%, transparent); }
.callout-btn.issue:hover { background: color-mix(in srgb, var(--ui-error) 11%, transparent); }

/* Inline status badges, dots & alert banners */
.status-dot { display: inline-block; flex: none; width: 7px; height: 7px; border-radius: 50%; background: transparent; box-shadow: inset 0 0 0 1.5px var(--ui-fg-faint); }
.status-dot.working { background: var(--ui-success); box-shadow: none; }
.badge { display: inline-flex; align-items: center; height: 18px; padding: 0 6px; border-radius: 9px; font-size: var(--text-2xs); font-weight: 500; background: var(--ui-fill); color: var(--ui-fg-muted); }
.badge.working { color: var(--ui-success); }
.badge.paused { color: var(--ui-warning); background: color-mix(in srgb, var(--ui-warning) 14%, transparent); }
.alert-banner { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: var(--r-xl); background: color-mix(in srgb, var(--ui-warning) 10%, var(--ui-card)); border: 1px solid color-mix(in srgb, var(--ui-warning) 45%, var(--ui-card-border)); }
```

## 2. Dense Activity Feed & Searchable Directory Lists

### Activity Feed Rows, Unread Divider, Clamping & Jump-to-Latest Pill

Mark the live feed `aria-live="polite" aria-relevant="additions"` and the unread divider `role="separator"`. Use `margin: 2px -10px 0; padding: 10px` so hover tint aligns text with section headers.

```css
.feed { display: flex; flex-direction: column; }
.feed .msg:not(.msg-system) {
  display: grid; grid-template-columns: 32px minmax(0, 1fr); column-gap: 12px;
  margin: 2px -10px 0; padding: 10px; border-radius: var(--r-lg);
  transition: background-color 0.12s ease;
}
.feed .msg:hover { background: var(--ui-hover); }
.feed .msg.unread { background: color-mix(in srgb, var(--ui-primary) 6%, transparent); }
.msg.target { border-radius: var(--r-md); animation: target-flash 1.8s ease-out; }
@keyframes target-flash {
  from {
    background: color-mix(in srgb, var(--ui-primary) 16%, transparent);
    box-shadow: 0 0 0 6px color-mix(in srgb, var(--ui-primary) 16%, transparent);
  }
}
.msg-av {
  grid-column: 1; grid-row: 1 / span 3; align-self: start;
  width: 28px; height: 28px; margin-top: 1px; border-radius: 999px;
  display: grid; place-items: center;
  /* Set --av inline per actor (e.g. categorical color-mix() tint from tokens-and-theming.md) */
  background: var(--av, var(--ui-fill)); color: rgba(0, 0, 0, 0.72); font-size: var(--text-xs); font-weight: 600;
}
.feed .msg-head, .feed .msg-body, .feed .msg-more { grid-column: 2; }
.msg-head { display: flex; align-items: baseline; gap: 8px; min-height: 20px; line-height: 20px; }
.msg-body { font-size: var(--text-sm); line-height: 1.55; color: var(--ui-fg-2); overflow-wrap: anywhere; }
/* 5-line fade clamp (5 * 1.55em = 7.75em); use max-height: 3em + 58% mask for 2-line previews */
.msg-body.clamped { max-height: 7.75em; overflow: clip; -webkit-mask-image: linear-gradient(to bottom, #000 80%, transparent); mask-image: linear-gradient(to bottom, #000 80%, transparent); }
.msg-body.clamped.open { max-height: none; -webkit-mask-image: none; mask-image: none; }
.feed .msg:has(.msg-more:not(.hidden)) { cursor: pointer; }
.feed .msg-more { justify-self: start; margin-top: 4px; padding: 0; border: 0; background: none; font-size: var(--text-xs); color: var(--ui-fg-muted); }
.feed .msg-more[aria-expanded="false"]:not(:focus-visible) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

.msg.msg-system { display: flex; align-items: baseline; gap: 8px; margin-top: 8px; font-size: var(--text-xs); color: var(--ui-fg-muted); }
.msg.msg-system .sys-text { flex: 1 1 auto; min-width: 0; font-style: italic; overflow-wrap: anywhere; }

.divider { display: flex; align-items: center; gap: 8px; margin: 20px 0 12px; font-size: var(--text-2xs); font-weight: 500; color: color-mix(in srgb, var(--ui-primary) 85%, var(--ui-fg)); }
.divider::after { content: ""; flex: 1; height: 1px; background: color-mix(in srgb, var(--ui-primary) 30%, transparent); }

.jump {
  position: fixed; right: 16px; bottom: 16px; z-index: 9;
  display: inline-flex; align-items: center; gap: 4px;
  height: 28px; padding: 0 12px 0 8px; border-radius: 999px;
  border: 1px solid var(--ui-line); background: var(--ui-card); color: var(--ui-fg);
  font-size: var(--text-xs); font-weight: 500; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.12);
  animation: rise 0.18s ease-out;
}
.jump:hover { background: color-mix(in srgb, var(--ui-card) 92%, var(--ui-fg)); }
```

**Companion feed JS idioms:**
- **Batched clamp measurement (single read/write pass):** Record `.open` flags → batch-add `.clamped` & remove `.open` across all items → batch-read `el.scrollHeight > el.clientHeight + 4` across all items → batch-write final `.open`/`.clamped` and `.msg-more` visibility.
- **Click-anywhere expansion:** Expand on row click only when `!e.target.closest('a, button, input, select, textarea')` and `!String(window.getSelection?.() || '').length`. Keep the real `<button class="msg-more" aria-expanded>` in DOM for keyboard and screen readers.
- **Auto-scroll pinning:** Set `history.scrollRestoration = 'manual'`. Update `state.stick = nearBottom()` (`<= 80px`) only while the feed tab is active (tabs share `window.scrollY`); clear `state.stick = false` when expanding an item, loading history, or jumping to a citation. Attach `new ResizeObserver(keepPinned).observe(feedEl)`. Show `.jump` when `!nearBottom() && document.body.scrollHeight > window.innerHeight * 1.5`.
- **Reflow-restarted target flash:** `el.classList.remove('target'); void el.offsetWidth; el.classList.add('target');`.

### Searchable Directory / Member Rows

For directories (agents, services, team members), use `10px`-radius clickable rows (`grid-template-columns: 50px minmax(0, 1fr); column-gap: 12px; margin: 2px -10px 0; padding: 10px`), a status-badged avatar tile with a `9px` bottom-right cutout (`box-shadow: 0 0 0 2px var(--ui-bg)`), and wrapped metadata pills (`color-mix(in srgb, var(--ui-secondary) 70%, transparent)`). Stamp a lowercase search haystack in `data-hay="..."` on each row so typing in search toggles `row.style.display` and hides empty sections in place, preserving existing DOM nodes.

## 3. Media Reel, Before/After Wipe & Fullscreen Dark Lightbox

### Inline Reel Card with Wipe Compare

Stack the previous frame behind the current frame inside a `16/10` dark stage, clip the foreground via `img.style.clipPath = \`inset(0 \${100 - val}% 0 0)\``, overlay a `2px` white divider at `left: \${val}%` plus an invisible full-stage `<input type="range" class="reel-swipe">` (`cursor: ew-resize`), and drive frame selection with a tick-marked `<input type="range" step="1">`.

**Authenticated `<img>` URLs:** `<img>` tags cannot send `X-Sidecar-Token` headers. Append `?token=${encodeURIComponent(tok)}` from `location.search` to protected binary/image routes.

### Body-Mounted Fullscreen Dark Lightbox (`z-index: 1000`)

Follow the body-mounted dialog mount, capture-phase `Escape`, and resilient focus-restore contract in [components-and-layout.md](components-and-layout.md) so polling keeps the lightbox open. Always render dark (`#0b0c0e` / `#f1f3f4`) so screenshots pop regardless of Hub theme:

```css
.lightbox {
  position: fixed; inset: 0; z-index: 1000;
  background: #0b0c0e; color: #f1f3f4;
  display: flex; flex-direction: column; gap: 8px; padding: 10px 12px 12px;
}
.lb-head { display: flex; align-items: center; gap: 10px; }
.lb-scroll {
  position: relative; flex: 1 1 auto; min-height: 0;
  display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center;
  overflow: hidden; cursor: zoom-in;
}
.lb-scroll img { max-width: 100%; max-height: 100%; object-fit: contain; }
.lb-scroll.zoom { display: grid; place-items: start; overflow: auto; cursor: zoom-out; }
.lb-scroll.zoom img { max-width: none; max-height: none; }
.lb-nav {
  position: absolute; top: 50%; transform: translateY(-50%); z-index: 2;
  width: 32px; height: 48px; border: 0; border-radius: var(--r-md);
  background: rgba(0, 0, 0, 0.55); color: #fff;
}
.lb-strip { display: flex; gap: 6px; overflow-x: auto; padding: 2px; }
.lb-thumb { flex: none; width: 96px; aspect-ratio: 16 / 10; border: 0; padding: 0; border-radius: var(--r-sm); overflow: hidden; opacity: 0.65; }
.lb-thumb.on { opacity: 1; box-shadow: 0 0 0 2px #fff; }
```

**Lightbox-specific JS additions:** Focus the lightbox (`lb.tabIndex = -1; lb.focus({ preventScroll: true })`), handle `ArrowLeft` / `ArrowRight` / `Home` / `End` alongside capture-phase `Escape`, toggle `.zoom` on image click (resetting `.zoom` on frame change), and mark strip thumbnails `role="option"` + `loading="lazy"` inside `role="listbox"` with `scrollIntoView({ block: 'nearest', inline: 'center' })`.

## 4. Playback Scrubber, Pan/Zoom Stage & Raw Code Viewer

### Replay Transport Bar & Filled Range Slider

Pair a two-row `.player` (Row 1: transport `.btn-group` + `.slider` + Live `.pill-btn`; Row 2 `.player-row.sub`: label + `.spacer` + `.segmented` + `.switch`es + `.select.sm`) with a `--pct`-driven slider track. Guard global playback shortcuts (`Space`, arrows) with `if (e.target.matches('input, select, textarea, button, [role="tab"]')) return;`. Size scrollable captions dynamically from document-relative coordinates (`rect.top + window.scrollY`) into `--caption-room` so caption height stays stable while scrolling.

```css
.slider { flex: 1; min-width: 60px; appearance: none; -webkit-appearance: none; height: 24px; background: transparent; cursor: pointer; }
.slider::-webkit-slider-runnable-track {
  height: 3px; border-radius: 999px;
  background: linear-gradient(to right, var(--ui-fg-2) var(--pct, 100%), color-mix(in srgb, var(--ui-fg) 12%, transparent) var(--pct, 100%));
}
.slider::-webkit-slider-thumb {
  -webkit-appearance: none; width: 12px; height: 12px; margin-top: -4.5px;
  border-radius: 50%; background: var(--ui-fg); border: 2px solid var(--ui-bg);
}
.slider::-moz-range-progress { height: 3px; border-radius: 999px; background: var(--ui-fg-2); }
.replay-caption { background: var(--ui-fill); border-radius: var(--r-lg); padding: 10px 12px; }
.replay-caption .msg-body { max-height: max(10em, var(--caption-room, 10em)); overflow: auto; }
@media (max-width: 420px) {
  .player-row.sub .replay-label { flex: 1 0 100%; }
  .player-row.sub .spacer { display: none; }
}
```

### Pan/Zoom Stage & Interactive Detail Card

- **Cursor-anchored zoom:** Before scaling, capture normalized map coords `{ u: (scrollLeft + ax - ox) / scale, v: (scrollTop + ay - oy) / scale }`; after re-layout at `newScale`, set `scrollLeft = ox + u * newScale - ax` and `scrollTop = oy + v * newScale - ay`.
- **Wheel zoom:** Listen for `wheel` with `{ passive: false }` and intercept only when `e.ctrlKey || e.metaKey`, keeping plain wheel scrolling native.
- **Drag-to-pan disambiguation:** Require `Math.hypot(dx, dy) >= 5` before entering `.panning` (`cursor: grabbing; user-select: none`); bind `pointermove`/`pointerup`/`pointercancel` on `window`, and clear a `dragged` flag in `setTimeout(..., 0)` so drag release suppresses underlying clicks.
- **Semantic LOD & keyed DOM reuse:** Switch label detail (`tiny`/`mid`/`full`) by zoomed item radius, reuse keyed DOM children (`dataset.id`) so CSS transforms animate across polls, and suppress transitions on zoom snaps with a double-rAF class toggle.

### Raw File / Code Viewer & Iframe-Safe Clipboard Copy

Left-truncate long file paths so the filename stays legible in narrow panes by wrapping `<span dir="ltr">${esc(path)}</span>` inside `.path`, and set `tabindex="0"` on scrollable `<pre>` blocks:

```css
.raw-meta { display: flex; flex-wrap: nowrap; align-items: baseline; gap: 2px 6px; margin-bottom: 8px; font-size: var(--text-xs); color: var(--ui-fg-muted); }
.raw-meta .path { flex: 0 1 auto; min-width: 0; font-family: var(--ui-mono); font-size: var(--text-2xs); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; direction: rtl; text-align: left; }
.raw-meta .size { flex: none; white-space: nowrap; }
.raw { margin: 0; padding: 12px; background: var(--ui-fill); border-radius: var(--r-lg); font-size: var(--text-xs); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ui-fg-2); tab-size: 2; }
```

**Iframe-safe copy:** `navigator.clipboard.writeText()` can fail under Hub Permissions-Policy; fall back to a fixed `opacity: 0` `<textarea>` + `ta.select()` + `document.execCommand('copy')`, swapping the button label (`Copy` → `Copied` / `Copy failed`) for `1200ms`.
