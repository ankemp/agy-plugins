# Host Theme Tokens, Dark/Light Sync & Hub Typography

Antigravity's `/preload.js` listens for `theme-change` `postMessage` events from the Hub and writes every key in `payload.cssVariables` onto `document.documentElement.style` (`:root`). Alias those host tokens into local variables with standalone light fallbacks, derive interactive and status surfaces via `color-mix()`, and compute `:root[data-theme]` from `--background` luminance.

## 1. Host-Injected CSS Variables (20 Tokens)

AGY injects `--error` (use `--error`, not `--destructive`):

| Category | Host Variable | Fallback (Light) | Role |
|---|---|---|---|
| Surface | `--background` | `#f7f7f8` | Pane canvas |
| Surface | `--card` | `#ffffff` | Cards, popovers, active segment |
| Surface | `--card-foreground` | `var(--foreground)` | Text on `--card` |
| Surface | `--secondary` | `#e6e7e9` | Secondary buttons, progress tracks, chip fills |
| Surface | `--muted` | `#eff0f1` | Muted container surface |
| Text | `--foreground` | `#1d1f21` | Primary text & active tab rule |
| Text | `--secondary-foreground` | `#3d4348` | Secondary & body copy |
| Text | `--muted-foreground` | `#5d676f` | Metadata, labels, timestamps |
| Text | `--placeholder` | `#9da5ab` | Faint text, carets, hollow dots |
| Text | `--code-foreground` | `inherit` | Inline code text |
| Line | `--border` | `rgba(0, 0, 0, 0.08)` | Subtle dividers |
| Line | `--card-border` | `rgba(0, 0, 0, 0.10)` | Card & frame borders |
| Accent | `--primary` | `#007acc` | Focus rings, primary CTA, active progress, "about you" |
| Accent | `--primary-foreground` | `#ffffff` | Text on `--primary` |
| Accent | `--accent` | `color-mix(in srgb, var(--foreground) 6%, transparent)` | Highlighted item fill |
| Accent | `--accent-foreground` | `var(--foreground)` | Text on `--accent` |
| Status | `--error` | `#cb3d3d` | Error / failed / stuck state |
| Focus | `--ring` | `color-mix(in srgb, var(--primary) 70%, transparent)` | Focus-visible outline |
| Font | `--font-family` | `"Google Sans Flex", "Google Sans", system-ui, ...` | UI sans-serif |
| Font | `--editor-font-family` | `"Google Sans Code", ui-monospace, ...` | Monospace |

## 2. Core Token Block & Scales

```css
:root {
  color-scheme: light;
  /* Surfaces */
  --ui-bg: var(--background, #f7f7f8);
  --ui-card: var(--card, #ffffff);
  --ui-card-fg: var(--card-foreground, var(--ui-fg));
  --ui-secondary: var(--secondary, #e6e7e9);
  --ui-muted: var(--muted, #eff0f1);
  /* Text */
  --ui-fg: var(--foreground, #1d1f21);
  --ui-fg-2: var(--secondary-foreground, #3d4348);
  --ui-fg-muted: var(--muted-foreground, #5d676f);
  --ui-fg-faint: var(--placeholder, #9da5ab);
  /* Lines + accents */
  --ui-border: var(--border, rgba(0, 0, 0, 0.08));
  --ui-card-border: var(--card-border, rgba(0, 0, 0, 0.1));
  --ui-primary: var(--primary, #007acc);
  --ui-primary-fg: var(--primary-foreground, #ffffff);
  --ui-accent: var(--accent, color-mix(in srgb, var(--ui-fg) 6%, transparent));
  --ui-accent-fg: var(--accent-foreground, var(--ui-fg));
  --ui-code-fg: var(--code-foreground, inherit);
  --ui-error: var(--error, #cb3d3d);
  /* Fixed status hues (no host tokens exist for success/warning) */
  --ui-success: #63984f;
  --ui-warning: #bca136;
  /* Derived interactive tones */
  --ui-hover: color-mix(in srgb, var(--ui-fg) 5%, transparent);
  --ui-press: color-mix(in srgb, var(--ui-fg) 9%, transparent);
  --ui-ring: var(--ring, color-mix(in srgb, var(--ui-primary) 70%, transparent));
  --ui-line: color-mix(in srgb, var(--ui-fg) 8%, transparent);
  --ui-fill: color-mix(in srgb, var(--ui-fg) 6%, transparent);
  --ui-field: color-mix(in srgb, var(--ui-fg) 4.5%, transparent);
  /* Type scale */
  --ui-font: var(--font-family, "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif);
  --ui-mono: var(--editor-font-family, "Google Sans Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace);
  --text-2xs: 11px;
  --text-xs: 12px;
  --text-sm: 13px;
  --text-base: 14px;
  /* Radii */
  --r-sm: 4px;
  --r-md: 6px;
  --r-lg: 8px;
  --r-xl: 10px;   /* Structured & collapsible cards, directory rows */
  --r-2xl: 12px;  /* Hero/primary cards, media reels, zoomable stages */
  /* Motion */
  --shimmer-ms: 1900ms;
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --ui-success: #7aae66;
  --ui-warning: #cab43e;
  --ui-hover: color-mix(in srgb, var(--ui-fg) 6%, transparent);
  --ui-press: color-mix(in srgb, var(--ui-fg) 11%, transparent);
  --ui-fill: color-mix(in srgb, var(--ui-fg) 8%, transparent);
  --ui-field: color-mix(in srgb, var(--ui-fg) 6.5%, transparent);
}
```

For standalone browser testing outside the Hub, either let `syncScheme()` initialize `data-theme` or scope `@media (prefers-color-scheme: dark)` strictly to `:root:not([data-theme="light"])`.

### Extended Type, Shadow & Z-Index Scales

- **Display / intermediate sizes:** `11.5px` (phase pills, row sub-copy), `12.5px` (summary paragraphs, 2-line titles), `15px` (hero goal title), `18px` (onboarding & detail card title).
- **Elevation shadows:**
  - Active segment: `0 1px 2px rgba(0, 0, 0, 0.08)`
  - Floating pill (`.jump`): `0 4px 14px rgba(0, 0, 0, 0.12)`
  - Toast: `0 4px 16px rgba(0, 0, 0, 0.18)`
  - Modal card: `0 12px 32px rgba(0, 0, 0, 0.28)`
  - Cutout rings (avatar status dot, range thumb): `0 0 0 2px var(--ui-bg)` or `0 0 0 3px var(--ui-card)`
  - Non-shifting inset hairlines (dim chips, hollow dots): `inset 0 0 0 1px var(--ui-line)`, `inset 0 0 0 1.5px var(--ui-fg-faint)`
- **Z-index contract:** `1` invisible `.switch` input · `2–4` in-stage overlays (badges, compare handle, nav arrows) · `9` sticky `.toolbar` & floating `.jump` · `10` sticky `.header` · `45` `.modal` backdrop · `50` `.toast` · `1000` body-mounted fullscreen lightbox.

## 3. Semantic `color-mix()` Recipes

Derive status tints with `color-mix()` so cards, callouts, and badges remain legible across light, dark, and high-contrast Hub themes without separate palettes:

| Tone | Usage | Recipe |
|---|---|---|
| Primary / Info | Unread row tint | `color-mix(in srgb, var(--ui-primary) 6%, transparent)` |
| Primary / Info | Selected cell fill | `color-mix(in srgb, var(--ui-primary) 9%, var(--ui-card))` |
| Primary / Info | Tag / mini progress pill (hover) | `color-mix(in srgb, var(--ui-primary) 12%, transparent)` (`20%`) |
| Primary / Info | Jump target flash & halo | `color-mix(in srgb, var(--ui-primary) 16%, transparent)` |
| Primary / Info | Active dot outer glow | `0 0 0 3px color-mix(in srgb, var(--ui-primary) 20%, transparent)` |
| Primary / Info | `New` divider rule / label | `30% transparent` / `color-mix(in srgb, var(--ui-primary) 85%, var(--ui-fg))` |
| Warning | Subtle card / stall banner fill | `color-mix(in srgb, var(--ui-warning) 6%–10%, var(--ui-card))` |
| Warning | Callout button (hover) / alert / badge | `8%` (`14%`) / `12%` / `14%` `transparent` |
| Warning | Tinted card border | `color-mix(in srgb, var(--ui-warning) 40%–45%, var(--ui-card-border))` |
| Error | Card fill / callout (hover) / alert | `6% var(--ui-card)` / `6%` (`11%`) `transparent` / `12% transparent` |
| Error | Tinted card border | `color-mix(in srgb, var(--ui-error) 35%–45%, var(--ui-card-border))` |
| Success | Completed cell / check circle | `9% var(--ui-card)` / `22% transparent` |
| Neutral | Secondary tag/pill fill | `color-mix(in srgb, var(--ui-secondary) 70%–75%, transparent)` |
| Neutral | Inner card row divider | `color-mix(in srgb, var(--ui-card-border) 55%–75%, transparent)` |
| Neutral | Elevated pill hover (`.jump:hover`) | `color-mix(in srgb, var(--ui-card) 92%, var(--ui-fg))` |
| Categorical | Soft accent avatar/badge tint | `color-mix(in srgb, <accentHex> 22%, var(--ui-card))` |

## 4. Luminance-Based `data-theme` Sync & `<canvas>` Token Probing

The Hub theme can disagree with OS `prefers-color-scheme`. Compute `data-theme` from the resolved color of `--background` and observe `:root`'s `style` attribute for `theme-change` updates. Reserve `:root` inline styles for host theme tokens so layout resizes leave this observer quiet.

```js
function syncScheme() {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
  document.documentElement.appendChild(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  const nums = (c.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) return;
  // "rgb(r, g, b)" is 0–255; "color(srgb r g b)" is 0–1.
  const scale = c.startsWith('color(') ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const theme = lum < 0.5 ? 'dark' : 'light';
  if (document.documentElement.dataset.theme !== theme) {
    document.documentElement.dataset.theme = theme;
  }
}

syncScheme();
new MutationObserver(() => {
  syncScheme();
  // Forward updated tokens to any sandboxed child iframe here.
}).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
```

**Resolving `var()` and `color-mix()` for `<canvas>` drawing:** Mount one hidden `<span>` probe, reset `probe.style.color = ''` before setting each expression, read `getComputedStyle(probe).color`, and verify `!computedFont.includes('var(')` before passing `fontFamily` to `ctx.font`. Remove the probe once after reading all palette colors.

## 5. Hub Typography & `preload.js` Inline Style Overrides

`/preload.js` writes five inline properties onto `document.body.style` (`margin: '0'`, `padding: '0'`, `background: 'var(--background, #fafafa)'`, `color: 'var(--foreground, #333)'`, and `fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'`). Load `Google Sans Flex` and `Google Sans Code` non-blocking in `<head>` and use `!important` on `body`'s `font-family`, `background`, and `color` so Hub typography and standalone fallbacks take precedence:

```html
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" media="print" onload="this.media='all'"
  href="https://fonts.googleapis.com/css2?family=Google+Sans+Flex:ROND,opsz,slnt,wdth,wght@0..100,6..144,-10..0,92..100,100..1000&family=Google+Sans+Code:ital,wght@0,300..800;1,300..800&display=swap">
```

```css
html { background: var(--ui-bg); }
body {
  margin: 0;
  font-family: var(--ui-font) !important;
  font-size: var(--text-base);
  line-height: 1.5;
  color: var(--ui-fg) !important;
  background: var(--ui-bg) !important;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  font-variant-ligatures: no-contextual;
  font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
}
h1, h2, h3, .pane-title, .section-h, .goal-card > b, .group-title b {
  font-variation-settings: "ROND" 20, "slnt" 0, "wdth" 100;
}
code, pre, kbd, samp, .mono, .ts {
  font-family: var(--ui-mono);
  font-variation-settings: normal;
}
```

## 6. Base Utilities, Focus, Selection, Scrollbars & Reduced Motion

```css
* { box-sizing: border-box; }
.hidden { display: none !important; }
.spacer { flex: 1 1 auto; }
button, input, select, textarea { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus { outline: none; }
:focus-visible { outline: 2px solid var(--ui-ring); outline-offset: 1px; }
::selection { background: color-mix(in srgb, var(--ui-primary) 30%, transparent); }

/* Thin scrollbars matching the Hub */
* {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--ui-fg) 22%, transparent) transparent;
}
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--ui-fg) 20%, transparent);
  border: 3px solid transparent;
  background-clip: padding-box;
  border-radius: 10px;
}
::-webkit-scrollbar-track { background: transparent; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
  /* Pair with shimmer reset so masked text stays fully readable instead of freezing at 45% opacity */
  .animate-shimmer-text { -webkit-mask-image: none; mask-image: none; color: var(--ui-fg-muted); }
}
```
