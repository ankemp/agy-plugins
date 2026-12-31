import { describe, expect, it } from 'vitest';
import type { AgyCatalog, CatalogPlugin } from 'virtual:agy-catalog';
import type { AgyReleases, SiteRelease } from 'virtual:agy-releases';
import { renderPage } from './page';

function makePlugin(
  overrides: Partial<CatalogPlugin> & Pick<CatalogPlugin, 'name'>,
): CatalogPlugin {
  const version = overrides.version ?? '1.0.0';
  const archiveName = `${overrides.name}-v${version}.zip`;
  const zipUrl = `https://github.com/ankemp/agy-plugins/releases/download/v0.1.0/${archiveName}`;
  const sha256 = overrides.sha256 ?? 'a'.repeat(64);
  return {
    displayName: overrides.name,
    version,
    description: `Description for ${overrides.name}.`,
    zipUrl,
    sha256,
    archiveName,
    installCommand: `curl -fsSL https://ankemp.github.io/agy-plugins/install.sh | bash -s -- ${overrides.name}`,
    logoUrl: `/agy-plugins/assets/${overrides.name}-logo.png`,
    author: 'ankemp',
    suggestedPrompts: ['Open workspace'],
    ...overrides,
  };
}

const sampleCatalog: AgyCatalog = {
  marketplaceName: 'ankemp-agy-plugins',
  owner: 'ankemp',
  repositoryUrl: 'https://github.com/ankemp/agy-plugins',
  releasesUrl: 'https://github.com/ankemp/agy-plugins/releases',
  marketplaceRawUrl: 'https://raw.githubusercontent.com/ankemp/agy-plugins/main/marketplace.json',
  installerUrls: {
    unix: 'https://ankemp.github.io/agy-plugins/install.sh',
    windows: 'https://ankemp.github.io/agy-plugins/install.ps1',
  },
  plugins: [
    makePlugin({
      name: 'agy-project-manager',
      displayName: 'AGY Project Manager',
      version: '0.3.0',
      sha256: '81a478930b24eda43d6db4fc65750bd43774000fe2f243a8e376e32403ae714b',
      description:
        'Inspect Antigravity projects and cleanly delete environments, git worktrees, local branches, orphans, and disk cruft.',
    }),
    makePlugin({
      name: 'agy-todo',
      displayName: 'AGY Todo',
      version: '1.1.0',
      sha256: '904cdc80bd8126d3076bb568f1cdf521240c37ee0f32cad5d9cfe4d7858c21a9',
      description:
        'Personal per-project scratchpad sidecar for quick links, todo lists, and notes.',
    }),
    makePlugin({
      name: 'agy-review-board',
      displayName: 'AGY Review Board',
      version: '0.5.0',
      sha256: '9fd87effc55862b57bec8de81cea7a01eeb36c532148f07aadde5830d47ec3a0',
      description:
        'Plan- and Swarm-aware local code review board with a compact AUX_PANE launcher and a full-width browser diff workspace.',
    }),
  ],
};

function makeRelease(
  overrides: Partial<SiteRelease> & Pick<SiteRelease, 'pluginName' | 'version' | 'date'>,
): SiteRelease {
  const displayNames: Record<string, string> = {
    'agy-review-board': 'AGY Review Board',
    'agy-todo': 'AGY Todo',
    'agy-project-manager': 'AGY Project Manager',
  };
  const tag = overrides.tag ?? `${overrides.pluginName}-v${overrides.version}`;
  return {
    id:
      overrides.id ?? `release-${overrides.pluginName}-v${overrides.version.replaceAll('.', '-')}`,
    pluginDisplayName:
      overrides.pluginDisplayName ?? displayNames[overrides.pluginName] ?? overrides.pluginName,
    tag,
    releaseUrl: overrides.releaseUrl ?? `https://github.com/ankemp/agy-plugins/releases/tag/${tag}`,
    summary: overrides.summary ?? `Release summary for ${tag}.`,
    highlights: overrides.highlights ?? [],
    details: overrides.details ?? [],
    hasUpgradeNotes: overrides.hasUpgradeNotes ?? false,
    ...overrides,
  };
}

const sampleReleases: AgyReleases = {
  releasesUrl: 'https://github.com/ankemp/agy-plugins/releases',
  totalCount: 10,
  includedCount: 8,
  entries: [
    makeRelease({
      pluginName: 'agy-review-board',
      version: '0.5.0',
      date: '2026-12-30',
      summary:
        'Adds **split diff** navigation with `Jump to Plan`, [docs](https://example.com/docs), <script>alert(1)</script>, and [bad](javascript:alert(1)).',
      highlights: [
        {
          text: 'Supports `5 scope pivots` in the sidebar.',
          children: ['Filters by `wave` and **worker**.'],
        },
      ],
      details: [
        {
          heading: 'Changes',
          kind: 'changes',
          paragraphs: ['Intro note with `config.json`.'],
          items: [
            {
              text: 'Updated diff header.',
              children: ['Preserves keyboard focus.'],
            },
          ],
        },
        {
          heading: 'Upgrade Notes',
          kind: 'upgradeNotes',
          paragraphs: [],
          items: [{ text: 'Reload the sidecar after upgrading.', children: [] }],
        },
      ],
      hasUpgradeNotes: true,
    }),
    makeRelease({
      pluginName: 'agy-todo',
      version: '1.1.0',
      date: '2026-12-28',
      summary: 'Includes **Bold `code` text** formatting.',
      details: [
        {
          heading: 'Changes',
          kind: 'changes',
          paragraphs: [],
          items: [{ text: 'Added Kanban board drag-and-drop.', children: [] }],
        },
      ],
      hasUpgradeNotes: false,
    }),
    makeRelease({
      pluginName: 'agy-project-manager',
      version: '0.3.0',
      date: '2026-12-26',
    }),
    makeRelease({
      pluginName: 'agy-review-board',
      version: '0.4.0',
      date: '2026-12-20',
    }),
    makeRelease({
      pluginName: 'agy-todo',
      version: '1.0.0',
      date: '2026-12-18',
    }),
    makeRelease({
      pluginName: 'agy-project-manager',
      version: '0.2.0',
      date: '2026-12-15',
    }),
    makeRelease({
      pluginName: 'agy-review-board',
      version: '0.3.0',
      date: '2026-12-10',
    }),
    makeRelease({
      pluginName: 'agy-todo',
      version: '0.9.0',
      date: '2026-12-05',
    }),
  ],
};

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

describe('renderPage', () => {
  it('renders single-line header navigation with brand wordmark, anchors, GitHub link, and theme toggle', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light'));
    const header = doc.querySelector('header');
    expect(header).not.toBeNull();

    const brand = header?.querySelector('.site-brand');
    expect(brand?.textContent?.trim()).toBe('agy-plugins');

    const navLinks = Array.from(header?.querySelectorAll('nav a') ?? []).map((el) => ({
      text: el.textContent?.trim(),
      href: el.getAttribute('href'),
    }));
    expect(navLinks).toEqual([
      { text: 'Review Board', href: '#review-board' },
      { text: 'Todo', href: '#todo' },
      { text: 'Project Manager', href: '#project-manager' },
      { text: 'Install', href: '#install' },
      { text: 'Releases', href: '#releases' },
    ]);

    const githubLink = header?.querySelector(`a[href="${sampleCatalog.repositoryUrl}"]`);
    expect(githubLink).not.toBeNull();

    const themeToggle = header?.querySelector<HTMLButtonElement>('[data-theme-toggle]');
    expect(themeToggle).not.toBeNull();
    expect(themeToggle?.getAttribute('aria-pressed')).toBe('false');
    expect(themeToggle?.getAttribute('aria-label')).toBe('Dark theme');
  });

  it('renders centered hero with concise supporting copy, single primary CTA, interactive workbench, and zero stat strip', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light'));
    const hero = doc.querySelector('.hero');
    expect(hero).not.toBeNull();

    const h1 = hero?.querySelector('h1');
    expect(h1?.textContent?.trim().length).toBeGreaterThan(0);

    const supporting = hero?.querySelector('.hero-subtitle');
    const words = (supporting?.textContent ?? '').trim().split(/\s+/).filter(Boolean);
    expect(words.length).toBeGreaterThan(0);
    expect(words.length).toBeLessThanOrEqual(25);

    const ctas = hero?.querySelectorAll('.btn-primary');
    expect(ctas?.length).toBe(1);
    expect(ctas?.[0]?.getAttribute('href')).toBe('#install');

    expect(hero?.querySelector('[data-wb]')).not.toBeNull();
    expect(hero?.querySelector('.hero-stats, .kpi-strip, .spec-strip')).toBeNull();
  });

  it('renders all 3 plugin deep-dive sections in canonical order with logos, theme-switched screenshots, metadata, and flat-archive CLI install blocks', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light'));
    const sections = Array.from(doc.querySelectorAll('section.plugin-section'));
    expect(sections.map((el) => el.id)).toEqual(['review-board', 'todo', 'project-manager']);

    const expected = [
      {
        id: 'review-board',
        name: 'agy-review-board',
        version: '0.5.0',
        sha256: '9fd87effc55862b57bec8de81cea7a01eeb36c532148f07aadde5830d47ec3a0',
        archive: 'agy-review-board-v0.5.0.zip',
        width: '1280',
        height: '800',
      },
      {
        id: 'todo',
        name: 'agy-todo',
        version: '1.1.0',
        sha256: '904cdc80bd8126d3076bb568f1cdf521240c37ee0f32cad5d9cfe4d7858c21a9',
        archive: 'agy-todo-v1.1.0.zip',
        width: '900',
        height: '800',
      },
      {
        id: 'project-manager',
        name: 'agy-project-manager',
        version: '0.3.0',
        sha256: '81a478930b24eda43d6db4fc65750bd43774000fe2f243a8e376e32403ae714b',
        archive: 'agy-project-manager-v0.3.0.zip',
        width: '1280',
        height: '800',
      },
    ];

    for (const item of expected) {
      const section = doc.getElementById(item.id);
      expect(section).not.toBeNull();

      const plugin = sampleCatalog.plugins.find((entry) => entry.name === item.name)!;
      const logoImg = section?.querySelector<HTMLImageElement>('img.plugin-logo');
      expect(logoImg?.getAttribute('src')).toBe(plugin.logoUrl);

      const screenshot = section?.querySelector<HTMLImageElement>('img[data-screenshot-plugin]');
      expect(screenshot?.getAttribute('data-screenshot-plugin')).toBe(item.name);
      expect(screenshot?.getAttribute('src')).toBe(
        `/agy-plugins/screenshots/${item.name}-light.webp`,
      );
      expect(screenshot?.getAttribute('data-light-src')).toBe(
        `/agy-plugins/screenshots/${item.name}-light.webp`,
      );
      expect(screenshot?.getAttribute('data-dark-src')).toBe(
        `/agy-plugins/screenshots/${item.name}-dark.webp`,
      );
      expect(screenshot?.getAttribute('width')).toBe(item.width);
      expect(screenshot?.getAttribute('height')).toBe(item.height);

      expect(section?.textContent).toContain(`v${item.version}`);
      expect(section?.textContent).toContain(item.sha256);

      const zipLink = section?.querySelector<HTMLAnchorElement>(`a[href="${plugin.zipUrl}"]`);
      expect(zipLink).not.toBeNull();

      const codeText = section?.querySelector('pre code')?.textContent ?? '';
      expect(codeText).toBe(plugin.installCommand);

      const osButtons = section?.querySelectorAll('[data-installer-platform]');
      expect(osButtons?.length).toBe(2);

      const copyBtn = section?.querySelector<HTMLButtonElement>(
        `[data-plugin-copy="${item.name}"]`,
      );
      expect(copyBtn?.getAttribute('data-copy-text')).toBe(plugin.installCommand);
    }
  });

  it('renders verified live capabilities for all three plugins', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light'));

    const reviewText = doc.getElementById('review-board')?.textContent ?? '';
    expect(reviewText).toContain('5 scope pivots');
    expect(reviewText).toContain('Stop hook');
    expect(reviewText.toLowerCase()).toContain('reveal slider');

    const todoText = doc.getElementById('todo')?.textContent ?? '';
    expect(todoText).toContain('CodeMirror 6');
    expect(todoText).toContain('13 MCP tools');
    expect(todoText).toContain('Kanban');
    expect(todoText).toContain('/todo');
    expect(todoText.toLowerCase()).toContain('worktrees');

    const pmText = doc.getElementById('project-manager')?.textContent ?? '';
    expect(pmText.toLowerCase()).toContain('read-only');
    expect(pmText).toContain('8-tool');
    expect(pmText).toContain('7 environment states');
    expect(pmText).toContain('app_get_cruft_details');
    expect(pmText.toLowerCase()).toContain('archived conversation');
  });

  it('renders Install & Verify section after #project-manager, #releases next, and #architecture last with prerequisites and 3-row table', () => {
    const doc = parseHtml(
      renderPage(sampleCatalog, '/agy-plugins/', 'light', 'unix', sampleReleases),
    );
    const mainSections = Array.from(doc.querySelectorAll('main > section')).map((el) => el.id);
    const pmIndex = mainSections.indexOf('project-manager');
    const installIndex = mainSections.indexOf('install');
    const releasesIndex = mainSections.indexOf('releases');
    const archIndex = mainSections.indexOf('architecture');

    expect(pmIndex).toBeGreaterThan(-1);
    expect(installIndex).toBe(pmIndex + 1);
    expect(releasesIndex).toBe(installIndex + 1);
    expect(archIndex).toBe(releasesIndex + 1);

    const installSection = doc.getElementById('install')!;
    expect(installSection.classList.contains('surface-band')).toBe(true);
    expect(doc.getElementById('releases')?.classList.contains('surface-band')).toBe(false);
    expect(doc.getElementById('architecture')?.classList.contains('surface-band')).toBe(true);
    expect(installSection.textContent).toContain('agy');
    expect(installSection.textContent).toContain('>=22.20.0');
    expect(installSection.textContent).toContain('install.sh');
    expect(installSection.textContent).toContain('install.ps1');

    const mainCmd = installSection.querySelector('[data-installer-command]')?.textContent;
    expect(mainCmd).toBe('curl -fsSL https://ankemp.github.io/agy-plugins/install.sh | bash');
    expect(
      installSection.querySelector('[data-installer-copy]')?.getAttribute('data-copy-text'),
    ).toBe(mainCmd);
    const sourceLink = installSection.querySelector('[data-installer-source]');
    expect(sourceLink?.getAttribute('href')).toBe(
      'https://github.com/ankemp/agy-plugins/blob/main/apps/site/public/install.sh',
    );
    expect(sourceLink?.textContent).toBe('View install.sh');

    const selectAll = installSection.querySelector<HTMLInputElement>(
      'thead input[type="checkbox"][data-installer-select-all]',
    );
    expect(selectAll).not.toBeNull();
    expect(installSection.querySelector<HTMLButtonElement>('[data-installer-clear]')?.hidden).toBe(
      true,
    );

    const tableScroll = installSection.querySelector('.table-scroll');
    expect(tableScroll?.getAttribute('tabindex')).toBe('0');
    expect(tableScroll?.getAttribute('role')).toBe('region');

    const rows = Array.from(installSection.querySelectorAll('tbody tr'));
    expect(rows.length).toBe(3);

    const targets = [
      '#install-agy-review-board',
      '#install-agy-todo',
      '#install-agy-project-manager',
    ];
    rows.forEach((row, index) => {
      const plugin = [sampleCatalog.plugins[2], sampleCatalog.plugins[1], sampleCatalog.plugins[0]][
        index
      ];
      expect(row.querySelector(`input[data-plugin-select="${plugin.name}"]`)).not.toBeNull();
      expect(row.textContent).toContain(plugin.displayName);
      expect(row.textContent).toContain(`v${plugin.version}`);
      const versionLink = row.querySelector<HTMLAnchorElement>(
        `a[href="${sampleCatalog.releasesUrl}/tag/${plugin.name}-v${plugin.version}"]`,
      );
      expect(versionLink?.textContent?.trim()).toBe(`v${plugin.version}`);
      expect(versionLink?.getAttribute('target')).toBe('_blank');
      expect(versionLink?.getAttribute('rel')).toBe('noopener noreferrer');
      expect(row.querySelector(`a[href="${plugin.zipUrl}"]`)).not.toBeNull();
      expect(row.querySelector(`[data-copy-text="${plugin.sha256}"]`)).not.toBeNull();
      expect(row.querySelector(`a[href="${targets[index]}"]`)).not.toBeNull();
    });

    const manualDetails = installSection.querySelector('details.manual-install');
    expect(manualDetails).not.toBeNull();
    expect(
      manualDetails?.querySelector(
        'a[href="https://github.com/ankemp/agy-plugins/blob/main/apps/site/public/install.sh"]',
      ),
    ).not.toBeNull();
    expect(
      manualDetails?.querySelector(
        'a[href="https://github.com/ankemp/agy-plugins/blob/main/apps/site/public/install.ps1"]',
      ),
    ).not.toBeNull();
    expect(manualDetails?.textContent).toContain('gh attestation verify');
    expect(manualDetails?.textContent).toContain('plugin.json');
  });

  it('renders shared screen-reader copy live region exactly once and keeps copy hygiene clean', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light'));

    const statusRegions = doc.querySelectorAll('[data-copy-status]');
    expect(statusRegions.length).toBe(1);
    expect(statusRegions[0].classList.contains('sr-only')).toBe(true);
    expect(statusRegions[0].getAttribute('role')).toBe('status');
    expect(statusRegions[0].getAttribute('aria-live')).toBe('polite');

    expect(doc.querySelectorAll('.eyebrow, .kicker').length).toBe(0);

    const renderedText = doc.body.textContent ?? '';
    expect(renderedText).not.toContain('\u2014');
    expect(renderedText).not.toContain(' \u2013 ');
  });

  it('uses dark screenshots and pressed toggle when initialTheme is dark', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'dark'));
    const toggle = doc.querySelector<HTMLButtonElement>('[data-theme-toggle]');
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');
    expect(toggle?.getAttribute('aria-label')).toBe('Dark theme');

    const screenshots = Array.from(
      doc.querySelectorAll<HTMLImageElement>('img[data-screenshot-plugin]'),
    );
    expect(screenshots.length).toBe(3);
    for (const img of screenshots) {
      expect(img.getAttribute('src')).toBe(img.getAttribute('data-dark-src'));
    }
  });

  it('pre-selects Windows tabs and PowerShell commands when initialPlatform is windows', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light', 'windows'));

    const winButtons = Array.from(
      doc.querySelectorAll<HTMLButtonElement>('[data-installer-platform="windows"]'),
    );
    expect(winButtons.length).toBe(4);
    for (const btn of winButtons) {
      expect(btn.getAttribute('aria-pressed')).toBe('true');
    }

    const unixButtons = Array.from(
      doc.querySelectorAll<HTMLButtonElement>('[data-installer-platform="unix"]'),
    );
    for (const btn of unixButtons) {
      expect(btn.getAttribute('aria-pressed')).toBe('false');
    }

    const installSection = doc.getElementById('install');
    expect(installSection?.querySelector('[data-installer-command]')?.textContent).toBe(
      'irm https://ankemp.github.io/agy-plugins/install.ps1 | iex',
    );
    const sourceLink = installSection?.querySelector('[data-installer-source]');
    expect(sourceLink?.getAttribute('href')).toBe(
      'https://github.com/ankemp/agy-plugins/blob/main/apps/site/public/install.ps1',
    );
    expect(sourceLink?.textContent).toBe('View install.ps1');

    for (const plugin of sampleCatalog.plugins) {
      expect(doc.querySelector(`[data-plugin-command="${plugin.name}"]`)?.textContent).toBe(
        `& ([scriptblock]::Create((irm https://ankemp.github.io/agy-plugins/install.ps1))) ${plugin.name}`,
      );
    }
  });

  it('normalizes missing trailing slash on baseUrl for hero and brand assets', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins', 'light'));
    const brandMark = doc.querySelector<HTMLImageElement>('.brand-mark');
    expect(brandMark?.getAttribute('src')).toBe('/agy-plugins/brand/astro-plug.webp');

    const farLayer = doc.querySelector<HTMLImageElement>('.parallax-far');
    expect(farLayer?.getAttribute('src')).toBe('/agy-plugins/parallax/hero-bay-far.webp');

    const mascot = doc.querySelector<HTMLImageElement>('.orbit-mascot img');
    expect(mascot?.getAttribute('src')).toBe('/agy-plugins/brand/astro-plug.webp');

    const nearLayer = doc.querySelector<HTMLImageElement>('.parallax-near');
    expect(nearLayer?.getAttribute('src')).toBe('/agy-plugins/parallax/hero-bay-near.webp');
  });

  it('renders accessible hero-kit group and calibrated parallax attributes', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light'));

    const heroKit = doc.querySelector('.hero-kit');
    expect(heroKit?.getAttribute('role')).toBe('group');
    expect(heroKit?.getAttribute('aria-label')).toBe('Included plugins');

    const farLayer = doc.querySelector('.parallax-far');
    expect(farLayer?.getAttribute('data-parallax-scale')).toBe('1.14');
    expect(farLayer?.getAttribute('data-parallax-scroll')).toBe('0.06');

    const nearLayer = doc.querySelector('.parallax-near');
    expect(nearLayer?.getAttribute('width')).toBe('3840');
    expect(nearLayer?.getAttribute('height')).toBe('2160');
    expect(nearLayer?.getAttribute('data-parallax-scroll')).toBe('-0.22');

    const nearScroll = Number(nearLayer?.getAttribute('data-parallax-scroll'));
    const orbitLayers = Array.from(doc.querySelectorAll('.hero-kit [data-parallax-layer]'));
    expect(orbitLayers.length).toBe(4);
    for (const el of orbitLayers) {
      const scroll = Number(el.getAttribute('data-parallax-scroll'));
      expect(Math.abs(nearScroll)).toBeGreaterThan(Math.abs(scroll));
    }
  });

  it('links .plugin-meta versions to exact #releases anchors or GitHub tag URLs for patch releases', () => {
    const patchCatalog: AgyCatalog = {
      ...sampleCatalog,
      plugins: sampleCatalog.plugins.map((plugin) =>
        plugin.name === 'agy-review-board' ? { ...plugin, version: '0.5.1' } : plugin,
      ),
    };
    const doc = parseHtml(
      renderPage(patchCatalog, '/agy-plugins/', 'light', 'unix', sampleReleases),
    );

    const reviewMetaLink = doc.querySelector<HTMLAnchorElement>('#review-board .plugin-meta a');
    expect(reviewMetaLink?.textContent?.trim()).toBe('v0.5.1');
    expect(reviewMetaLink?.getAttribute('href')).toBe(
      `${sampleCatalog.releasesUrl}/tag/agy-review-board-v0.5.1`,
    );
    expect(reviewMetaLink?.getAttribute('target')).toBe('_blank');
    expect(reviewMetaLink?.getAttribute('rel')).toBe('noopener noreferrer');

    const todoMetaLink = doc.querySelector<HTMLAnchorElement>('#todo .plugin-meta a');
    expect(todoMetaLink?.textContent?.trim()).toBe('v1.1.0');
    expect(todoMetaLink?.getAttribute('href')).toBe('#release-agy-todo-v1-1-0');

    const pmMetaLink = doc.querySelector<HTMLAnchorElement>('#project-manager .plugin-meta a');
    expect(pmMetaLink?.textContent?.trim()).toBe('v0.3.0');
    expect(pmMetaLink?.getAttribute('href')).toBe('#release-agy-project-manager-v0-3-0');
  });

  it('renders #releases feed with filter controls, progressive disclosure, inline markdown, and XSS escaping', () => {
    const doc = parseHtml(
      renderPage(sampleCatalog, '/agy-plugins/', 'light', 'unix', sampleReleases),
    );
    const section = doc.getElementById('releases');
    expect(section).not.toBeNull();
    expect(section?.querySelector('h2')?.textContent?.trim()).toBe('Recent releases');
    expect(section?.querySelectorAll('.eyebrow, .kicker').length).toBe(0);

    const filterBtns = Array.from(
      section?.querySelectorAll<HTMLButtonElement>('[data-release-filter]') ?? [],
    ).map((btn) => ({
      value: btn.getAttribute('data-release-filter'),
      label: btn.textContent?.trim(),
      pressed: btn.getAttribute('aria-pressed'),
    }));
    expect(filterBtns).toEqual([
      { value: 'all', label: 'All', pressed: 'true' },
      { value: 'agy-review-board', label: 'Review Board', pressed: 'false' },
      { value: 'agy-todo', label: 'Todo', pressed: 'false' },
      { value: 'agy-project-manager', label: 'Project Manager', pressed: 'false' },
    ]);

    expect(section?.querySelector('[data-releases-count]')?.textContent?.trim()).toBe(
      'Showing 6 of 8 releases',
    );

    const entries = Array.from(
      section?.querySelectorAll<HTMLElement>('[data-release-entry]') ?? [],
    );
    expect(entries.length).toBe(8);
    expect(entries.slice(0, 6).every((el) => !el.hidden)).toBe(true);
    expect(entries.slice(6).every((el) => el.hidden)).toBe(true);

    const toggle = section?.querySelector<HTMLButtonElement>('[data-releases-toggle]');
    expect(toggle?.hidden).toBe(false);
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent?.trim()).toBe('Show all 8 releases');

    const first = entries[0];
    expect(first.id).toBe('release-agy-review-board-v0-5-0');
    expect(first.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-30');
    expect(first.querySelector('time')?.textContent?.trim()).toBe('Dec 30, 2026');
    const firstLink = first.querySelector<HTMLAnchorElement>('.release-entry-link');
    expect(firstLink?.getAttribute('href')).toBe(sampleReleases.entries[0].releaseUrl);
    expect(firstLink?.getAttribute('target')).toBe('_blank');
    expect(firstLink?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(firstLink?.textContent?.trim()).toBe('GitHub release');
    expect(first.querySelector('.release-entry-summary strong')?.textContent).toBe('split diff');
    expect(first.querySelector('.release-entry-summary code')?.textContent).toBe('Jump to Plan');
    expect(
      first.querySelector('.release-entry-summary a[href="https://example.com/docs"]')?.textContent,
    ).toBe('docs');
    expect(first.querySelector('script')).toBeNull();
    expect(first.querySelector('.release-entry-summary')?.textContent).toContain(
      '<script>alert(1)</script>',
    );
    expect(first.querySelector('a[href^="javascript:"]')).toBeNull();

    expect(first.querySelector('.release-highlights .release-sublist')).not.toBeNull();
    const firstDetails = first.querySelector('details.release-details');
    expect(firstDetails?.querySelector('summary')?.textContent?.trim()).toBe(
      'Full changes and upgrade notes',
    );
    expect(firstDetails?.textContent).toContain('Intro note with config.json.');
    expect(firstDetails?.textContent).toContain('Preserves keyboard focus.');

    expect(entries[1].querySelector('.release-entry-summary')?.innerHTML).toContain(
      '<strong>Bold <code>code</code> text</strong>',
    );
    const secondDetails = entries[1].querySelector('details.release-details');
    expect(secondDetails?.querySelector('summary')?.textContent?.trim()).toBe('Full changes');

    expect(entries[2].querySelector('details.release-details')).toBeNull();

    const footerLink = section?.querySelector<HTMLAnchorElement>(
      `.releases-footer a[href="${sampleReleases.releasesUrl}"]`,
    );
    expect(footerLink?.textContent?.trim()).toBe('View all releases and patch notes on GitHub');
    expect(footerLink?.getAttribute('target')).toBe('_blank');
    expect(footerLink?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('uses releaseUrl from matching release entry with a tag override in table.release-table', () => {
    const overrideUrl = 'https://github.com/ankemp/agy-plugins/releases/tag/v0.1.0';
    const overrideReleases: AgyReleases = {
      ...sampleReleases,
      entries: sampleReleases.entries.map((entry) =>
        entry.pluginName === 'agy-todo' && entry.version === '1.1.0'
          ? { ...entry, tag: 'v0.1.0', releaseUrl: overrideUrl }
          : entry,
      ),
    };
    const doc = parseHtml(
      renderPage(sampleCatalog, '/agy-plugins/', 'light', 'unix', overrideReleases),
    );
    const tableVersionLink = Array.from(
      doc.querySelectorAll<HTMLAnchorElement>('table.release-table tbody tr a'),
    ).find((link) => link.textContent?.trim() === 'v1.1.0');
    expect(tableVersionLink?.getAttribute('href')).toBe(overrideUrl);
  });

  it('renders a clean empty-state fallback when releases are omitted or empty', () => {
    const doc = parseHtml(renderPage(sampleCatalog, '/agy-plugins/', 'light'));
    const section = doc.getElementById('releases');
    expect(section).not.toBeNull();
    expect(section?.querySelector('h2')?.textContent?.trim()).toBe('Recent releases');
    expect(section?.querySelector('[data-release-entry]')).toBeNull();
    expect(section?.querySelector(`a[href="${sampleCatalog.releasesUrl}"]`)).not.toBeNull();
  });
});
