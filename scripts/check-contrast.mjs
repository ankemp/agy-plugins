#!/usr/bin/env node
/**
 * Zero-dependency WCAG 2.1 AA contrast gate for agy-plugins UI surfaces.
 *
 * Audits all three UI surface token systems independently (preserving strict
 * surface separation per DESIGN.md):
 *   1. sidecar         — AUX_PANE sidecars (@agy/sidecar-ui tokens + @agy/sidecar-server presets)
 *   2. review-board    — Review Board SPA (plugins/agy-review-board/ui/src/styles/tokens.css)
 *   3. project-manager — Project Manager MCP App (styles.css fallbacks + preview host vars)
 *
 * Usage:
 *   node scripts/check-contrast.mjs
 *   node scripts/check-contrast.mjs --surface sidecar
 *   node scripts/check-contrast.mjs --surface sidecar --surface review-board
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const TEXT_AA = 4.5;
const ACCENT_AA = 3.0;

// ---------------------------------------------------------------------------
// Color parsing, compositing, and WCAG 2.1 relative luminance
// ---------------------------------------------------------------------------

/**
 * Strip CSS block comments.
 * @param {string} css
 */
function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Extract `--custom-property: value;` declarations from a CSS block body.
 * @param {string} blockBody
 * @returns {Record<string, string>}
 */
function parseDeclarations(blockBody) {
  const vars = {};
  const re = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);/g;
  for (const match of blockBody.matchAll(re)) {
    vars[match[1].trim()] = match[2].trim();
  }
  return vars;
}

/**
 * Scan top-level braced CSS blocks (`prelude { content }`) in source order,
 * stripping block comments first and tracking nested brace depth.
 *
 * @param {string} cssText
 * @returns {Array<{ prelude: string, content: string }>}
 */
function scanTopLevelCssBlocks(cssText) {
  const css = stripCssComments(cssText);
  const blocks = [];
  let i = 0;
  const len = css.length;

  function readBracedBlock(startIndex) {
    let depth = 0;
    let j = startIndex;
    for (; j < len; j++) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') {
        depth--;
        if (depth === 0) {
          return { content: css.slice(startIndex + 1, j), end: j + 1 };
        }
      }
    }
    return { content: css.slice(startIndex + 1), end: len };
  }

  while (i < len) {
    const braceIdx = css.indexOf('{', i);
    if (braceIdx === -1) break;
    const prelude = css.slice(i, braceIdx).trim();
    const { content, end } = readBracedBlock(braceIdx);
    i = end;
    blocks.push({ prelude, content });
  }

  return blocks;
}

/**
 * Extract custom property blocks from a CSS stylesheet by selector context.
 * Supports `:root`, `:root[data-theme="dark"]`, and `@media (prefers-color-scheme: dark)`.
 *
 * @param {string} cssText
 */
export function parseCssTokenBlocks(cssText) {
  const blocks = {
    root: {},
    darkAttr: {},
    darkMedia: {},
  };

  for (const { prelude, content } of scanTopLevelCssBlocks(cssText)) {
    if (/^@media\b/i.test(prelude) && /prefers-color-scheme\s*:\s*dark/i.test(prelude)) {
      const innerBrace = content.indexOf('{');
      if (innerBrace !== -1) {
        const innerClose = content.lastIndexOf('}');
        const innerBody = content.slice(innerBrace + 1, innerClose === -1 ? undefined : innerClose);
        Object.assign(blocks.darkMedia, parseDeclarations(innerBody));
      }
    } else if (/^:root\[data-theme=["']dark["']\]$/.test(prelude)) {
      Object.assign(blocks.darkAttr, parseDeclarations(content));
    } else if (/^:root$/.test(prelude)) {
      Object.assign(blocks.root, parseDeclarations(content));
    }
  }

  return blocks;
}

/**
 * Parse standard CSS `property: value;` declarations from a rule body.
 * @param {string} blockBody
 * @returns {Record<string, string>}
 */
function parseStyleDeclarations(blockBody) {
  const decls = {};
  const re = /([a-zA-Z-]+)\s*:\s*([^;{}]+);/g;
  for (const match of blockBody.matchAll(re)) {
    const prop = match[1].trim().toLowerCase();
    const value = match[2]
      .trim()
      .replace(/\s*!important\s*$/i, '')
      .trim();
    decls[prop] = value;
  }
  return decls;
}

/**
 * Extract top-level CSS rule declarations keyed by normalized selector.
 * Skips `@` at-rules (`@media`, `@keyframes`, etc.) and merges repeated selectors in source order.
 *
 * @param {string} cssText
 * @returns {Map<string, Record<string, string>>}
 */
export function parseCssRules(cssText) {
  const rules = new Map();

  for (const { prelude, content } of scanTopLevelCssBlocks(cssText)) {
    if (!prelude || prelude.startsWith('@')) continue;

    const decls = parseStyleDeclarations(content);
    for (const rawSelector of prelude.split(',')) {
      const selector = rawSelector.trim().replace(/\s+/g, ' ');
      if (!selector) continue;
      const existing = rules.get(selector) ?? {};
      rules.set(selector, { ...existing, ...decls });
    }
  }

  return rules;
}

/**
 * Resolve a required CSS property from a parsed stylesheet rule map.
 * @param {Map<string, Record<string, string>>} rules
 * @param {string} selector
 * @param {string[]} props
 * @param {string} sourceFile
 * @returns {string}
 */
function requireRuleProp(rules, selector, props, sourceFile) {
  const decls = rules.get(selector);
  if (!decls) {
    throw new Error(`Expected CSS rule "${selector}" not found in ${sourceFile}`);
  }
  for (const prop of props) {
    if (decls[prop]) return decls[prop];
  }
  throw new Error(
    `Expected property (${props.join(' or ')}) not found on "${selector}" in ${sourceFile}`,
  );
}

/**
 * Split a comma-separated argument list at top-level parentheses.
 * @param {string} str
 * @returns {string[]}
 */
function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(str.slice(start).trim());
  return parts;
}

/**
 * Parse a color expression (hex, rgb/rgba, transparent, var(), color-mix(in srgb, ...))
 * into normalized RGBA `{ r, g, b, a }` with channels in [0, 255] and alpha in [0, 1].
 *
 * @param {string} rawExpr
 * @param {Record<string, string>} vars
 * @param {number} [depth=0]
 * @returns {{ r: number, g: number, b: number, a: number }}
 */
export function resolveColor(rawExpr, vars, depth = 0) {
  if (depth > 20) {
    throw new Error(`Circular CSS variable reference while resolving "${rawExpr}"`);
  }
  const expr = rawExpr.trim();

  if (expr === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 };
  }

  // var(--name) or var(--name, fallback)
  if (expr.startsWith('var(') && expr.endsWith(')')) {
    const inner = expr.slice(4, -1).trim();
    const parts = splitTopLevelCommas(inner);
    const varName = parts[0];
    const fallback = parts.length > 1 ? parts.slice(1).join(', ').trim() : undefined;
    const bound = vars[varName];
    if (bound !== undefined && bound !== 'inherit') {
      return resolveColor(bound, vars, depth + 1);
    }
    if (fallback !== undefined) {
      return resolveColor(fallback, vars, depth + 1);
    }
    throw new Error(`Unresolved CSS variable "${varName}"`);
  }

  // color-mix(in srgb, <color1> [<p1>%], <color2> [<p2>%])
  if (expr.startsWith('color-mix(') && expr.endsWith(')')) {
    const inner = expr.slice('color-mix('.length, -1).trim();
    const args = splitTopLevelCommas(inner);
    if (args.length !== 3 || !/^in\s+srgb$/i.test(args[0])) {
      throw new Error(`Unsupported color-mix expression: "${expr}"`);
    }
    const parseMixArg = (arg) => {
      const pctMatch = arg.match(/^(.*?)\s+(\d+(?:\.\d+)?)%$/);
      if (pctMatch) {
        return { color: resolveColor(pctMatch[1], vars, depth + 1), pct: Number(pctMatch[2]) };
      }
      const leadingPctMatch = arg.match(/^(\d+(?:\.\d+)?)%\s+(.*)$/);
      if (leadingPctMatch) {
        return {
          color: resolveColor(leadingPctMatch[2], vars, depth + 1),
          pct: Number(leadingPctMatch[1]),
        };
      }
      return { color: resolveColor(arg, vars, depth + 1), pct: null };
    };

    const a1 = parseMixArg(args[1]);
    const a2 = parseMixArg(args[2]);
    let p1 = a1.pct;
    let p2 = a2.pct;
    if (p1 === null && p2 === null) {
      p1 = 50;
      p2 = 50;
    } else if (p1 === null) {
      p1 = 100 - p2;
    } else if (p2 === null) {
      p2 = 100 - p1;
    }

    const sum = p1 + p2;
    let alphaMultiplier = 1;
    if (sum === 0) {
      return { r: 0, g: 0, b: 0, a: 0 };
    }
    if (sum < 100) {
      alphaMultiplier = sum / 100;
    }
    const w1 = p1 / sum;
    const w2 = p2 / sum;

    // CSS Color 5 premultiplied sRGB interpolation
    const outAlpha = (a1.color.a * w1 + a2.color.a * w2) * alphaMultiplier;
    if (outAlpha === 0) {
      return { r: 0, g: 0, b: 0, a: 0 };
    }
    const premulNorm = a1.color.a * w1 + a2.color.a * w2;
    return {
      r: (a1.color.r * a1.color.a * w1 + a2.color.r * a2.color.a * w2) / premulNorm,
      g: (a1.color.g * a1.color.a * w1 + a2.color.g * a2.color.a * w2) / premulNorm,
      b: (a1.color.b * a1.color.a * w1 + a2.color.b * a2.color.a * w2) / premulNorm,
      a: outAlpha,
    };
  }

  // Hex: #rgb, #rrggbb, #rrggbbaa
  if (expr.startsWith('#')) {
    const hex = expr.slice(1);
    if (hex.length === 3) {
      return {
        r: Number.parseInt(hex[0] + hex[0], 16),
        g: Number.parseInt(hex[1] + hex[1], 16),
        b: Number.parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (hex.length === 6) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (hex.length === 8) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: Number.parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
  }

  // rgb() / rgba()
  const rgbMatch = expr.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d*(?:\.\d+)?))?\s*\)$/i,
  );
  if (rgbMatch) {
    return {
      r: Number(rgbMatch[1]),
      g: Number(rgbMatch[2]),
      b: Number(rgbMatch[3]),
      a: rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1,
    };
  }

  throw new Error(`Unsupported color format: "${expr}"`);
}

/**
 * Alpha-composite `fg` over opaque `bg` (Porter-Duff source-over).
 * @param {{ r: number, g: number, b: number, a: number }} fg
 * @param {{ r: number, g: number, b: number, a: number }} bg
 */
export function compositeOver(fg, bg) {
  if (fg.a >= 1) return { r: fg.r, g: fg.g, b: fg.b, a: 1 };
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

/**
 * WCAG 2.1 relative luminance for an opaque sRGB color.
 * @param {{ r: number, g: number, b: number }} c
 */
export function relativeLuminance(c) {
  const linear = (channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b);
}

/**
 * WCAG 2.1 contrast ratio between two opaque sRGB colors.
 * @param {{ r: number, g: number, b: number }} fg
 * @param {{ r: number, g: number, b: number }} bg
 */
export function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// ---------------------------------------------------------------------------
// Surface audit definitions (strictly separated per DESIGN.md)
// ---------------------------------------------------------------------------

/**
 * Evaluate a list of token or component pairs against a resolved variable map.
 * Supports either a single `bg` expression or an ordered bottom-to-top `bgStack`
 * of background layers composited sequentially over `baseBgToken`.
 *
 * @param {object} config
 * @param {string} config.surface
 * @param {string} config.theme
 * @param {string} config.sourceFile
 * @param {Record<string, string>} config.vars
 * @param {string} config.baseBgToken
 * @param {Array<{ fg: string, bg?: string, bgStack?: string[], minRatio: number, label?: string }>} config.pairs
 */
export function evaluatePairs({ surface, theme, sourceFile, vars, baseBgToken, pairs }) {
  const baseBg = resolveColor(vars[baseBgToken], vars);
  if (baseBg.a < 1) {
    throw new Error(`Base background ${baseBgToken} in ${surface}/${theme} must be opaque`);
  }

  const resolveExpr = (expr) =>
    expr.startsWith('--') ? resolveColor(`var(${expr})`, vars) : resolveColor(expr, vars);

  return pairs.map(({ fg, bg, bgStack, minRatio, label }) => {
    const layers = bgStack && bgStack.length > 0 ? bgStack : [bg];
    let bgOpaque = baseBg;
    for (const layer of layers) {
      const layerColor = resolveExpr(layer);
      bgOpaque = compositeOver(layerColor, bgOpaque);
    }
    const fgRaw = resolveExpr(fg);
    const fgOpaque = compositeOver(fgRaw, bgOpaque);
    const ratio = contrastRatio(fgOpaque, bgOpaque);
    const bgLabel = layers.join(' -> ');

    return {
      surface,
      theme,
      sourceFile,
      fg,
      bg: bg ?? bgLabel,
      bgStack: layers,
      label: label ?? `${fg} on ${bgLabel}`,
      ratio,
      minRatio,
      pass: ratio >= minRatio,
    };
  });
}

/**
 * Extract multi-layer component contrast pairs from a plugin stylesheet.
 * Supports same-file selectors, cross-file `{ file, selector }` references for
 * both `fgSelector` and `bgSelectors`, and `{ token }` references in `bgSelectors`.
 * @param {string} sourceFile
 * @param {Array<{
 *   label: string,
 *   fgSelector: string | { file: string, selector: string },
 *   bgSelectors: Array<string | { token: string } | { file: string, selector: string }>,
 *   minRatio: number,
 * }>} specs
 */
function extractSidecarComponentPairs(sourceFile, specs) {
  const rulesByFile = new Map();
  const getRules = (relFile) => {
    let parsed = rulesByFile.get(relFile);
    if (!parsed) {
      const cssText = fs.readFileSync(path.join(REPO_ROOT, relFile), 'utf8');
      parsed = parseCssRules(cssText);
      rulesByFile.set(relFile, parsed);
    }
    return parsed;
  };
  const rules = getRules(sourceFile);

  return specs.map(({ label, fgSelector, bgSelectors, minRatio }) => {
    const fg =
      typeof fgSelector === 'string'
        ? requireRuleProp(rules, fgSelector, ['color'], sourceFile)
        : requireRuleProp(
            getRules(fgSelector.file),
            fgSelector.selector,
            ['color'],
            fgSelector.file,
          );
    const bgStack = bgSelectors.map((entry) => {
      if (typeof entry === 'string') {
        return requireRuleProp(rules, entry, ['background', 'background-color'], sourceFile);
      }
      if ('selector' in entry && entry.file) {
        return requireRuleProp(
          getRules(entry.file),
          entry.selector,
          ['background', 'background-color'],
          entry.file,
        );
      }
      return entry.token;
    });
    return {
      fg,
      bgStack,
      minRatio,
      label,
    };
  });
}

async function auditSidecarSurface() {
  const tokensRel = 'packages/sidecar-ui/src/tokens.css';
  const serverRel = 'packages/sidecar-server/src/index.mjs';
  const todoStylesRel = 'plugins/agy-todo/sidecars/panel/public/styles.css';
  const launcherStylesRel = 'plugins/agy-review-board/sidecars/review/launcher/launcher.css';
  const tokensCss = fs.readFileSync(path.join(REPO_ROOT, tokensRel), 'utf8');
  const blocks = parseCssTokenBlocks(tokensCss);

  const { DEFAULT_THEME_PRESETS } = await import(
    pathToFileURL(path.join(REPO_ROOT, serverRel)).href
  );

  const sidecarBasePairs = [
    // Body, secondary, muted, and faint text across core surfaces
    { fg: '--ui-fg', bg: '--ui-bg', minRatio: TEXT_AA },
    { fg: '--ui-fg', bg: '--ui-card', minRatio: TEXT_AA },
    { fg: '--ui-fg', bg: '--ui-muted', minRatio: TEXT_AA },
    { fg: '--ui-fg', bg: '--ui-secondary', minRatio: TEXT_AA },
    { fg: '--ui-card-fg', bg: '--ui-card', minRatio: TEXT_AA },
    { fg: '--ui-secondary-fg', bg: '--ui-secondary', minRatio: TEXT_AA },
    { fg: '--ui-fg-2', bg: '--ui-bg', minRatio: TEXT_AA },
    { fg: '--ui-fg-2', bg: '--ui-card', minRatio: TEXT_AA },
    { fg: '--ui-fg-2', bg: '--ui-muted', minRatio: TEXT_AA },
    { fg: '--ui-fg-2', bg: '--ui-secondary', minRatio: TEXT_AA },
    { fg: '--ui-fg-muted', bg: '--ui-bg', minRatio: TEXT_AA },
    { fg: '--ui-fg-muted', bg: '--ui-card', minRatio: TEXT_AA },
    { fg: '--ui-fg-muted', bg: '--ui-muted', minRatio: TEXT_AA },
    { fg: '--ui-fg-muted', bg: '--ui-secondary', minRatio: TEXT_AA },
    { fg: '--ui-fg-faint', bg: '--ui-bg', minRatio: TEXT_AA },
    { fg: '--ui-fg-faint', bg: '--ui-card', minRatio: TEXT_AA },
    { fg: '--ui-fg-faint', bg: '--ui-muted', minRatio: TEXT_AA },
    { fg: '--ui-fg-faint', bg: '--ui-secondary', minRatio: TEXT_AA },
    // Derived interactive surfaces (color-mix compositing)
    { fg: '--ui-accent-fg', bg: '--ui-accent', minRatio: TEXT_AA },
    { fg: '--ui-fg', bg: '--ui-hover', minRatio: TEXT_AA },
    { fg: '--ui-fg', bg: '--ui-press', minRatio: TEXT_AA },
    { fg: '--ui-fg', bg: '--ui-fill', minRatio: TEXT_AA },
    { fg: '--ui-fg', bg: '--ui-field', minRatio: TEXT_AA },
    // Primary button (default, hover, and active color-mix states)
    { fg: '--ui-primary-fg', bg: '--ui-primary', minRatio: TEXT_AA },
    {
      fg: '--ui-primary-fg',
      bg: 'color-mix(in srgb, var(--ui-primary) 90%, #000 10%)',
      minRatio: TEXT_AA,
      label: '--ui-primary-fg on primary hover (90% mix)',
    },
    {
      fg: '--ui-primary-fg',
      bg: 'color-mix(in srgb, var(--ui-primary) 82%, #000 18%)',
      minRatio: TEXT_AA,
      label: '--ui-primary-fg on primary active (82% mix)',
    },
    // Non-text accents and status hues (>= 3.0:1)
    { fg: '--ui-primary', bg: '--ui-bg', minRatio: ACCENT_AA },
    { fg: '--ui-primary', bg: '--ui-card', minRatio: ACCENT_AA },
    { fg: '--ui-error', bg: '--ui-bg', minRatio: ACCENT_AA },
    { fg: '--ui-error', bg: '--ui-card', minRatio: ACCENT_AA },
    { fg: '--ui-success', bg: '--ui-bg', minRatio: ACCENT_AA },
    { fg: '--ui-success', bg: '--ui-card', minRatio: ACCENT_AA },
    { fg: '--ui-warning', bg: '--ui-bg', minRatio: ACCENT_AA },
    { fg: '--ui-warning', bg: '--ui-card', minRatio: ACCENT_AA },
  ];

  const todoComponentPairs = extractSidecarComponentPairs(todoStylesRel, [
    {
      label: '.live-text (over .app-header)',
      fgSelector: '.live-text',
      bgSelectors: ['.app-header', '.live-text'],
      minRatio: TEXT_AA,
    },
    {
      label: '.live.stale (over .app-header)',
      fgSelector: '.live.stale',
      bgSelectors: ['.app-header'],
      minRatio: TEXT_AA,
    },
    {
      label: '.link-anchor:hover (over .link-pill:hover)',
      fgSelector: '.link-anchor:hover',
      bgSelectors: [{ token: '--ui-bg' }, '.link-pill:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.link-anchor:hover (over .link-pill)',
      fgSelector: '.link-anchor:hover',
      bgSelectors: [{ token: '--ui-bg' }, '.link-pill'],
      minRatio: TEXT_AA,
    },
    {
      label: '.link-remove-btn:hover (over .link-pill:hover)',
      fgSelector: '.link-remove-btn:hover',
      bgSelectors: [{ token: '--ui-bg' }, '.link-pill:hover', '.link-remove-btn:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.todo-delete-btn:hover (over .todo-item:hover)',
      fgSelector: '.todo-delete-btn:hover',
      bgSelectors: [{ token: '--ui-bg' }, '.todo-item:hover', '.todo-delete-btn:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.file-delete-btn:hover (over .file-row:hover)',
      fgSelector: '.file-delete-btn:hover',
      bgSelectors: [{ token: '--ui-bg' }, '.file-row:hover', '.file-delete-btn:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.file-name:hover (over .file-row:hover)',
      fgSelector: '.file-name:hover',
      bgSelectors: [{ token: '--ui-bg' }, '.file-row:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.file-name:hover (over --ui-bg)',
      fgSelector: '.file-name:hover',
      bgSelectors: [{ token: '--ui-bg' }],
      minRatio: TEXT_AA,
    },
    {
      label: '.notes-editor .cm-md-link (over --ui-bg)',
      fgSelector: '.notes-editor .cm-md-link',
      bgSelectors: [{ token: '--ui-bg' }],
      minRatio: TEXT_AA,
    },
    {
      label: '.kanban-modal-delete-btn (over .kanban-modal)',
      fgSelector: '.kanban-modal-delete-btn',
      bgSelectors: ['.kanban-modal'],
      minRatio: TEXT_AA,
    },
    {
      label: '.kanban-modal-delete-btn:not(:disabled):hover (over .kanban-modal)',
      fgSelector: '.kanban-modal-delete-btn:not(:disabled):hover',
      bgSelectors: ['.kanban-modal', '.kanban-modal-delete-btn:not(:disabled):hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.kanban-lane-role (over .kanban-lane)',
      fgSelector: '.kanban-lane-role',
      bgSelectors: ['.kanban-lane', '.kanban-lane-role'],
      minRatio: TEXT_AA,
    },
    {
      label: '.kanban-jump-pill.is-active (over --ui-bg)',
      fgSelector: '.kanban-jump-pill.is-active',
      bgSelectors: [{ token: '--ui-bg' }, '.kanban-jump-pill.is-active'],
      minRatio: TEXT_AA,
    },
    {
      label: '.btn-secondary:not(:disabled):hover (over --ui-bg)',
      fgSelector: '.btn-secondary',
      bgSelectors: [{ token: '--ui-bg' }, '.btn-secondary:not(:disabled):hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.error-icon-wrap (over .error-card)',
      fgSelector: '.error-icon-wrap',
      bgSelectors: ['.error-card', '.error-icon-wrap'],
      minRatio: ACCENT_AA,
    },
  ]);

  const launcherComponentPairs = extractSidecarComponentPairs(launcherStylesRel, [
    {
      label: '.pill-primary (over .status-card)',
      fgSelector: '.pill-primary',
      bgSelectors: ['.status-card', '.pill-primary'],
      minRatio: TEXT_AA,
    },
    {
      label: '.pill-warning (over .status-card)',
      fgSelector: '.pill-warning',
      bgSelectors: ['.status-card', '.pill-warning'],
      minRatio: TEXT_AA,
    },
    {
      label: '.branch-pill (over .status-card)',
      fgSelector: '.branch-pill',
      bgSelectors: ['.status-card', '.branch-pill'],
      minRatio: TEXT_AA,
    },
    {
      label: '#error-banner .callout-error .callout-text (over --ui-bg)',
      fgSelector: '.callout-text',
      bgSelectors: [{ token: '--ui-bg' }, '.callout-error'],
      minRatio: TEXT_AA,
    },
    {
      label: '#error-banner .callout-error .ghost-btn (over .callout-error)',
      fgSelector: '.ghost-btn',
      bgSelectors: [{ token: '--ui-bg' }, '.callout-error', '.ghost-btn'],
      minRatio: TEXT_AA,
    },
    {
      label: '.btn-primary:not(:disabled):hover (over --ui-bg)',
      fgSelector: '.btn-primary',
      bgSelectors: [{ token: '--ui-bg' }, '.btn-primary:not(:disabled):hover'],
      minRatio: TEXT_AA,
    },
  ]);

  const themeContexts = [
    {
      theme: 'light (fallback)',
      baseSourceFile: tokensRel,
      vars: { ...blocks.root },
    },
    {
      theme: 'dark (media fallback)',
      baseSourceFile: tokensRel,
      vars: { ...blocks.root, ...blocks.darkMedia },
    },
    {
      theme: 'light (host preset)',
      baseSourceFile: `${serverRel} + ${tokensRel}`,
      vars: { ...blocks.root, ...DEFAULT_THEME_PRESETS.light },
    },
    {
      theme: 'dark (host preset)',
      baseSourceFile: `${serverRel} + ${tokensRel}`,
      vars: { ...blocks.root, ...blocks.darkAttr, ...DEFAULT_THEME_PRESETS.dark },
    },
  ];

  const results = [];
  for (const { theme, baseSourceFile, vars } of themeContexts) {
    results.push(
      ...evaluatePairs({
        surface: 'sidecar',
        theme,
        sourceFile: baseSourceFile,
        vars,
        baseBgToken: '--ui-bg',
        pairs: sidecarBasePairs,
      }),
      ...evaluatePairs({
        surface: 'sidecar',
        theme,
        sourceFile: todoStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: todoComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'sidecar',
        theme,
        sourceFile: launcherStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: launcherComponentPairs,
      }),
    );
  }

  return results;
}

/**
 * Parse a CSS `opacity` value (unitless number or percentage) into [0, 1].
 * Returns `null` if the value cannot be parsed as a static number.
 * @param {string} rawOpacity
 * @returns {number | null}
 */
function parseOpacityValue(rawOpacity) {
  const trimmed = rawOpacity.trim();
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1).trim());
    return Number.isFinite(pct) ? pct / 100 : null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

/**
 * Verify that state container selectors in a stylesheet do not declare `opacity < 1`,
 * which dims child text, badges, and interactive controls below WCAG 2.1 AA.
 * @param {string} sourceFile
 * @param {string[]} containerClasses
 */
function assertNoContainerOpacity(sourceFile, containerClasses) {
  const cssText = fs.readFileSync(path.join(REPO_ROOT, sourceFile), 'utf8');
  const rules = parseCssRules(cssText);

  for (const [selector, decls] of rules.entries()) {
    if (decls.opacity === undefined) continue;
    const subject = selector.split(/[\s>+~]+/).at(-1) ?? '';
    const matchedClass = containerClasses.find((cls) => {
      const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`${escaped}(?=$|[^a-zA-Z0-9_-])`).test(subject);
    });
    if (!matchedClass) continue;

    const parsed = parseOpacityValue(decls.opacity);
    if (parsed === null || parsed < 1) {
      throw new Error(
        `State container "${selector}" in ${sourceFile} must not set opacity below 1 (found "opacity: ${decls.opacity}")`,
      );
    }
  }
}

function auditReviewBoardSurface() {
  const tokensRel = 'plugins/agy-review-board/ui/src/styles/tokens.css';
  const topBarStylesRel = 'plugins/agy-review-board/ui/src/components/TopBar.module.css';
  const imageDiffStylesRel =
    'plugins/agy-review-board/ui/src/components/ImageDiffViewer.module.css';
  const commentPrimitivesStylesRel =
    'plugins/agy-review-board/ui/src/components/commentPrimitives.module.css';
  const diffWorkspaceStylesRel =
    'plugins/agy-review-board/ui/src/components/DiffWorkspace.module.css';
  const scopeSidebarStylesRel =
    'plugins/agy-review-board/ui/src/components/ScopeSidebar.module.css';
  const statusBadgeStylesRel = 'plugins/agy-review-board/ui/src/components/statusBadge.module.css';
  const commentStepperStylesRel =
    'plugins/agy-review-board/ui/src/components/CommentStepper.module.css';
  const controlsStylesRel = 'plugins/agy-review-board/ui/src/components/controls.module.css';
  const settingsPopoverStylesRel =
    'plugins/agy-review-board/ui/src/components/SettingsPopover.module.css';
  const sendReviewModalStylesRel =
    'plugins/agy-review-board/ui/src/components/SendReviewModal.module.css';
  const tokensCss = fs.readFileSync(path.join(REPO_ROOT, tokensRel), 'utf8');
  const blocks = parseCssTokenBlocks(tokensCss);

  assertNoContainerOpacity(commentPrimitivesStylesRel, ['.commentResolved', '.commentDismissed']);
  assertNoContainerOpacity(scopeSidebarStylesRel, ['.fileRowViewed']);
  assertNoContainerOpacity(commentStepperStylesRel, ['.scopeCount']);

  const surfaces = ['--ui-bg', '--ui-surface', '--ui-surface-alt', '--ui-surface-elevated'];
  const softBadgeSurfaces = ['--ui-bg', '--ui-surface', '--ui-surface-alt'];
  const textTokens = ['--ui-fg', '--ui-fg-2', '--ui-fg-muted', '--ui-fg-faint'];
  const accentTokens = [
    '--ui-primary',
    '--ui-success',
    '--ui-danger',
    '--ui-warning',
    '--ui-purple',
  ];

  const pairs = [];
  for (const fg of textTokens) {
    for (const bg of surfaces) {
      pairs.push({ fg, bg, minRatio: TEXT_AA });
    }
  }
  // Primary CTA default and hover
  pairs.push({ fg: '--ui-primary-fg', bg: '--ui-primary', minRatio: TEXT_AA });
  pairs.push({ fg: '--ui-primary-fg', bg: '--ui-primary-hover', minRatio: TEXT_AA });
  // Interactive overlays (rgba compositing)
  pairs.push({ fg: '--ui-fg', bg: '--ui-hover', minRatio: TEXT_AA });
  pairs.push({ fg: '--ui-fg', bg: '--ui-press', minRatio: TEXT_AA });
  pairs.push({ fg: '--ui-fg', bg: '--ui-fill', minRatio: TEXT_AA });
  // Focus ring (rgba compositing) over all surfaces
  for (const bg of surfaces) {
    pairs.push({ fg: '--ui-ring', bg, minRatio: ACCENT_AA });
  }
  // Status & semantic accents over primary surfaces and soft tinted badges
  for (const accent of accentTokens) {
    pairs.push({ fg: accent, bg: '--ui-bg', minRatio: ACCENT_AA });
    pairs.push({ fg: accent, bg: '--ui-surface', minRatio: ACCENT_AA });
    for (const surface of softBadgeSurfaces) {
      pairs.push({
        fg: accent,
        bgStack: [surface, `${accent}-soft`],
        minRatio: TEXT_AA,
      });
    }
  }

  const topBarComponentPairs = extractSidecarComponentPairs(topBarStylesRel, [
    {
      label: '.countBadge (over --ui-primary)',
      fgSelector: '.countBadge',
      bgSelectors: [{ token: '--ui-primary' }, '.countBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.countBadge (over --ui-primary-hover)',
      fgSelector: '.countBadge',
      bgSelectors: [{ token: '--ui-primary-hover' }, '.countBadge'],
      minRatio: TEXT_AA,
    },
  ]);

  const imageDiffComponentPairs = extractSidecarComponentPairs(imageDiffStylesRel, [
    {
      label: '.paneMeta (over .paneHeaderBefore)',
      fgSelector: '.paneMeta',
      bgSelectors: ['.pane', '.paneHeaderBefore'],
      minRatio: TEXT_AA,
    },
    {
      label: '.paneMeta (over .paneHeaderAfter)',
      fgSelector: '.paneMeta',
      bgSelectors: ['.pane', '.paneHeaderAfter'],
      minRatio: TEXT_AA,
    },
  ]);

  const commentPrimitivesComponentPairs = extractSidecarComponentPairs(commentPrimitivesStylesRel, [
    {
      label: '.proposedBadge (over .commentProposed)',
      fgSelector: '.proposedBadge',
      bgSelectors: [{ token: '--ui-surface' }, '.commentProposed', '.proposedBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.agentResolvedBadge (over .commentProposed)',
      fgSelector: '.agentResolvedBadge',
      bgSelectors: [{ token: '--ui-surface' }, '.commentProposed', '.agentResolvedBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.categoryBadge (over .commentProposed)',
      fgSelector: '.categoryBadge',
      bgSelectors: [{ token: '--ui-surface' }, '.commentProposed', '.categoryBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.severityCritical (over .commentProposed)',
      fgSelector: '.severityCritical',
      bgSelectors: [{ token: '--ui-surface' }, '.commentProposed', '.severityCritical'],
      minRatio: TEXT_AA,
    },
    {
      label: '.severityWarning (over .commentProposed)',
      fgSelector: '.severityWarning',
      bgSelectors: [{ token: '--ui-surface' }, '.commentProposed', '.severityWarning'],
      minRatio: TEXT_AA,
    },
    {
      label: '.severitySuggestion (over .commentProposed)',
      fgSelector: '.severitySuggestion',
      bgSelectors: [{ token: '--ui-surface' }, '.commentProposed', '.severitySuggestion'],
      minRatio: TEXT_AA,
    },
    {
      label: '.actionBtnDanger:hover (over .commentProposed)',
      fgSelector: '.actionBtnDanger:hover:not(:disabled)',
      bgSelectors: [
        { token: '--ui-surface' },
        '.commentProposed',
        '.actionBtnDanger:hover:not(:disabled)',
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .commentBody (over .commentResolved)',
      fgSelector: '.commentResolved .commentBody',
      bgSelectors: ['.commentResolved'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .replyBody (over .replyItem)',
      fgSelector: '.commentResolved .replyBody',
      bgSelectors: ['.commentResolved', '.replyItem'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .commentMetaLeft (over .commentResolved)',
      fgSelector: '.commentMetaLeft',
      bgSelectors: ['.commentResolved'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .actionBtn (over .commentResolved)',
      fgSelector: '.actionBtn',
      bgSelectors: ['.commentResolved'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .actionBtnDanger (over .commentResolved)',
      fgSelector: '.actionBtnDanger',
      bgSelectors: ['.commentResolved'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .sourceBadge (over .commentResolved)',
      fgSelector: '.sourceBadge',
      bgSelectors: ['.commentResolved', '.sourceBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .categoryBadge (over .commentResolved)',
      fgSelector: '.categoryBadge',
      bgSelectors: ['.commentResolved', '.categoryBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .agentResolvedBadge (over .commentResolved)',
      fgSelector: '.agentResolvedBadge',
      bgSelectors: ['.commentResolved', '.agentResolvedBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .severityCritical (over .commentResolved)',
      fgSelector: '.severityCritical',
      bgSelectors: ['.commentResolved', '.severityCritical'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .severityWarning (over .commentResolved)',
      fgSelector: '.severityWarning',
      bgSelectors: ['.commentResolved', '.severityWarning'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .severitySuggestion (over .commentResolved)',
      fgSelector: '.severitySuggestion',
      bgSelectors: ['.commentResolved', '.severitySuggestion'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentResolved .severityNote (over .commentResolved)',
      fgSelector: '.severityNote',
      bgSelectors: ['.commentResolved', '.severityNote'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentDismissed .commentBody (over .commentDismissed)',
      fgSelector: '.commentDismissed .commentBody',
      bgSelectors: ['.commentDismissed'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentDismissed .dismissedBadge (over .commentDismissed)',
      fgSelector: '.dismissedBadge',
      bgSelectors: ['.commentDismissed', '.dismissedBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentDismissed .commentMetaLeft (over .commentDismissed)',
      fgSelector: '.commentMetaLeft',
      bgSelectors: ['.commentDismissed'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentDismissed .actionBtn (over .commentDismissed)',
      fgSelector: '.actionBtn',
      bgSelectors: ['.commentDismissed'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentDismissed .actionBtnDanger (over .commentDismissed)',
      fgSelector: '.actionBtnDanger',
      bgSelectors: ['.commentDismissed'],
      minRatio: TEXT_AA,
    },
  ]);

  const diffWorkspaceComponentPairs = extractSidecarComponentPairs(diffWorkspaceStylesRel, [
    {
      label: '.pillWarning (over .orphanedSectionHeader)',
      fgSelector: '.pillWarning',
      bgSelectors: ['.orphanedSection', '.orphanedSectionHeader', '.pillWarning'],
      minRatio: TEXT_AA,
    },
    {
      label: '.pillWarning (over .commentProposed)',
      fgSelector: '.pillWarning',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: commentPrimitivesStylesRel, selector: '.commentProposed' },
        '.pillWarning',
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.pillPurple (over .commentProposed)',
      fgSelector: '.pillPurple',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: commentPrimitivesStylesRel, selector: '.commentProposed' },
        '.pillPurple',
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.pillSuccess (over .commentProposed)',
      fgSelector: '.pillSuccess',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: commentPrimitivesStylesRel, selector: '.commentProposed' },
        '.pillSuccess',
      ],
      minRatio: TEXT_AA,
    },
  ]);

  const scopeSidebarComponentPairs = extractSidecarComponentPairs(scopeSidebarStylesRel, [
    {
      label: '.scopeSub (over .sidebar -> .scopeCardActive)',
      fgSelector: '.scopeSub',
      bgSelectors: ['.sidebar', '.scopeCardActive'],
      minRatio: TEXT_AA,
    },
    {
      label: '.scopeMeta (over .sidebar -> .scopeCardActive)',
      fgSelector: '.scopeMeta',
      bgSelectors: ['.sidebar', '.scopeCardActive'],
      minRatio: TEXT_AA,
    },
    {
      label: '.turnTime (over .sidebar -> .scopeCardActive)',
      fgSelector: '.turnTime',
      bgSelectors: ['.sidebar', '.scopeCardActive'],
      minRatio: TEXT_AA,
    },
    {
      label:
        '.scopeCardActive .scopeBtn:hover .scopeSub (over .sidebar -> .scopeCardActive -> .scopeBtn:hover)',
      fgSelector: '.scopeCardActive .scopeBtn:hover .scopeSub',
      bgSelectors: ['.sidebar', '.scopeCardActive', '.scopeBtn:hover'],
      minRatio: TEXT_AA,
    },
    {
      label:
        '.scopeCardActive .scopeBtn:hover .scopeMeta (over .sidebar -> .scopeCardActive -> .scopeBtn:hover)',
      fgSelector: '.scopeCardActive .scopeBtn:hover .scopeMeta',
      bgSelectors: ['.sidebar', '.scopeCardActive', '.scopeBtn:hover'],
      minRatio: TEXT_AA,
    },
    {
      label:
        '.scopeCardActive .scopeBtn:hover .turnTime (over .sidebar -> .scopeCardActive -> .scopeBtn:hover)',
      fgSelector: '.scopeCardActive .scopeBtn:hover .turnTime',
      bgSelectors: ['.sidebar', '.scopeCardActive', '.scopeBtn:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.pillLive (over .scopeCardActive)',
      fgSelector: '.pillLive',
      bgSelectors: [{ token: '--ui-surface' }, '.scopeCardActive', '.pillLive'],
      minRatio: TEXT_AA,
    },
    {
      label: '.pillPurple (over .scopeCardActive)',
      fgSelector: '.pillPurple',
      bgSelectors: [{ token: '--ui-surface' }, '.scopeCardActive', '.pillPurple'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentBadge (over .fileRowSelected)',
      fgSelector: '.commentBadge',
      bgSelectors: [{ token: '--ui-surface' }, '.fileRowSelected', '.commentBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.commentBadgeResolved (over .fileRowSelected)',
      fgSelector: '.commentBadgeResolved',
      bgSelectors: [{ token: '--ui-surface' }, '.fileRowSelected', '.commentBadgeResolved'],
      minRatio: TEXT_AA,
    },
    {
      label: '.proposedBadge (over .fileRowSelected)',
      fgSelector: '.proposedBadge',
      bgSelectors: [{ token: '--ui-surface' }, '.fileRowSelected', '.proposedBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.worktreeTag (over .fileRowSelected)',
      fgSelector: '.worktreeTag',
      bgSelectors: [{ token: '--ui-surface' }, '.fileRowSelected', '.worktreeTag'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .fileName (over .sidebar)',
      fgSelector: '.fileRowViewed .fileName',
      bgSelectors: ['.sidebar'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .fileName (over .sidebar -> .fileRowSelected)',
      fgSelector: '.fileRowViewed .fileName',
      bgSelectors: ['.sidebar', '.fileRowSelected'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .addCount (over .sidebar)',
      fgSelector: '.addCount',
      bgSelectors: ['.sidebar'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .addCount (over .sidebar -> .fileRowSelected)',
      fgSelector: '.addCount',
      bgSelectors: ['.sidebar', '.fileRowSelected'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .delCount (over .sidebar)',
      fgSelector: '.delCount',
      bgSelectors: ['.sidebar'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .delCount (over .sidebar -> .fileRowSelected)',
      fgSelector: '.delCount',
      bgSelectors: ['.sidebar', '.fileRowSelected'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .commentBadge (over .sidebar)',
      fgSelector: '.commentBadge',
      bgSelectors: ['.sidebar', '.commentBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .commentBadgeResolved (over .sidebar)',
      fgSelector: '.commentBadgeResolved',
      bgSelectors: ['.sidebar', '.commentBadgeResolved'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .proposedBadge (over .sidebar)',
      fgSelector: '.proposedBadge',
      bgSelectors: ['.sidebar', '.proposedBadge'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fileRowViewed .worktreeTag (over .sidebar)',
      fgSelector: '.worktreeTag',
      bgSelectors: ['.sidebar', '.worktreeTag'],
      minRatio: TEXT_AA,
    },
  ]);

  const statusBadgeComponentPairs = extractSidecarComponentPairs(statusBadgeStylesRel, [
    {
      label: '.statusA (over .fileRowSelected)',
      fgSelector: '.statusA',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: scopeSidebarStylesRel, selector: '.fileRowSelected' },
        '.statusA',
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.statusM (over .fileRowSelected)',
      fgSelector: '.statusM',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: scopeSidebarStylesRel, selector: '.fileRowSelected' },
        '.statusM',
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.statusD (over .fileRowSelected)',
      fgSelector: '.statusD',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: scopeSidebarStylesRel, selector: '.fileRowSelected' },
        '.statusD',
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.statusR/.statusC (over .fileRowSelected)',
      fgSelector: '.statusR',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: scopeSidebarStylesRel, selector: '.fileRowSelected' },
        '.statusR',
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.statusU (over .fileRowSelected)',
      fgSelector: '.statusU',
      bgSelectors: [
        { token: '--ui-surface' },
        { file: scopeSidebarStylesRel, selector: '.fileRowSelected' },
        '.statusU',
      ],
      minRatio: TEXT_AA,
    },
  ]);

  const controlsComponentPairs = extractSidecarComponentPairs(controlsStylesRel, [
    {
      label: '.btn (over .btn)',
      fgSelector: '.btn',
      bgSelectors: ['.btn'],
      minRatio: TEXT_AA,
    },
    {
      label: '.btn:hover:not(:disabled) (over .btn -> .btn:hover:not(:disabled))',
      fgSelector: '.btn',
      bgSelectors: ['.btn', '.btn:hover:not(:disabled)'],
      minRatio: TEXT_AA,
    },
    {
      label: '.btnPrimary (over .btnPrimary)',
      fgSelector: '.btnPrimary',
      bgSelectors: ['.btnPrimary'],
      minRatio: TEXT_AA,
    },
    {
      label: '.btnPrimary:hover:not(:disabled) (over .btnPrimary:hover:not(:disabled))',
      fgSelector: '.btnPrimary',
      bgSelectors: ['.btnPrimary:hover:not(:disabled)'],
      minRatio: TEXT_AA,
    },
    {
      label: '.btnWarning (over --ui-surface -> .btnWarning)',
      fgSelector: '.btnWarning',
      bgSelectors: [{ token: '--ui-surface' }, '.btnWarning'],
      minRatio: TEXT_AA,
    },
    {
      label: '.closeBtn (over .closeBtn)',
      fgSelector: '.closeBtn',
      bgSelectors: ['.closeBtn'],
      minRatio: TEXT_AA,
    },
    {
      label: '.closeBtn:hover:not(:disabled) (over .closeBtn -> .closeBtn:hover:not(:disabled))',
      fgSelector: '.closeBtn:hover:not(:disabled)',
      bgSelectors: ['.closeBtn', '.closeBtn:hover:not(:disabled)'],
      minRatio: TEXT_AA,
    },
    {
      label: '.segmentBtn (over .segmented)',
      fgSelector: '.segmentBtn',
      bgSelectors: ['.segmented'],
      minRatio: TEXT_AA,
    },
    {
      label: '.segmentBtn:hover (over .segmented -> .segmentBtn:hover)',
      fgSelector: '.segmentBtn:hover',
      bgSelectors: ['.segmented', '.segmentBtn:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.segmentBtnActive (over .segmented -> .segmentBtnActive)',
      fgSelector: '.segmentBtnActive',
      bgSelectors: ['.segmented', '.segmentBtnActive'],
      minRatio: TEXT_AA,
    },
    {
      label: '.select (over .select)',
      fgSelector: '.select',
      bgSelectors: ['.select'],
      minRatio: TEXT_AA,
    },
    {
      label: '.customInput (over .customInput)',
      fgSelector: '.customInput',
      bgSelectors: ['.customInput'],
      minRatio: TEXT_AA,
    },
    {
      label: '.validationError (over --ui-surface-elevated)',
      fgSelector: '.validationError',
      bgSelectors: [{ token: '--ui-surface-elevated' }],
      minRatio: TEXT_AA,
    },
    {
      label: '.validationError (over --ui-surface-alt)',
      fgSelector: '.validationError',
      bgSelectors: [{ token: '--ui-surface-alt' }],
      minRatio: TEXT_AA,
    },
  ]);

  const commentStepperComponentPairs = extractSidecarComponentPairs(commentStepperStylesRel, [
    {
      label: '.scopeCount (inactive, over controls .segmented)',
      fgSelector: { file: controlsStylesRel, selector: '.segmentBtn' },
      bgSelectors: [{ file: controlsStylesRel, selector: '.segmented' }],
      minRatio: TEXT_AA,
    },
    {
      label: '.scopeCount (hover, over controls .segmented -> .segmentBtn:hover)',
      fgSelector: { file: controlsStylesRel, selector: '.segmentBtn:hover' },
      bgSelectors: [
        { file: controlsStylesRel, selector: '.segmented' },
        { file: controlsStylesRel, selector: '.segmentBtn:hover' },
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.scopeCount (active, over controls .segmented -> .segmentBtnActive)',
      fgSelector: { file: controlsStylesRel, selector: '.segmentBtnActive' },
      bgSelectors: [
        { file: controlsStylesRel, selector: '.segmented' },
        { file: controlsStylesRel, selector: '.segmentBtnActive' },
      ],
      minRatio: TEXT_AA,
    },
    {
      label: '.stepBtn (over .navControls)',
      fgSelector: '.stepBtn',
      bgSelectors: ['.navControls'],
      minRatio: TEXT_AA,
    },
    {
      label: '.stepBtn:hover:not(:disabled) (over .navControls -> .stepBtn:hover:not(:disabled))',
      fgSelector: '.stepBtn:hover:not(:disabled)',
      bgSelectors: ['.navControls', '.stepBtn:hover:not(:disabled)'],
      minRatio: TEXT_AA,
    },
    {
      label: '.counter (over .navControls)',
      fgSelector: '.counter',
      bgSelectors: ['.navControls'],
      minRatio: TEXT_AA,
    },
  ]);

  const settingsPopoverComponentPairs = extractSidecarComponentPairs(settingsPopoverStylesRel, [
    {
      label: '.trigger (over .trigger)',
      fgSelector: '.trigger',
      bgSelectors: ['.trigger'],
      minRatio: TEXT_AA,
    },
    {
      label: '.trigger:hover (over .trigger -> .trigger:hover)',
      fgSelector: '.trigger:hover',
      bgSelectors: ['.trigger', '.trigger:hover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.title (over .popover)',
      fgSelector: '.title',
      bgSelectors: ['.popover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.errorBanner (over .popover -> .errorBanner)',
      fgSelector: '.errorBanner',
      bgSelectors: ['.popover', '.errorBanner'],
      minRatio: TEXT_AA,
    },
    {
      label: '.noticeBanner (over .popover -> .noticeBanner)',
      fgSelector: '.noticeBanner',
      bgSelectors: ['.popover', '.noticeBanner'],
      minRatio: TEXT_AA,
    },
    {
      label: '.sectionTitle (over .popover)',
      fgSelector: '.sectionTitle',
      bgSelectors: ['.popover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.fieldLabel (over .popover)',
      fgSelector: '.fieldLabel',
      bgSelectors: ['.popover'],
      minRatio: TEXT_AA,
    },
    {
      label: '.checkboxLabel (over .popover)',
      fgSelector: '.checkboxLabel',
      bgSelectors: ['.popover'],
      minRatio: TEXT_AA,
    },
  ]);

  const sendReviewModalComponentPairs = extractSidecarComponentPairs(sendReviewModalStylesRel, [
    {
      label: '.textarea (over .textarea)',
      fgSelector: '.textarea',
      bgSelectors: ['.textarea'],
      minRatio: TEXT_AA,
    },
    {
      label: '.preview (over .preview)',
      fgSelector: '.preview',
      bgSelectors: ['.preview'],
      minRatio: TEXT_AA,
    },
    {
      label: '.toastBox (over --ui-surface -> .toastBox)',
      fgSelector: '.toastBox',
      bgSelectors: [{ token: '--ui-surface' }, '.toastBox'],
      minRatio: TEXT_AA,
    },
    {
      label: '.noticeBox (over --ui-surface -> .noticeBox)',
      fgSelector: '.noticeBox',
      bgSelectors: [{ token: '--ui-surface' }, '.noticeBox'],
      minRatio: TEXT_AA,
    },
    {
      label: '.linkBtn (over --ui-surface)',
      fgSelector: '.linkBtn',
      bgSelectors: [{ token: '--ui-surface' }],
      minRatio: TEXT_AA,
    },
  ]);

  const themeContexts = [
    { theme: 'light', vars: { ...blocks.root } },
    { theme: 'dark', vars: { ...blocks.root, ...blocks.darkAttr } },
  ];

  const results = [];
  for (const { theme, vars } of themeContexts) {
    results.push(
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: tokensRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: topBarStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: topBarComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: imageDiffStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: imageDiffComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: commentPrimitivesStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: commentPrimitivesComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: diffWorkspaceStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: diffWorkspaceComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: scopeSidebarStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: scopeSidebarComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: statusBadgeStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: statusBadgeComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: controlsStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: controlsComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: commentStepperStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: commentStepperComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: settingsPopoverStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: settingsPopoverComponentPairs,
      }),
      ...evaluatePairs({
        surface: 'review-board',
        theme,
        sourceFile: sendReviewModalStylesRel,
        vars,
        baseBgToken: '--ui-bg',
        pairs: sendReviewModalComponentPairs,
      }),
    );
  }

  return results;
}

async function auditProjectManagerSurface() {
  const stylesRel = 'plugins/agy-project-manager/src/ui/styles.css';
  const fixturesRel = 'plugins/agy-project-manager/scripts/preview.fixtures.mjs';
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, stylesRel), 'utf8');
  const blocks = parseCssTokenBlocks(stylesCss);

  const { HOST_THEME_VARS } = await import(pathToFileURL(path.join(REPO_ROOT, fixturesRel)).href);

  const fallbackBgs = ['--pm-bg-primary', '--pm-bg-secondary', '--pm-bg-tertiary'];
  const fallbackTexts = ['--pm-text-primary', '--pm-text-secondary', '--pm-text-tertiary'];
  const fallbackPairs = [];
  for (const fg of fallbackTexts) {
    for (const bg of fallbackBgs) {
      fallbackPairs.push({ fg, bg, minRatio: TEXT_AA });
    }
  }
  // Semantic status text on status backgrounds and primary surface
  for (const tone of ['danger', 'warning', 'success']) {
    fallbackPairs.push({ fg: `--pm-text-${tone}`, bg: `--pm-bg-${tone}`, minRatio: TEXT_AA });
    fallbackPairs.push({ fg: `--pm-text-${tone}`, bg: '--pm-bg-primary', minRatio: TEXT_AA });
  }
  fallbackPairs.push({ fg: '--pm-ring-primary', bg: '--pm-bg-primary', minRatio: ACCENT_AA });

  const hostBgs = [
    '--color-background-primary',
    '--color-background-secondary',
    '--color-background-tertiary',
  ];
  const hostTexts = ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary'];
  const hostPairs = [];
  for (const fg of hostTexts) {
    for (const bg of hostBgs) {
      hostPairs.push({ fg, bg, minRatio: TEXT_AA });
    }
  }
  hostPairs.push({
    fg: '--color-text-inverse',
    bg: '--color-background-inverse',
    minRatio: TEXT_AA,
  });
  for (const tone of ['info', 'danger', 'success', 'warning']) {
    hostPairs.push({
      fg: `--color-text-${tone}`,
      bg: `--color-background-${tone}`,
      minRatio: TEXT_AA,
    });
    hostPairs.push({
      fg: `--color-text-${tone}`,
      bg: '--color-background-primary',
      minRatio: TEXT_AA,
    });
  }
  hostPairs.push({
    fg: '--color-ring-primary',
    bg: '--color-background-primary',
    minRatio: ACCENT_AA,
  });

  return [
    ...evaluatePairs({
      surface: 'project-manager',
      theme: 'light (fallback)',
      sourceFile: stylesRel,
      vars: { ...blocks.root },
      baseBgToken: '--pm-bg-primary',
      pairs: fallbackPairs,
    }),
    ...evaluatePairs({
      surface: 'project-manager',
      theme: 'dark (fallback)',
      sourceFile: stylesRel,
      vars: { ...blocks.root, ...blocks.darkAttr },
      baseBgToken: '--pm-bg-primary',
      pairs: fallbackPairs,
    }),
    ...evaluatePairs({
      surface: 'project-manager',
      theme: 'light (host preset)',
      sourceFile: fixturesRel,
      vars: { ...HOST_THEME_VARS.light },
      baseBgToken: '--color-background-primary',
      pairs: hostPairs,
    }),
    ...evaluatePairs({
      surface: 'project-manager',
      theme: 'dark (host preset)',
      sourceFile: fixturesRel,
      vars: { ...HOST_THEME_VARS.dark },
      baseBgToken: '--color-background-primary',
      pairs: hostPairs,
    }),
  ];
}

export async function runContrastAudit(
  selectedSurfaces = ['sidecar', 'review-board', 'project-manager'],
) {
  const results = [];
  const requested = new Set(selectedSurfaces);

  if (requested.has('sidecar')) {
    results.push(...(await auditSidecarSurface()));
  }
  if (requested.has('review-board')) {
    results.push(...auditReviewBoardSurface());
  }
  if (requested.has('project-manager')) {
    results.push(...(await auditProjectManagerSurface()));
  }

  return results;
}

function parseCliArgs(argv) {
  const surfaces = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--surface') {
      const next = argv[++i];
      if (!next) {
        throw new Error(
          'Missing value for --surface (expected sidecar, review-board, or project-manager)',
        );
      }
      surfaces.push(next);
    } else if (arg.startsWith('--surface=')) {
      surfaces.push(arg.slice('--surface='.length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const valid = new Set(['sidecar', 'review-board', 'project-manager']);
  for (const s of surfaces) {
    if (!valid.has(s)) {
      throw new Error(
        `Unknown surface "${s}". Expected one of: sidecar, review-board, project-manager`,
      );
    }
  }
  return surfaces.length > 0 ? surfaces : ['sidecar', 'review-board', 'project-manager'];
}

async function main() {
  const surfaces = parseCliArgs(process.argv.slice(2));
  const results = await runContrastAudit(surfaces);
  const failures = results.filter((r) => !r.pass);

  if (failures.length > 0) {
    console.error(
      `WCAG 2.1 AA contrast check FAILED: ${failures.length} of ${results.length} pairs below threshold:\n`,
    );
    for (const f of failures) {
      console.error(
        `  [${f.surface} | ${f.theme}] ${f.label}: ${f.ratio.toFixed(2)}:1 < ${f.minRatio.toFixed(1)}:1 (${f.sourceFile})`,
      );
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `WCAG 2.1 AA contrast check PASSED: ${results.length}/${results.length} pairs across [${surfaces.join(', ')}]`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  await main();
}
