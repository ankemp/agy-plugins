import type { AgyCatalog, CatalogPlugin } from 'virtual:agy-catalog';
import {
  getInstallCommand,
  getOrderedPlugins,
  getScreenshotDimensions,
  getScreenshotSrc,
} from '../lib/catalog';
import type { Theme } from '../lib/theme';
import { renderWorkbenchMarkup } from '../workbench/index';

interface PluginCopy {
  sectionId: string;
  heading: string;
  summary: string;
  screenshotAlt: string;
  capabilities: readonly string[];
  visualPosition: 'left' | 'right';
}

const PLUGIN_COPY: Record<string, PluginCopy> = {
  'agy-review-board': {
    sectionId: 'review-board',
    heading: 'Review every diff with plan context',
    summary:
      'Pair a compact AUX_PANE launcher with a full-width /review diff workspace built for multi-wave agent changes.',
    screenshotAlt: 'AGY Review Board showing split code diffs, scope pivots, and inline comment controls.',
    capabilities: [
      '5 scope pivots (All, Wave, Worker, Provenance, Round) to isolate diffs fast',
      'Zero-WASM @pierre/diffs virtualization with smart auto-collapse on large files',
      'Image and SVG reveal slider plus quote and context comment re-anchoring',
      'Plan and Spec drawer with Jump to Plan links and Stop hook closed-loop review rounds',
    ],
    visualPosition: 'right',
  },
  'agy-todo': {
    sectionId: 'todo',
    heading: 'Keep project notes beside your editor',
    summary:
      'A personal per-project scratchpad sidecar that keeps links, checklists, and Markdown notes one click from chat.',
    screenshotAlt: 'AGY Todo scratchpad sidecar showing quick links, checklist items, files shelf, and live Markdown notes.',
    capabilities: [
      'Obsidian-style CodeMirror 6 live-preview Markdown editor inside the AUX_PANE',
      '9 MCP tools over stdio plus the /todo slash skill for structured agent updates',
      'Quick links strip, interactive todos checklist, and Project or Global files shelf with @path chat attach',
      'Automatic worktree unification that stores notes outside target git repositories',
    ],
    visualPosition: 'left',
  },
  'agy-project-manager': {
    sectionId: 'project-manager',
    heading: 'Clean up worktrees without agent guesswork',
    summary:
      'Inspect every Antigravity project, git worktree, orphan, and archived conversation from a single MCP App surface.',
    screenshotAlt: 'AGY Project Manager showing multi-repo cards, worktree states, and orphan cleanup summary.',
    capabilities: [
      'Strict read-only agent MCP boundary with destructive cleanup locked to app-only confirmation',
      '7 git worktree states across repos with tiered delete and prune safety plus unmerged-branch -D recovery',
      'Orphan and disk cruft cleanup alongside archived conversation purging by age cutoff',
      'Single-file MCP App in the global sidebar and aux_pane backed by a 7-tool stdio server',
    ],
    visualPosition: 'right',
  },
};

const ICON_SUN = `
  <svg class="theme-icon theme-icon-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="4"></circle>
    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>
  </svg>
`;

const ICON_MOON = `
  <svg class="theme-icon theme-icon-moon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path>
  </svg>
`;

const ICON_COPY = `
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="9" y="9" width="13" height="13" rx="2"></rect>
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
  </svg>
`;

const ICON_GITHUB = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"></path>
  </svg>
`;

const ICON_DOWNLOAD = `
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 3v12"></path>
    <path d="m7 10 5 5 5-5"></path>
    <path d="M5 21h14"></path>
  </svg>
`;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function getFallbackCopy(plugin: CatalogPlugin): PluginCopy {
  const sectionId = plugin.name.replace(/^agy-/, '');
  return {
    sectionId,
    heading: plugin.displayName,
    summary: plugin.description,
    screenshotAlt: `${plugin.displayName} interface preview.`,
    capabilities: [plugin.description],
    visualPosition: 'right',
  };
}

function formatShortSha(sha256: string): string {
  if (sha256.length <= 20) {
    return sha256;
  }
  return `${sha256.slice(0, 12)}...${sha256.slice(-8)}`;
}

function renderPluginSection(
  plugin: CatalogPlugin,
  baseUrl: string,
  initialTheme: Theme,
  index: number,
): string {
  const copy = PLUGIN_COPY[plugin.name] ?? getFallbackCopy(plugin);
  const installCmd = getInstallCommand(plugin);
  const lightSrc = getScreenshotSrc(baseUrl, plugin.name, 'light');
  const darkSrc = getScreenshotSrc(baseUrl, plugin.name, 'dark');
  const activeSrc = initialTheme === 'dark' ? darkSrc : lightSrc;
  const dims = getScreenshotDimensions(plugin.name);
  const isAltSurface = index % 2 === 1;
  const isVisualLeft = copy.visualPosition === 'left';

  const capabilitiesHtml = copy.capabilities
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  return `
    <section
      class="plugin-section${isAltSurface ? ' surface-band' : ''}"
      id="${escapeHtml(copy.sectionId)}"
      aria-labelledby="heading-${escapeHtml(copy.sectionId)}"
    >
      <div class="container">
        <div class="plugin-layout${isVisualLeft ? ' is-visual-left' : ''}">
          <div class="plugin-content">
            <div class="plugin-heading-lockup">
              <img
                class="plugin-logo"
                src="${escapeHtml(plugin.logoDataUri)}"
                width="40"
                height="40"
                alt=""
                aria-hidden="true"
                decoding="async"
              />
              <h2 id="heading-${escapeHtml(copy.sectionId)}">${escapeHtml(copy.heading)}</h2>
            </div>

            <p class="plugin-meta">
              <span class="plugin-display-name">${escapeHtml(plugin.displayName)}</span>
              <span class="meta-sep" aria-hidden="true">/</span>
              <span class="tabular-nums plugin-version">v${escapeHtml(plugin.version)}</span>
              <span class="meta-sep" aria-hidden="true">/</span>
              <span>by ${escapeHtml(plugin.author)}</span>
            </p>

            <p class="plugin-summary">${escapeHtml(copy.summary)}</p>

            <ul class="capability-list">
              ${capabilitiesHtml}
            </ul>

            <div class="plugin-install" id="install-${escapeHtml(plugin.name)}">
              <div class="install-action-row">
                <a class="btn-primary" href="${escapeHtml(plugin.zipUrl)}">
                  ${ICON_DOWNLOAD}
                  <span>Download v${escapeHtml(plugin.version)} zip</span>
                </a>
                <span class="archive-name mono">${escapeHtml(plugin.archiveName)}</span>
              </div>

              <div class="checksum-row">
                <span class="checksum-label">SHA-256</span>
                <code class="checksum-value mono">${escapeHtml(plugin.sha256)}</code>
                <button
                  type="button"
                  class="btn-quiet"
                  data-copy-text="${escapeHtml(plugin.sha256)}"
                  aria-label="Copy SHA-256 checksum for ${escapeHtml(plugin.displayName)}"
                >
                  ${ICON_COPY}
                  <span data-copy-label>Copy</span>
                </button>
              </div>

              <div class="cli-block">
                <div class="cli-head">
                  <span class="cli-title">Install via CLI</span>
                  <button
                    type="button"
                    class="btn-cli-copy"
                    data-copy-text="${escapeHtml(installCmd)}"
                    aria-label="Copy CLI install commands for ${escapeHtml(plugin.displayName)}"
                  >
                    ${ICON_COPY}
                    <span data-copy-label>Copy commands</span>
                  </button>
                </div>
                <pre tabindex="0"><code>${escapeHtml(installCmd)}</code></pre>
              </div>
            </div>
          </div>

          <figure class="plugin-stage">
            <div class="screenshot-frame screenshot-${escapeHtml(copy.sectionId)}">
              <img
                data-screenshot-plugin="${escapeHtml(plugin.name)}"
                src="${escapeHtml(activeSrc)}"
                data-light-src="${escapeHtml(lightSrc)}"
                data-dark-src="${escapeHtml(darkSrc)}"
                width="${dims.width}"
                height="${dims.height}"
                loading="lazy"
                decoding="async"
                alt="${escapeHtml(copy.screenshotAlt)}"
              />
            </div>
            <figcaption class="stage-caption">
              Seeded preview capture of ${escapeHtml(plugin.displayName)}. Toggle Light or Dark in the header to switch captures.
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  `;
}

function renderInstallTableRows(orderedPlugins: readonly CatalogPlugin[]): string {
  return orderedPlugins
    .map(
      (plugin) => `
        <tr>
          <td>
            <div class="table-plugin-cell">
              <img
                class="table-logo"
                src="${escapeHtml(plugin.logoDataUri)}"
                width="24"
                height="24"
                alt=""
                aria-hidden="true"
                decoding="async"
              />
              <span>${escapeHtml(plugin.displayName)}</span>
            </div>
          </td>
          <td class="tabular-nums mono">v${escapeHtml(plugin.version)}</td>
          <td>
            <a class="inline-link mono" href="${escapeHtml(plugin.zipUrl)}">${escapeHtml(plugin.archiveName)}</a>
          </td>
          <td>
            <div class="table-sha-cell">
              <code class="mono" title="${escapeHtml(plugin.sha256)}">${escapeHtml(formatShortSha(plugin.sha256))}</code>
              <button
                type="button"
                class="btn-quiet"
                data-copy-text="${escapeHtml(plugin.sha256)}"
                aria-label="Copy SHA-256 for ${escapeHtml(plugin.displayName)}"
              >
                ${ICON_COPY}
                <span data-copy-label>Copy</span>
              </button>
            </div>
          </td>
          <td>
            <a class="inline-link" href="#install-${escapeHtml(plugin.name)}">CLI steps</a>
          </td>
        </tr>
      `,
    )
    .join('');
}

export function renderPage(
  catalog: AgyCatalog,
  baseUrl: string,
  initialTheme: Theme = 'light',
): string {
  const orderedPlugins = getOrderedPlugins(catalog.plugins);
  const pluginSectionsHtml = orderedPlugins
    .map((plugin, index) => renderPluginSection(plugin, baseUrl, initialTheme, index))
    .join('');
  const installRowsHtml = renderInstallTableRows(orderedPlugins);

  return `
    <div class="site-shell">
      <a class="skip-link" href="#main-content">Skip to content</a>

      <header class="site-header" data-site-header>
        <div class="container header-inner">
          <a class="site-brand" href="#top">agy-plugins</a>

          <nav class="site-nav" aria-label="Primary">
            <a href="#review-board">Review Board</a>
            <a href="#todo">Todo</a>
            <a href="#project-manager">Project Manager</a>
            <a href="#install">Install</a>
          </nav>

          <div class="header-actions">
            <a
              class="header-link"
              href="${escapeHtml(catalog.repositoryUrl)}"
              target="_blank"
              rel="noreferrer"
            >
              ${ICON_GITHUB}
              <span>GitHub</span>
            </a>
            <button
              type="button"
              class="theme-toggle"
              data-theme-toggle
              aria-pressed="${String(initialTheme === 'dark')}"
              aria-label="${initialTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}"
            >
              ${ICON_SUN}
              ${ICON_MOON}
              <span data-theme-label>${initialTheme === 'dark' ? 'Light' : 'Dark'}</span>
            </button>
          </div>
        </div>
      </header>

      <main id="main-content">
        <section class="hero" id="top" aria-labelledby="hero-heading">
          <div class="hero-backdrop" aria-hidden="true"></div>
          <div class="container hero-inner">
            <div class="hero-copy">
              <h1 id="hero-heading">Local tools built for real agent workflows</h1>
              <p class="hero-subtitle">
                Review diffs, track project notes, and clean up worktrees inside Antigravity. Everything stays local, verified with SHA-256, and free of repo clutter.
              </p>
              <div class="hero-cta-wrap">
                <a class="btn-primary" href="#install">Download releases</a>
              </div>
            </div>

            <div class="hero-stage">
              ${renderWorkbenchMarkup()}
            </div>
          </div>
        </section>

        ${pluginSectionsHtml}

        <section class="install-section surface-band" id="install" aria-labelledby="heading-install">
          <div class="container">
            <div class="section-intro">
              <h2 id="heading-install">Install and verify</h2>
              <p>
                Requires the <code class="mono">agy</code> CLI and Node <code class="mono tabular-nums">&gt;=22.20.0</code>. Each release zip places <code class="mono">plugin.json</code> at the archive root, so extract into a dedicated directory before running <code class="mono">agy plugin install</code>.
              </p>
            </div>

            <div class="table-scroll">
              <table class="release-table">
                <thead>
                  <tr>
                    <th scope="col">Plugin</th>
                    <th scope="col">Version</th>
                    <th scope="col">Release archive</th>
                    <th scope="col">SHA-256 checksum</th>
                    <th scope="col">Install</th>
                  </tr>
                </thead>
                <tbody>
                  ${installRowsHtml}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section class="architecture-section" id="architecture" aria-labelledby="heading-architecture">
          <div class="container">
            <div class="section-intro">
              <h2 id="heading-architecture">Engineering principles</h2>
              <p>
                All three plugins share one Nx monorepo and common runtime libraries so packaging, theming, and storage behave consistently across tools.
              </p>
            </div>

            <div class="principles-grid">
              <div class="principle-item">
                <h3>Zero repo clutter</h3>
                <p>
                  Scratchpads, review comments, and cached state live outside target git repositories so your working trees stay clean.
                </p>
              </div>
              <div class="principle-item">
                <h3>Host-native theming</h3>
                <p>
                  Sidecar panes and app surfaces follow Antigravity light and dark tokens with high-contrast text and full keyboard support.
                </p>
              </div>
              <div class="principle-item">
                <h3>Self-contained bundles</h3>
                <p>
                  Release zips ship without <code class="mono">node_modules</code> trees and pass automated <code class="mono">agy plugin validate</code> checks before release.
                </p>
              </div>
            </div>

            <p class="monorepo-note">
              Built in <a class="inline-link" href="${escapeHtml(catalog.repositoryUrl)}" target="_blank" rel="noreferrer">ankemp/agy-plugins</a> on shared workspace packages:
              <code class="mono">@agy/plugin-build</code>,
              <code class="mono">@agy/plugin-utils</code>,
              <code class="mono">@agy/sidecar-server</code>,
              <code class="mono">@agy/sidecar-ui</code>, and
              <code class="mono">@agy/mcp-app</code>.
            </p>
          </div>
        </section>
      </main>

      <footer class="site-footer">
        <div class="container footer-inner">
          <div class="footer-brand-group">
            <span class="site-brand footer-brand">agy-plugins</span>
            <p class="footer-note">Open-source plugins for Google Antigravity, hydrated directly from marketplace metadata.</p>
          </div>
          <nav class="footer-links" aria-label="Footer">
            <a href="${escapeHtml(catalog.repositoryUrl)}" target="_blank" rel="noreferrer">GitHub repository</a>
            <a href="${escapeHtml(catalog.releasesUrl)}" target="_blank" rel="noreferrer">Releases</a>
            <a href="${escapeHtml(catalog.marketplaceRawUrl)}" target="_blank" rel="noreferrer">marketplace.json</a>
          </nav>
        </div>
      </footer>

      <span class="sr-only" role="status" aria-live="polite" data-copy-status></span>
    </div>
  `;
}
