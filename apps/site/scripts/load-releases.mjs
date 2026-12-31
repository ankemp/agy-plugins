import fs from 'node:fs';
import path from 'node:path';
import { compareSemver, parseChangelog } from '../../../scripts/lib/changelog.mjs';
import { loadCatalog } from './load-catalog.mjs';

export const PLUGIN_ORDER = ['agy-review-board', 'agy-todo', 'agy-project-manager'];

/**
 * @param {{ patch: number; isPrerelease: boolean }} entry
 * @returns {boolean}
 */
export function isSiteVisibleRelease(entry) {
  return entry.patch === 0 && !entry.isPrerelease;
}

/**
 * @param {string} pluginName
 * @param {string} version
 * @returns {string}
 */
export function toReleaseAnchorId(pluginName, version) {
  return `release-${pluginName}-v${version.replace(/[^a-z0-9]+/gi, '-')}`;
}

function getPluginOrderIndex(pluginName) {
  const index = PLUGIN_ORDER.indexOf(pluginName);
  return index === -1 ? PLUGIN_ORDER.length : index;
}

function compareEntries(a, b) {
  if (a.date !== b.date) {
    return a.date > b.date ? -1 : 1;
  }
  const orderA = getPluginOrderIndex(a.pluginName);
  const orderB = getPluginOrderIndex(b.pluginName);
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  if (a.pluginName !== b.pluginName) {
    return a.pluginName < b.pluginName ? -1 : 1;
  }
  return compareSemver(b.version, a.version);
}

/**
 * Loads, validates, filters, and sorts build-time release notes from each
 * catalog plugin's `CHANGELOG.md`.
 *
 * @param {string} repoRoot
 * @param {ReturnType<typeof loadCatalog>} [catalog]
 */
export function loadReleases(repoRoot, catalog = loadCatalog(repoRoot)) {
  let totalCount = 0;
  const entries = [];

  for (const plugin of catalog.plugins) {
    const changelogPath = path.join(repoRoot, 'plugins', plugin.name, 'CHANGELOG.md');
    if (!fs.existsSync(changelogPath)) {
      throw new Error(`Missing CHANGELOG.md for plugin "${plugin.name}": ${changelogPath}`);
    }

    const markdown = fs.readFileSync(changelogPath, 'utf8');
    const parsed = parseChangelog(markdown, {
      pluginName: plugin.name,
      filePath: changelogPath,
    });

    totalCount += parsed.entries.length;

    for (const entry of parsed.entries) {
      if (compareSemver(entry.version, plugin.version) > 0) {
        continue;
      }
      if (!isSiteVisibleRelease(entry)) {
        continue;
      }

      const highlights = [];
      const details = [];
      for (const section of entry.sections) {
        if (section.kind === 'highlights') {
          highlights.push(...section.items);
        } else {
          details.push({
            heading: section.heading,
            kind: section.kind,
            items: section.items,
            paragraphs: section.paragraphs,
          });
        }
      }

      entries.push({
        id: toReleaseAnchorId(plugin.name, entry.version),
        pluginName: plugin.name,
        pluginDisplayName: plugin.displayName,
        version: entry.version,
        date: entry.date,
        tag: entry.tag,
        releaseUrl: `${catalog.releasesUrl}/tag/${entry.tag}`,
        summary: entry.summary,
        highlights,
        details,
        hasUpgradeNotes: details.some((section) => section.kind === 'upgradeNotes'),
      });
    }
  }

  entries.sort(compareEntries);

  return {
    releasesUrl: catalog.releasesUrl,
    totalCount,
    includedCount: entries.length,
    entries,
  };
}
