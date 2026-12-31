import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCatalog, normalizeBase } from './load-catalog.mjs';
import { loadReleases } from './load-releases.mjs';

const __dirname = import.meta.dirname;
const siteRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(siteRoot, '../..');
const distRoot = path.join(repoRoot, 'dist', 'site');

const LEAKED_RELEASE_ANCHOR_PATTERN =
  /\brelease-[a-z0-9-]+-v\d+-\d+-(?:(?!0\b)\d+[a-z0-9-]*|0-[a-z0-9-]+)/i;

function collectReleaseProseStrings(releases) {
  const strings = [];
  const pushString = (value) => {
    if (typeof value === 'string' && value.length > 0) {
      strings.push(value);
    }
  };
  const pushItems = (items) => {
    if (!Array.isArray(items)) {
      return;
    }
    for (const item of items) {
      if (typeof item === 'string') {
        pushString(item);
        continue;
      }
      pushString(item?.text);
      if (Array.isArray(item?.children)) {
        for (const child of item.children) {
          pushString(child);
        }
      }
    }
  };

  for (const entry of releases?.entries ?? []) {
    pushString(entry?.summary);
    pushItems(entry?.highlights);
    for (const section of entry?.details ?? []) {
      if (Array.isArray(section?.paragraphs)) {
        for (const paragraph of section.paragraphs) {
          pushString(paragraph);
        }
      }
      pushItems(section?.items);
    }
  }

  return strings;
}

export function stripSerializedReleaseProse(source, releases) {
  const candidateForms = new Set();
  for (const text of collectReleaseProseStrings(releases)) {
    candidateForms.add(text);
    const jsonForm = JSON.stringify(text).slice(1, -1);
    candidateForms.add(jsonForm);
    candidateForms.add(jsonForm.replaceAll('\\"', '"').replaceAll("'", "\\'"));
    candidateForms.add(
      jsonForm.replaceAll('\\"', '"').replaceAll('`', '\\`').replaceAll('${', '\\${'),
    );
  }

  const orderedForms = Array.from(candidateForms)
    .filter((form) => form.length > 0)
    .sort((a, b) => b.length - a.length);

  let sanitized = source;
  for (const form of orderedForms) {
    sanitized = sanitized.replaceAll(form, '');
  }
  return sanitized;
}

export function findLeakedReleaseAnchor(source) {
  const match = LEAKED_RELEASE_ANCHOR_PATTERN.exec(source);
  return match ? match[0] : null;
}

function walkFiles(dirPath, filterFn, acc = []) {
  if (!fs.existsSync(dirPath)) {
    return acc;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, filterFn, acc);
    } else if (!filterFn || filterFn(fullPath)) {
      acc.push(fullPath);
    }
  }
  return acc;
}

function isExternalOrInlineRef(ref) {
  return (
    ref.startsWith('http://') ||
    ref.startsWith('https://') ||
    ref.startsWith('#') ||
    ref.startsWith('mailto:') ||
    ref.startsWith('data:')
  );
}

function readWebpDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  if (
    buf.length < 30 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return null;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return { width, height };
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const b1 = buf[21];
    const b2 = buf[22];
    const b3 = buf[23];
    const b4 = buf[24];
    const width = 1 + (((b2 & 0x3f) << 8) | b1);
    const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
    return { width, height };
  }
  if (
    chunk === 'VP8 ' &&
    buf.length >= 30 &&
    buf[23] === 0x9d &&
    buf[24] === 0x01 &&
    buf[25] === 0x2a
  ) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  return null;
}

const EXPECTED_SCREENSHOT_DIMENSIONS = {
  'agy-review-board': { width: 1280, height: 800 },
  'agy-todo': { width: 900, height: 800 },
  'agy-project-manager': { width: 1280, height: 800 },
};

function main() {
  const base = normalizeBase(process.env.SITE_BASE ?? '/agy-plugins/');
  const errors = [];

  function fail(message) {
    errors.push(message);
  }

  function assertNonEmptyFile(filePath, label) {
    if (!fs.existsSync(filePath)) {
      fail(`Missing ${label}: ${path.relative(repoRoot, filePath)}`);
      return false;
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      fail(`Empty ${label}: ${path.relative(repoRoot, filePath)}`);
      return false;
    }
    return true;
  }

  const catalog = loadCatalog(repoRoot);
  const releases = loadReleases(repoRoot, catalog);
  const indexHtmlPath = path.join(distRoot, 'index.html');

  if (assertNonEmptyFile(indexHtmlPath, 'built index.html')) {
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');

    const attrRegex = /\b(?:src|href)\s*=\s*"([^"]+)"/gi;
    for (const match of indexHtml.matchAll(attrRegex)) {
      const rawRef = match[1].trim();
      if (!rawRef || isExternalOrInlineRef(rawRef)) {
        continue;
      }
      if (!rawRef.startsWith(base)) {
        fail(
          `Local asset ref "${rawRef}" in dist/site/index.html does not start with base "${base}"`,
        );
        continue;
      }
      const cleanRef = rawRef.split(/[?#]/, 1)[0];
      const relPath = cleanRef.slice(base.length);
      const resolvedPath = path.resolve(distRoot, relPath);
      if (!resolvedPath.startsWith(distRoot + path.sep) && resolvedPath !== distRoot) {
        fail(`Local asset ref "${rawRef}" escapes dist/site/`);
        continue;
      }
      assertNonEmptyFile(resolvedPath, `asset referenced by index.html (${rawRef})`);
    }

    assertNonEmptyFile(path.join(distRoot, 'favicon.svg'), 'dist/site/favicon.svg');

    const expectedStaticWebps = [
      { relPath: path.join('brand', 'astro-plug.webp'), width: 512, height: 512 },
      { relPath: path.join('parallax', 'hero-bay-far.webp'), width: 1920, height: 1080 },
      { relPath: path.join('parallax', 'hero-bay-near.webp'), width: 3840, height: 2160 },
    ];
    for (const asset of expectedStaticWebps) {
      const assetPath = path.join(distRoot, asset.relPath);
      if (assertNonEmptyFile(assetPath, `dist/site/${asset.relPath.replaceAll('\\', '/')}`)) {
        const actualDims = readWebpDimensions(assetPath);
        if (!actualDims) {
          fail(`Could not parse WebP dimensions for ${path.relative(repoRoot, assetPath)}`);
        } else if (actualDims.width !== asset.width || actualDims.height !== asset.height) {
          fail(
            `Unexpected dimensions for ${asset.relPath.replaceAll('\\', '/')}: got ${actualDims.width}x${actualDims.height}, expected ${asset.width}x${asset.height}`,
          );
        }
      }
    }

    const unixInstallerPath = path.join(distRoot, 'install.sh');
    if (assertNonEmptyFile(unixInstallerPath, 'dist/site/install.sh')) {
      const unixScript = fs.readFileSync(unixInstallerPath, 'utf8');
      if (!unixScript.startsWith('#!/usr/bin/env bash\n')) {
        fail('dist/site/install.sh must begin with #!/usr/bin/env bash');
      }
    }

    const windowsInstallerPath = path.join(distRoot, 'install.ps1');
    if (assertNonEmptyFile(windowsInstallerPath, 'dist/site/install.ps1')) {
      const windowsBytes = fs.readFileSync(windowsInstallerPath);
      if (!windowsBytes.every((byte) => byte <= 0x7f)) {
        fail('dist/site/install.ps1 must contain only ASCII characters for PowerShell 5.1 safety');
      }
      const windowsScript = windowsBytes.toString('ascii');
      for (const marker of ['param(', 'Get-FileHash', 'Expand-Archive']) {
        if (!windowsScript.includes(marker)) {
          fail(`dist/site/install.ps1 is missing required token "${marker}"`);
        }
      }
    }

    const requiredPlugins = ['agy-review-board', 'agy-todo', 'agy-project-manager'];
    for (const pluginName of requiredPlugins) {
      const expectedDims = EXPECTED_SCREENSHOT_DIMENSIONS[pluginName];
      for (const theme of ['light', 'dark']) {
        const shotPath = path.join(distRoot, 'screenshots', `${pluginName}-${theme}.webp`);
        if (
          assertNonEmptyFile(shotPath, `screenshot ${pluginName}-${theme}.webp`) &&
          expectedDims
        ) {
          const actualDims = readWebpDimensions(shotPath);
          if (!actualDims) {
            fail(`Could not parse WebP dimensions for ${path.relative(repoRoot, shotPath)}`);
          } else if (
            actualDims.width !== expectedDims.width ||
            actualDims.height !== expectedDims.height
          ) {
            fail(
              `Unexpected dimensions for ${pluginName}-${theme}.webp: got ${actualDims.width}x${actualDims.height}, expected ${expectedDims.width}x${expectedDims.height}`,
            );
          }
        }
      }
    }

    const jsFiles = walkFiles(distRoot, (file) => file.endsWith('.js'));
    const cssFiles = walkFiles(distRoot, (file) => file.endsWith('.css'));

    let combinedHtmlAndJs = indexHtml;
    for (const jsFile of jsFiles) {
      const content = fs.readFileSync(jsFile, 'utf8');
      combinedHtmlAndJs += `\n${content}`;

      const sanitizedContent = stripSerializedReleaseProse(content, releases);
      if (base !== '/' && /["'`]\/(?:screenshots|assets|brand|parallax)\//.test(sanitizedContent)) {
        fail(`Unprefixed root-absolute asset literal found in ${path.relative(repoRoot, jsFile)}`);
      }
      if (content.includes('data:image/png;base64,')) {
        fail(
          `Inlined base64 PNG data URI found in ${path.relative(repoRoot, jsFile)} (plugin logos must be emitted as hashed assets)`,
        );
      }
    }

    const sanitizedCombined = stripSerializedReleaseProse(combinedHtmlAndJs, releases);
    if (/node_modules[\\/]/.test(sanitizedCombined)) {
      fail('Leaked node_modules path/import reference detected in built dist/site HTML/JS');
    }

    const leakedAnchor = findLeakedReleaseAnchor(combinedHtmlAndJs);
    if (leakedAnchor) {
      fail(`Leaked patch/prerelease release anchor ID found in built bundle: "${leakedAnchor}"`);
    }

    for (const plugin of catalog.plugins) {
      if (!combinedHtmlAndJs.includes(plugin.version)) {
        fail(`Built bundle missing version "${plugin.version}" for ${plugin.name}`);
      }
      if (!combinedHtmlAndJs.includes(plugin.zipUrl)) {
        fail(`Built bundle missing release zipUrl "${plugin.zipUrl}" for ${plugin.name}`);
      }
      if (!combinedHtmlAndJs.includes(plugin.sha256)) {
        fail(`Built bundle missing sha256 "${plugin.sha256}" for ${plugin.name}`);
      }
      if (!combinedHtmlAndJs.includes(plugin.installCommand)) {
        fail(
          `Built bundle missing installer command "${plugin.installCommand}" for ${plugin.name}`,
        );
      }
    }
    if (!combinedHtmlAndJs.includes('install.ps1')) {
      fail('Built bundle missing Windows installer reference "install.ps1"');
    }

    if (releases.entries.length === 0) {
      fail('Expected at least one major or minor release entry from loadReleases()');
    }
    if (!combinedHtmlAndJs.includes('id="releases"')) {
      fail('Built bundle missing #releases section ("id=\\"releases\\"")');
    }
    if (!releases.entries.every((entry) => /^\d+\.\d+\.0$/.test(entry.version))) {
      fail('Built releases contain a non-major/minor version (expected X.Y.0)');
    }
    for (const entry of releases.entries) {
      if (!combinedHtmlAndJs.includes(entry.version)) {
        fail(`Built bundle missing release version "${entry.version}" for ${entry.pluginName}`);
      }
      if (!combinedHtmlAndJs.includes(entry.releaseUrl)) {
        fail(`Built bundle missing releaseUrl "${entry.releaseUrl}" for ${entry.pluginName}`);
      }
    }

    let hasReducedMotion = false;
    for (const cssFile of cssFiles) {
      const css = fs.readFileSync(cssFile, 'utf8');
      if (/transition\s*:\s*all\b/i.test(css)) {
        fail(`Forbidden "transition: all" found in built CSS: ${path.relative(repoRoot, cssFile)}`);
      }
      if (css.includes('prefers-reduced-motion')) {
        hasReducedMotion = true;
      }
    }
    if (!hasReducedMotion) {
      fail('Built CSS is missing @media (prefers-reduced-motion) handling');
    }
  }

  const authoredFiles = [
    path.join(siteRoot, 'index.html'),
    ...walkFiles(
      path.join(siteRoot, 'src'),
      (file) =>
        (file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.d.ts')) ||
        file.endsWith('.css'),
    ),
  ];

  for (const filePath of authoredFiles) {
    const source = fs.readFileSync(filePath, 'utf8');
    if (source.includes('\u2014')) {
      fail(`Em-dash (\\u2014) found in authored source: ${path.relative(repoRoot, filePath)}`);
    }
    if (source.includes(' \u2013 ')) {
      fail(
        `Spaced en-dash ( \\u2013 ) found in authored source: ${path.relative(repoRoot, filePath)}`,
      );
    }
  }

  if (errors.length > 0) {
    console.error(`@agy/site bundle validation failed (${errors.length} error(s)):`);
    for (const message of errors) {
      console.error(`  - ${message}`);
    }
    process.exit(1);
  }

  console.log(
    `@agy/site bundle validated: base=${base}, plugins=${catalog.plugins.length}, releases=${releases.entries.length}, authoredFiles=${authoredFiles.length}`,
  );
}

let isDirectExecution = false;
try {
  if (process.argv[1]) {
    isDirectExecution = import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  }
} catch {
  isDirectExecution = false;
}
if (isDirectExecution) {
  main();
}
