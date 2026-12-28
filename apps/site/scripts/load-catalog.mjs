import fs from 'node:fs';
import path from 'node:path';

const PLUGIN_NAME_RE = /^[a-z0-9-]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const XML_PROLOG_RE = /^\s*<\?xml[^?]*\?>\s*/i;

export const DEFAULT_SITE_ORIGIN = 'https://ankemp.github.io';

/**
 * Normalizes a Vite base URL path so it begins and ends with `/`.
 * Returns `'/'` for empty or root inputs, and defaults to `'/agy-plugins/'`.
 *
 * @param {string} [rawBase='/agy-plugins/']
 * @returns {string}
 */
export function normalizeBase(rawBase = '/agy-plugins/') {
  const trimmed = String(rawBase).trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

/**
 * Normalizes the site origin without a trailing slash.
 *
 * @param {string} [rawOrigin]
 * @returns {string}
 */
export function normalizeOrigin(rawOrigin = process.env.SITE_ORIGIN ?? DEFAULT_SITE_ORIGIN) {
  const trimmed = String(rawOrigin).trim();
  if (!trimmed) {
    return DEFAULT_SITE_ORIGIN;
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Builds the absolute URL for a hosted platform installer script.
 *
 * @param {'unix' | 'windows'} platform
 * @param {string} [base='/agy-plugins/']
 * @param {string} [origin=DEFAULT_SITE_ORIGIN]
 * @returns {string}
 */
export function buildInstallerUrl(platform, base = '/agy-plugins/', origin = DEFAULT_SITE_ORIGIN) {
  const scriptName = platform === 'windows' ? 'install.ps1' : 'install.sh';
  return `${normalizeOrigin(origin)}${normalizeBase(base)}${scriptName}`;
}

/**
 * Builds the single-line Windows PowerShell installer command for a plugin.
 *
 * @param {string} name
 * @param {string} [installerUrl]
 * @returns {string}
 */
export function buildWindowsInstallCommand(name, installerUrl = buildInstallerUrl('windows')) {
  return `& ([scriptblock]::Create((irm ${installerUrl}))) ${name}`;
}

/**
 * Builds the single-line CLI install command for a plugin via the hosted installer.
 *
 * @param {{ name: string; installerUrl?: string }} plugin
 * @returns {string}
 */
export function buildInstallCommand({ name, installerUrl = buildInstallerUrl('unix') }) {
  return `curl -fsSL ${installerUrl} | bash -s -- ${name}`;
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${message}`);
  }
}

function loadSvgDataUri(pluginDir, logoRelPath, pluginName) {
  const resolvedPluginDir = path.resolve(pluginDir);
  const logoPath = path.resolve(resolvedPluginDir, logoRelPath);
  const relativeCheck = path.relative(resolvedPluginDir, logoPath);
  if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
    throw new Error(`Plugin "${pluginName}" logo path escapes plugin directory: ${logoRelPath}`);
  }
  if (!fs.existsSync(logoPath)) {
    throw new Error(`Missing logo SVG for plugin "${pluginName}": ${logoRelPath} (${logoPath})`);
  }
  const rawSvg = fs.readFileSync(logoPath, 'utf8');
  const trimmedSvg = rawSvg.replace(XML_PROLOG_RE, '').trim();
  if (!trimmedSvg.startsWith('<svg')) {
    throw new Error(
      `Plugin "${pluginName}" logo file must have an <svg> root element: ${logoPath}`,
    );
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmedSvg)}`;
}

/**
 * Loads and validates the build-time plugin catalog from `marketplace.json`,
 * each `plugins/<name>/plugin.json`, and each plugin's SVG logo.
 *
 * `marketplace.json` is authoritative for `version`, `source.url`, and `source.sha256`.
 * `plugin.json.version` may differ during the two-commit release window.
 *
 * @param {string} repoRoot
 */
export function loadCatalog(repoRoot, rawBase = process.env.SITE_BASE ?? '/agy-plugins/') {
  const base = normalizeBase(rawBase);
  const origin = normalizeOrigin(process.env.SITE_ORIGIN ?? DEFAULT_SITE_ORIGIN);
  const installerUrls = {
    unix: buildInstallerUrl('unix', base, origin),
    windows: buildInstallerUrl('windows', base, origin),
  };

  const marketplacePath = path.join(repoRoot, 'marketplace.json');
  const marketplace = readJsonFile(marketplacePath, 'marketplace.json');

  if (!Array.isArray(marketplace.plugins) || marketplace.plugins.length === 0) {
    throw new Error('marketplace.json must define a non-empty "plugins" array.');
  }

  const owner =
    typeof marketplace.owner?.name === 'string' && marketplace.owner.name.trim()
      ? marketplace.owner.name.trim()
      : 'ankemp';

  const plugins = marketplace.plugins.map((entry, index) => {
    const label = `marketplace.json plugins[${index}]`;
    const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
    if (!PLUGIN_NAME_RE.test(name)) {
      throw new Error(`Invalid plugin name in ${label}: "${name}"`);
    }

    const version = typeof entry?.version === 'string' ? entry.version.trim() : '';
    if (!version) {
      throw new Error(`Missing release version for plugin "${name}" in ${label}`);
    }

    const zipUrl = typeof entry?.source?.url === 'string' ? entry.source.url.trim() : '';
    if (!zipUrl.startsWith('https://')) {
      throw new Error(
        `Plugin "${name}" source.url must start with https:// (received "${zipUrl}")`,
      );
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(zipUrl);
    } catch {
      throw new Error(`Plugin "${name}" has invalid source.url: "${zipUrl}"`);
    }

    const archiveName = path.posix.basename(parsedUrl.pathname);
    if (!archiveName.endsWith('.zip')) {
      throw new Error(
        `Plugin "${name}" source.url archive must end in .zip (received "${archiveName}")`,
      );
    }

    const sha256 = typeof entry?.source?.sha256 === 'string' ? entry.source.sha256.trim() : '';
    if (!SHA256_RE.test(sha256)) {
      throw new Error(
        `Plugin "${name}" source.sha256 must be a 64-character hex string (received "${sha256}")`,
      );
    }

    const pluginDir = path.join(repoRoot, 'plugins', name);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    const manifest = readJsonFile(manifestPath, `plugins/${name}/plugin.json`);

    const logoRelPath =
      typeof manifest?.logo === 'string' && manifest.logo.trim()
        ? manifest.logo.trim()
        : 'assets/logo.svg';
    const logoDataUri = loadSvgDataUri(pluginDir, logoRelPath, name);

    const displayName =
      typeof manifest?.displayName === 'string' && manifest.displayName.trim()
        ? manifest.displayName.trim()
        : name;

    const description =
      typeof entry?.description === 'string' && entry.description.trim()
        ? entry.description.trim()
        : typeof manifest?.description === 'string'
          ? manifest.description.trim()
          : '';

    const author =
      typeof manifest?.author === 'string' && manifest.author.trim()
        ? manifest.author.trim()
        : owner;

    const suggestedPrompts = Array.isArray(manifest?.suggestedPrompts)
      ? manifest.suggestedPrompts.filter((prompt) => typeof prompt === 'string' && prompt.trim())
      : [];

    const installCommand = buildInstallCommand({
      name,
      installerUrl: installerUrls.unix,
    });

    return {
      name,
      displayName,
      version,
      description,
      zipUrl,
      sha256,
      archiveName,
      installCommand,
      logoDataUri,
      author,
      suggestedPrompts,
    };
  });

  return {
    marketplaceName:
      typeof marketplace.name === 'string' && marketplace.name.trim()
        ? marketplace.name.trim()
        : 'ankemp-agy-plugins',
    owner,
    repositoryUrl: 'https://github.com/ankemp/agy-plugins',
    releasesUrl: 'https://github.com/ankemp/agy-plugins/releases',
    marketplaceRawUrl: 'https://raw.githubusercontent.com/ankemp/agy-plugins/main/marketplace.json',
    installerUrls,
    plugins,
  };
}
