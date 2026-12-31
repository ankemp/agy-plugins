import type { AgyCatalog, CatalogPlugin } from 'virtual:agy-catalog';
import type { AgyReleases, ReleaseItem, ReleaseSection, SiteRelease } from 'virtual:agy-releases';
import { getOrderedPlugins, getScreenshotDimensions, getScreenshotSrc } from '../lib/catalog';
import {
  type InstallerPlatform,
  buildInstallerCommand,
  getInstallerScriptName,
  getInstallerScriptUrl,
  getInstallerViewUrl,
} from '../lib/installer';
import { escapeHtml, renderInlineMarkdown } from '../lib/markdown';
import { INITIAL_VISIBLE_RELEASES, formatReleaseDate, formatReleasesCount } from '../lib/releases';
import type { Theme } from '../lib/theme';
import { renderWorkbenchMarkup } from '../workbench/index';

interface PluginCopy {
  sectionId: string;
  heading: string;
  summary: string;
  screenshotAlt: string;
  caption: string;
  capabilities: readonly string[];
  visualPosition: 'left' | 'right';
}

const PLUGIN_COPY: Record<string, PluginCopy> = {
  'agy-review-board': {
    sectionId: 'review-board',
    heading: 'Review agent diffs alongside your plan',
    summary:
      "Launch a compact panel in Antigravity's side pane (AUX_PANE), then inspect multi-wave edits in a full-width /review browser workspace.",
    screenshotAlt:
      'AGY Review Board workspace showing a file tree, split CSS and TypeScript diffs, five scope pivot tabs, and an inline review comment with Resolve, Edit, and Delete controls.',
    caption: 'Sample workspace with split diffs, scope pivots, and inline comment controls.',
    capabilities: [
      'Filter changes across 5 scope pivots (All, Wave, Worker, Provenance, and Round).',
      'Scroll long diffs with virtualized @pierre/diffs rendering without WASM, with large files collapsed automatically.',
      'Compare updated images and SVGs with a reveal slider, and re-anchor comments by quoted text when edits shift lines.',
      'Open the Plan and Spec drawer via Jump to Plan links and send feedback into follow-up rounds through the Stop hook.',
      'Move through diffs, modals, and the scope sidebar by keyboard with focus traps, roving tablists, and reduced-motion support.',
    ],
    visualPosition: 'right',
  },
  'agy-todo': {
    sectionId: 'todo',
    heading: 'Keep project notes beside your editor',
    summary:
      'Track per-project links, checklists, an optional Kanban board, and Markdown notes in the AUX_PANE side pane without cluttering your repo.',
    screenshotAlt:
      'AGY Todo side pane showing quick links, List and Kanban controls, a Project and Global files shelf with Attach, Copy, and Open buttons, and a live-preview Markdown scratchpad.',
    caption:
      'Sample side pane with quick links, List and Kanban controls, the files shelf, and live-preview Markdown notes.',
    capabilities: [
      'Switch any project between a checklist and an opt-in Kanban board with horizontal lanes, jump pills, drag-and-drop, and a + Details drawer.',
      'Edit notes in a CodeMirror 6 live-preview Markdown editor inside the AUX_PANE side pane.',
      'Let agents read and update your scratchpad and board through 13 MCP tools over stdio (including update_todo, move_todo, delete_todo, and configure_board) and the /todo skill.',
      'Pin bookmarks, attach files from the Project and Global shelf as @path references, and open files without shell execution on Windows.',
      "Share one scratchpad across a repo's branches and worktrees while keeping all notes outside target git repositories.",
    ],
    visualPosition: 'left',
  },
  'agy-project-manager': {
    sectionId: 'project-manager',
    heading: 'Clean up worktrees without agent guesswork',
    summary:
      'Review Antigravity projects, git worktrees, disk cruft, and archived conversations in one place, then confirm every deletion yourself.',
    screenshotAlt:
      'Project Manager panel showing three project cards with clean, dirty, unpushed, and missing worktree states; Delete, Prune, and Purge archived actions; and a collapsed Orphans and Disk Cruft bar.',
    caption:
      'Sample panel with project cards, environment state indicators, cleanup actions, and the Orphans and Disk Cruft bar.',
    capabilities: [
      'Restrict agents to read-only MCP tools while locking destructive cleanup to app-only UI confirmations.',
      'Check 7 environment states across repos with tiered delete and prune safeguards, including repository-contained -D recovery for unmerged branches.',
      'Load orphaned worktrees, backups, and empty directories on demand via app_get_cruft_details, and purge archived conversations older than your cutoff.',
      "Run as a single-file MCP App in Antigravity's global sidebar and AUX_PANE side pane, backed by an 8-tool stdio server with launch-time hydration and keyboard navigation.",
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

const PLUGIN_SHORT_LABELS: Record<string, string> = {
  'agy-review-board': 'Review Board',
  'agy-todo': 'Todo',
  'agy-project-manager': 'Project Manager',
};

function getPluginShortLabel(plugin: CatalogPlugin): string {
  return PLUGIN_SHORT_LABELS[plugin.name] ?? plugin.displayName.replace(/^AGY\s+/, '');
}

function getFallbackCopy(plugin: CatalogPlugin): PluginCopy {
  const sectionId = plugin.name.replace(/^agy-/, '');
  return {
    sectionId,
    heading: plugin.displayName,
    summary: plugin.description,
    screenshotAlt: `${plugin.displayName} interface preview.`,
    caption: `Sample data in ${plugin.displayName}. Use the header theme toggle to compare light and dark views.`,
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

function renderOsSwitcher(label: string, activePlatform: InstallerPlatform): string {
  return `
    <div class="os-switcher" role="group" aria-label="${escapeHtml(label)}">
      <button
        type="button"
        class="os-tab"
        data-installer-platform="unix"
        aria-pressed="${String(activePlatform === 'unix')}"
      >macOS / Linux</button>
      <button
        type="button"
        class="os-tab"
        data-installer-platform="windows"
        aria-pressed="${String(activePlatform === 'windows')}"
      >Windows</button>
    </div>
  `;
}

function renderPluginSection(
  plugin: CatalogPlugin,
  baseUrl: string,
  initialTheme: Theme,
  index: number,
  activePlatform: InstallerPlatform,
  installerUrl: string,
  releases: AgyReleases,
): string {
  const copy = PLUGIN_COPY[plugin.name] ?? getFallbackCopy(plugin);
  const installCmd = buildInstallerCommand(activePlatform, installerUrl, [plugin.name]);
  const lightSrc = getScreenshotSrc(baseUrl, plugin.name, 'light');
  const darkSrc = getScreenshotSrc(baseUrl, plugin.name, 'dark');
  const activeSrc = initialTheme === 'dark' ? darkSrc : lightSrc;
  const dims = getScreenshotDimensions(plugin.name);
  const isAltSurface = index % 2 === 1;
  const isVisualLeft = copy.visualPosition === 'left';
  const exactRelease = releases.entries.find(
    (entry) => entry.pluginName === plugin.name && entry.version === plugin.version,
  );
  const versionLinkHtml = exactRelease
    ? `<a class="inline-link tabular-nums plugin-version" href="#${escapeHtml(exactRelease.id)}">v${escapeHtml(plugin.version)}</a>`
    : `<a class="inline-link tabular-nums plugin-version" href="${escapeHtml(`${releases.releasesUrl}/tag/${plugin.name}-v${plugin.version}`)}" target="_blank" rel="noopener noreferrer">v${escapeHtml(plugin.version)}</a>`;

  const capabilitiesHtml = copy.capabilities.map((item) => `<li>${escapeHtml(item)}</li>`).join('');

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
                src="${escapeHtml(plugin.logoUrl)}"
                width="56"
                height="56"
                alt=""
                aria-hidden="true"
                decoding="async"
                data-parallax-float
              />
              <h2 id="heading-${escapeHtml(copy.sectionId)}">${escapeHtml(copy.heading)}</h2>
            </div>

            <p class="plugin-meta">
              <span class="plugin-display-name">${escapeHtml(plugin.displayName)}</span>
              <span class="meta-sep" aria-hidden="true">/</span>
              ${versionLinkHtml}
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
                  ${renderOsSwitcher(`Installer platform for ${plugin.displayName}`, activePlatform)}
                  <button
                    type="button"
                    class="btn-cli-copy"
                    data-plugin-copy="${escapeHtml(plugin.name)}"
                    data-copy-text="${escapeHtml(installCmd)}"
                    aria-label="Copy install command for ${escapeHtml(plugin.displayName)}"
                  >
                    ${ICON_COPY}
                    <span data-copy-label>Copy command</span>
                  </button>
                </div>
                <pre tabindex="0"><code data-plugin-command="${escapeHtml(plugin.name)}">${escapeHtml(installCmd)}</code></pre>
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
              ${escapeHtml(copy.caption)}
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  `;
}

function renderInstallTableRows(
  orderedPlugins: readonly CatalogPlugin[],
  releases: AgyReleases,
): string {
  return orderedPlugins
    .map((plugin) => {
      const exactRelease = releases.entries.find(
        (entry) => entry.pluginName === plugin.name && entry.version === plugin.version,
      );
      const releaseTagUrl =
        exactRelease?.releaseUrl ?? `${releases.releasesUrl}/tag/${plugin.name}-v${plugin.version}`;
      return `
        <tr>
          <td class="col-select">
            <input
              type="checkbox"
              class="plugin-checkbox"
              data-plugin-select="${escapeHtml(plugin.name)}"
              aria-label="Include ${escapeHtml(plugin.displayName)} in install command"
            />
          </td>
          <td>
            <div class="table-plugin-cell">
              <img
                class="table-logo"
                src="${escapeHtml(plugin.logoUrl)}"
                width="28"
                height="28"
                alt=""
                aria-hidden="true"
                decoding="async"
              />
              <span>${escapeHtml(plugin.displayName)}</span>
            </div>
          </td>
          <td>
            <a
              class="inline-link mono tabular-nums"
              href="${escapeHtml(releaseTagUrl)}"
              target="_blank"
              rel="noopener noreferrer"
            >v${escapeHtml(plugin.version)}</a>
          </td>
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
            <a class="inline-link" href="#install-${escapeHtml(plugin.name)}">Details</a>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderReleaseItems(items: readonly ReleaseItem[], className: string): string {
  if (items.length === 0) {
    return '';
  }
  const itemsHtml = items
    .map((item) => {
      const childrenHtml =
        item.children.length > 0
          ? `<ul class="release-sublist">${item.children.map((child) => `<li>${renderInlineMarkdown(child)}</li>`).join('')}</ul>`
          : '';
      return `<li>${renderInlineMarkdown(item.text)}${childrenHtml}</li>`;
    })
    .join('');
  return `<ul class="${className}">${itemsHtml}</ul>`;
}

function renderReleaseDetails(
  details: readonly ReleaseSection[],
  hasUpgradeNotes: boolean,
): string {
  if (details.length === 0) {
    return '';
  }
  const summaryLabel = hasUpgradeNotes ? 'Full changes and upgrade notes' : 'Full changes';
  const sectionsHtml = details
    .map((section) => {
      const paragraphsHtml = section.paragraphs
        .map((paragraph) => `<p>${renderInlineMarkdown(paragraph)}</p>`)
        .join('');
      const itemsHtml = renderReleaseItems(section.items, 'release-detail-list');
      return `<div class="release-detail-section"><h4>${escapeHtml(section.heading)}</h4>${paragraphsHtml}${itemsHtml}</div>`;
    })
    .join('');
  return `
    <details class="release-details">
      <summary>${summaryLabel}</summary>
      <div class="release-details-body">
        ${sectionsHtml}
      </div>
    </details>
  `;
}

function renderReleaseEntry(
  entry: SiteRelease,
  index: number,
  pluginByName: ReadonlyMap<string, CatalogPlugin>,
): string {
  const logoUrl = pluginByName.get(entry.pluginName)?.logoUrl ?? '';
  const hiddenAttr = index >= INITIAL_VISIBLE_RELEASES ? ' hidden' : '';
  const highlightsHtml = renderReleaseItems(entry.highlights, 'release-highlights');
  const detailsHtml = renderReleaseDetails(entry.details, entry.hasUpgradeNotes);

  return `
    <li class="release-entry" id="${escapeHtml(entry.id)}" data-release-entry="${escapeHtml(entry.pluginName)}"${hiddenAttr}>
      <div class="release-entry-head">
        <div class="release-entry-identity">
          ${logoUrl ? `<img class="release-entry-logo" src="${escapeHtml(logoUrl)}" width="24" height="24" alt="" aria-hidden="true" loading="lazy" decoding="async" />` : ''}
          <h3 class="release-entry-title">${escapeHtml(entry.pluginDisplayName)}</h3>
          <span class="mono tabular-nums release-entry-version">v${escapeHtml(entry.version)}</span>
        </div>
        <div class="release-entry-meta">
          <time class="release-entry-date tabular-nums" datetime="${escapeHtml(entry.date)}">${escapeHtml(formatReleaseDate(entry.date))}</time>
          <a class="inline-link release-entry-link" href="${escapeHtml(entry.releaseUrl)}" target="_blank" rel="noopener noreferrer">GitHub release</a>
        </div>
      </div>
      <p class="release-entry-summary">${renderInlineMarkdown(entry.summary)}</p>
      ${highlightsHtml}
      ${detailsHtml}
    </li>
  `;
}

function renderReleasesSection(
  orderedPlugins: readonly CatalogPlugin[],
  releases: AgyReleases,
  pluginByName: ReadonlyMap<string, CatalogPlugin>,
): string {
  const releasesUrlEscaped = escapeHtml(releases.releasesUrl);
  const entries = releases.entries;

  const contentHtml =
    entries.length === 0
      ? `<p class="releases-empty">No major or minor release notes are included in this build. Browse all releases and patch fixes on <a class="inline-link" href="${releasesUrlEscaped}" target="_blank" rel="noopener noreferrer">GitHub Releases</a>.</p>`
      : `
        <div class="releases-toolbar">
          <div class="wb-segmented releases-filter" role="group" aria-label="Filter releases by plugin">
            <button type="button" class="wb-seg-btn" data-release-filter="all" aria-pressed="true">All</button>
            ${orderedPlugins
              .map(
                (plugin) =>
                  `<button type="button" class="wb-seg-btn" data-release-filter="${escapeHtml(plugin.name)}" aria-pressed="false">${escapeHtml(getPluginShortLabel(plugin))}</button>`,
              )
              .join('')}
          </div>
          <p class="releases-count tabular-nums" data-releases-count>${escapeHtml(formatReleasesCount(Math.min(entries.length, INITIAL_VISIBLE_RELEASES), entries.length))}</p>
        </div>

        <ol class="release-feed">
          ${entries.map((entry, index) => renderReleaseEntry(entry, index, pluginByName)).join('')}
        </ol>

        <div class="releases-footer">
          <button
            type="button"
            class="btn-quiet"
            data-releases-toggle
            aria-expanded="false"${entries.length <= INITIAL_VISIBLE_RELEASES ? ' hidden' : ''}
          >Show all ${entries.length} releases</button>
          <a class="inline-link" href="${releasesUrlEscaped}" target="_blank" rel="noopener noreferrer">View all releases and patch notes on GitHub</a>
        </div>
      `;

  return `
    <section class="releases-section" id="releases" aria-labelledby="heading-releases">
      <div class="container">
        <div class="section-intro">
          <h2 id="heading-releases">Recent releases</h2>
          <p>
            Major and minor releases for each plugin. Browse patch fixes and older archives on <a class="inline-link" href="${releasesUrlEscaped}" target="_blank" rel="noopener noreferrer">GitHub Releases</a>.
          </p>
        </div>
        ${contentHtml}
      </div>
    </section>
  `;
}

interface HeroGadgetConfig {
  pluginName: string;
  className: string;
  href: string;
  ariaLabel: string;
  alt: string;
  scroll: string;
  pointer: string;
}

const HERO_GADGET_CONFIG: Record<string, HeroGadgetConfig> = {
  'agy-review-board': {
    pluginName: 'agy-review-board',
    className: 'orbit-review-board',
    href: '#review-board',
    ariaLabel: 'Jump to AGY Review Board',
    alt: 'AGY Review Board dual-screen diff slate',
    scroll: '-0.09',
    pointer: '11',
  },
  'agy-todo': {
    pluginName: 'agy-todo',
    className: 'orbit-todo',
    href: '#todo',
    ariaLabel: 'Jump to AGY Todo',
    alt: 'AGY Todo floating mission clipboard',
    scroll: '-0.13',
    pointer: '16',
  },
  'agy-project-manager': {
    pluginName: 'agy-project-manager',
    className: 'orbit-project-manager',
    href: '#project-manager',
    ariaLabel: 'Jump to AGY Project Manager',
    alt: 'AGY Project Manager folder cargo pod',
    scroll: '-0.15',
    pointer: '18',
  },
};

function renderHeroGadget(plugin: CatalogPlugin | undefined, config: HeroGadgetConfig): string {
  const logoUrl = escapeHtml(plugin?.logoUrl ?? '');
  return `
                <a
                  class="orbit-gadget ${config.className}"
                  href="${config.href}"
                  aria-label="${config.ariaLabel}"
                  data-parallax-layer
                  data-parallax-scroll="${config.scroll}"
                  data-parallax-pointer="${config.pointer}"
                >
                  <img
                    src="${logoUrl}"
                    width="512"
                    height="512"
                    alt="${config.alt}"
                  />
                </a>`;
}

export function renderPage(
  catalog: AgyCatalog,
  baseUrl: string,
  initialTheme: Theme = 'light',
  initialPlatform: InstallerPlatform = 'unix',
  releases?: AgyReleases,
): string {
  const resolvedReleases: AgyReleases = releases ?? {
    releasesUrl: catalog.releasesUrl,
    totalCount: 0,
    includedCount: 0,
    entries: [],
  };
  const orderedPlugins = getOrderedPlugins(catalog.plugins);
  const pluginByName = new Map(orderedPlugins.map((plugin) => [plugin.name, plugin]));
  const activeInstallerUrl =
    catalog.installerUrls?.[initialPlatform] ?? getInstallerScriptUrl(baseUrl, initialPlatform);
  const activeInstallerViewUrl = getInstallerViewUrl(catalog.repositoryUrl, initialPlatform);
  const activeInstallerName = getInstallerScriptName(initialPlatform);
  const unixInstallerViewUrl = getInstallerViewUrl(catalog.repositoryUrl, 'unix');
  const windowsInstallerViewUrl = getInstallerViewUrl(catalog.repositoryUrl, 'windows');
  const interactiveCmd = buildInstallerCommand(initialPlatform, activeInstallerUrl, []);
  const pluginSectionsHtml = orderedPlugins
    .map((plugin, index) =>
      renderPluginSection(
        plugin,
        baseUrl,
        initialTheme,
        index,
        initialPlatform,
        activeInstallerUrl,
        resolvedReleases,
      ),
    )
    .join('');
  const installRowsHtml = renderInstallTableRows(orderedPlugins, resolvedReleases);
  const releasesSectionHtml = renderReleasesSection(orderedPlugins, resolvedReleases, pluginByName);

  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const brandBase = escapeHtml(normalizedBase);
  const reviewBoardGadget = renderHeroGadget(
    pluginByName.get('agy-review-board'),
    HERO_GADGET_CONFIG['agy-review-board'],
  );
  const todoGadget = renderHeroGadget(pluginByName.get('agy-todo'), HERO_GADGET_CONFIG['agy-todo']);
  const projectManagerGadget = renderHeroGadget(
    pluginByName.get('agy-project-manager'),
    HERO_GADGET_CONFIG['agy-project-manager'],
  );

  return `
    <div class="site-shell">
      <a class="skip-link" href="#main-content">Skip to content</a>

      <header class="site-header" data-site-header>
        <div class="container header-inner">
          <a class="site-brand" href="#top">
            <img
              class="brand-mark"
              src="${brandBase}brand/astro-plug.webp"
              width="28"
              height="28"
              alt=""
              aria-hidden="true"
            />
            <span>agy-plugins</span>
          </a>

          <nav class="site-nav" aria-label="Primary">
            <a href="#review-board">Review Board</a>
            <a href="#todo">Todo</a>
            <a href="#project-manager">Project Manager</a>
            <a href="#install">Install</a>
            <a href="#releases">Releases</a>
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
              aria-label="Dark theme"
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
          <div class="hero-cover" data-parallax-stage>
            <img
              class="parallax-layer parallax-far"
              src="${brandBase}parallax/hero-bay-far.webp"
              width="1920"
              height="1080"
              alt=""
              aria-hidden="true"
              data-parallax-layer
              data-parallax-scroll="0.06"
              data-parallax-pointer="-6"
              data-parallax-scale="1.14"
            />
            <div class="hero-horizon-fade" aria-hidden="true"></div>

            <div class="container hero-cover-inner">
              <div
                class="hero-copy"
                data-parallax-layer
                data-parallax-scroll="-0.06"
                data-parallax-pointer="4"
              >
                <h1 id="hero-heading">Local plugins for Google Antigravity</h1>
                <p class="hero-subtitle">
                  Review agent diffs, keep project notes, and clean up git worktrees without touching your repos. Every release zip ships with a SHA-256 checksum.
                </p>
                <div class="hero-cta-wrap">
                  <a class="btn-primary" href="#install">Install plugins</a>
                </div>
              </div>

              <div class="hero-kit" role="group" aria-label="Included plugins">
                ${reviewBoardGadget}

                <div
                  class="orbit-mascot"
                  data-parallax-layer
                  data-parallax-scroll="-0.11"
                  data-parallax-pointer="14"
                >
                  <img
                    src="${brandBase}brand/astro-plug.webp"
                    width="512"
                    height="512"
                    alt="Zero-G Astro-Plug mascot hovering over glowing teal rings"
                  />
                </div>

                ${todoGadget}

                ${projectManagerGadget}
              </div>
            </div>

            <img
              class="parallax-layer parallax-near"
              src="${brandBase}parallax/hero-bay-near.webp"
              width="3840"
              height="2160"
              alt=""
              aria-hidden="true"
              data-parallax-layer
              data-parallax-scroll="-0.22"
              data-parallax-pointer="24"
              data-parallax-scale="1.14"
            />
          </div>

          <div class="hero-stage-band">
            <div class="container hero-stage">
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
                Requires the <code class="mono">agy</code> CLI and Node <code class="mono tabular-nums">&gt;=22.20.0</code>. Run one command to pick plugins interactively, verify SHA-256 checksums against <code class="mono">marketplace.json</code>, and install from a temporary directory.
              </p>
            </div>

            <div class="installer-panel">
              <div class="cli-block">
                <div class="cli-head">
                  ${renderOsSwitcher('Installer platform', initialPlatform)}
                  <div class="cli-head-actions">
                    <a
                      class="cli-source-link"
                      href="${escapeHtml(activeInstallerViewUrl)}"
                      target="_blank"
                      rel="noreferrer"
                      data-installer-source
                    >View ${escapeHtml(activeInstallerName)}</a>
                    <button
                      type="button"
                      class="btn-cli-copy"
                      data-installer-copy
                      data-copy-text="${escapeHtml(interactiveCmd)}"
                      aria-label="Copy installer command"
                    >
                      ${ICON_COPY}
                      <span data-copy-label>Copy command</span>
                    </button>
                  </div>
                </div>
                <pre tabindex="0"><code data-installer-command>${escapeHtml(interactiveCmd)}</code></pre>
              </div>
              <div class="installer-toolbar">
                <span class="installer-summary" data-installer-summary>Interactive picker (or check plugins in the table below)</span>
                <button type="button" class="inline-link installer-reset" data-installer-clear hidden>Reset to interactive</button>
              </div>
            </div>

            <div class="table-scroll" tabindex="0" role="region" aria-label="Plugin release table">
              <table class="release-table">
                <thead>
                  <tr>
                    <th scope="col" class="col-select">
                      <input
                        type="checkbox"
                        class="plugin-checkbox"
                        data-installer-select-all
                        aria-label="Select all plugins"
                      />
                    </th>
                    <th scope="col">Plugin</th>
                    <th scope="col">Version</th>
                    <th scope="col">Release zip</th>
                    <th scope="col">SHA-256</th>
                    <th scope="col">Details</th>
                  </tr>
                </thead>
                <tbody>
                  ${installRowsHtml}
                </tbody>
              </table>
            </div>

            <details class="manual-install">
              <summary>Manual zip install without the script</summary>
              <div class="manual-install-body">
                <p>
                  Inspect the installer scripts (<a class="inline-link mono" href="${escapeHtml(unixInstallerViewUrl)}" target="_blank" rel="noreferrer">install.sh</a> for macOS and Linux, <a class="inline-link mono" href="${escapeHtml(windowsInstallerViewUrl)}" target="_blank" rel="noreferrer">install.ps1</a> for Windows PowerShell), or download a release zip from the table above. Verify its SHA-256 checksum (and optionally run <code class="mono">gh attestation verify &lt;archive&gt;.zip --repo ankemp/agy-plugins</code>), then extract it into a dedicated directory because <code class="mono">plugin.json</code> sits at the archive root.
                </p>
                <pre tabindex="0"><code>unzip -q &lt;archive&gt;.zip -d ./&lt;plugin-name&gt;
agy plugin install ./&lt;plugin-name&gt;</code></pre>
              </div>
            </details>
          </div>
        </section>

        ${releasesSectionHtml}

        <section class="architecture-section surface-band" id="architecture" aria-labelledby="heading-architecture">
          <div class="container">
            <div class="section-intro">
              <h2 id="heading-architecture">How the plugins are built</h2>
              <p>
                All three plugins live in one pnpm monorepo and follow the same packaging and storage rules.
              </p>
            </div>

            <div class="principles-grid">
              <div class="principle-item">
                <h3>Plugin data stays outside git repos</h3>
                <p>
                  Notes and review comments live outside your target git repositories, so plugin state never dirties a working tree.
                </p>
              </div>
              <div class="principle-item">
                <h3>Matches Antigravity themes</h3>
                <p>
                  Sidecar panes and the MCP App read Antigravity's light and dark host tokens at runtime, while the browser diff view includes its own light and dark toggle.
                </p>
              </div>
              <div class="principle-item">
                <h3>Installs without node_modules</h3>
                <p>
                  Every release zip bundles its dependencies with zero <code class="mono">node_modules</code> directories and passes automated <code class="mono">agy plugin validate</code> checks before publishing.
                </p>
              </div>
            </div>

            <p class="monorepo-note">
              Source code lives in <a class="inline-link" href="${escapeHtml(catalog.repositoryUrl)}" target="_blank" rel="noreferrer">ankemp/agy-plugins</a> and builds on five shared workspace packages:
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
            <span class="site-brand footer-brand">
              <img
                class="brand-mark"
                src="${brandBase}brand/astro-plug.webp"
                width="28"
                height="28"
                alt=""
                aria-hidden="true"
              />
              <span>agy-plugins</span>
            </span>
            <p class="footer-note">Local plugins for Google Antigravity. Release links and SHA-256 checksums are published from the verified catalog.</p>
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
