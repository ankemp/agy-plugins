import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, normalizeBase } from './load-catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const siteRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(siteRoot, '../..');
const distRoot = path.join(repoRoot, 'dist', 'site');

const base = normalizeBase(process.env.SITE_BASE ?? '/agy-plugins/');
const errors = [];

function fail(message) {
  errors.push(message);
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

  const requiredPlugins = ['agy-review-board', 'agy-todo', 'agy-project-manager'];
  for (const pluginName of requiredPlugins) {
    for (const theme of ['light', 'dark']) {
      assertNonEmptyFile(
        path.join(distRoot, 'screenshots', `${pluginName}-${theme}.webp`),
        `screenshot ${pluginName}-${theme}.webp`,
      );
    }
  }

  const jsFiles = walkFiles(distRoot, (file) => file.endsWith('.js'));
  const cssFiles = walkFiles(distRoot, (file) => file.endsWith('.css'));

  let combinedHtmlAndJs = indexHtml;
  for (const jsFile of jsFiles) {
    const content = fs.readFileSync(jsFile, 'utf8');
    combinedHtmlAndJs += `\n${content}`;

    if (/["'`]\/(?:screenshots|assets)\//.test(content)) {
      fail(
        `Unprefixed root-absolute /screenshots/ or /assets/ literal found in ${path.relative(repoRoot, jsFile)}`,
      );
    }
  }

  if (/node_modules[\\/]/.test(combinedHtmlAndJs)) {
    fail('Leaked node_modules path/import reference detected in built dist/site HTML/JS');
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
    const expectedUnzip = `unzip -q ${plugin.archiveName} -d ./${plugin.name}`;
    if (!combinedHtmlAndJs.includes(expectedUnzip)) {
      fail(`Built bundle missing CLI extract command "${expectedUnzip}" for ${plugin.name}`);
    }
  }

  for (const cssFile of cssFiles) {
    const css = fs.readFileSync(cssFile, 'utf8');
    if (/transition\s*:\s*all\b/i.test(css)) {
      fail(`Forbidden "transition: all" found in built CSS: ${path.relative(repoRoot, cssFile)}`);
    }
  }
}

const authoredFiles = [
  path.join(siteRoot, 'index.html'),
  ...walkFiles(
    path.join(siteRoot, 'src'),
    (file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.d.ts'),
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
  `@agy/site bundle validated: base=${base}, plugins=${catalog.plugins.length}, authoredFiles=${authoredFiles.length}`,
);
