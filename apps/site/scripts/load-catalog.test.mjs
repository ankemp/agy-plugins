import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInstallCommand, loadCatalog, normalizeBase } from './load-catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

function createFixtureRepo({
  marketplacePlugins,
  manifests,
  logos,
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-site-catalog-'));
  fs.writeFileSync(
    path.join(dir, 'marketplace.json'),
    JSON.stringify({
      name: 'fixture-marketplace',
      owner: { name: 'fixture-owner' },
      plugins: marketplacePlugins,
    }),
    'utf8',
  );

  for (const [name, manifest] of Object.entries(manifests)) {
    const pluginDir = path.join(dir, 'plugins', name);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest), 'utf8');
  }

  for (const [relPath, content] of Object.entries(logos)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }

  return dir;
}

const VALID_SHA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const VALID_SVG = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';

test('normalizeBase ensures leading and trailing slashes', () => {
  assert.equal(normalizeBase(), '/agy-plugins/');
  assert.equal(normalizeBase(''), '/');
  assert.equal(normalizeBase('   '), '/');
  assert.equal(normalizeBase('/'), '/');
  assert.equal(normalizeBase('agy-plugins'), '/agy-plugins/');
  assert.equal(normalizeBase('/agy-plugins'), '/agy-plugins/');
  assert.equal(normalizeBase('agy-plugins/'), '/agy-plugins/');
  assert.equal(normalizeBase('  /custom/path/  '), '/custom/path/');
});

test('buildInstallCommand formats the exact 4-line flat-archive CLI script', () => {
  const cmd = buildInstallCommand({
    name: 'agy-todo',
    zipUrl: 'https://github.com/ankemp/agy-plugins/releases/download/v0.1.0/agy-todo-v1.0.0.zip',
    sha256: VALID_SHA,
    archiveName: 'agy-todo-v1.0.0.zip',
  });

  assert.equal(
    cmd,
    [
      'curl -fLO https://github.com/ankemp/agy-plugins/releases/download/v0.1.0/agy-todo-v1.0.0.zip',
      `echo "${VALID_SHA}  agy-todo-v1.0.0.zip" | shasum -a 256 -c -`,
      'unzip -q agy-todo-v1.0.0.zip -d ./agy-todo',
      'agy plugin install ./agy-todo',
    ].join('\n'),
  );
});

test('loadCatalog loads all three real plugins with data URI logos and install commands', () => {
  const catalog = loadCatalog(repoRoot);

  assert.equal(catalog.marketplaceName, 'ankemp-agy-plugins');
  assert.equal(catalog.owner, 'ankemp');
  assert.equal(catalog.repositoryUrl, 'https://github.com/ankemp/agy-plugins');
  assert.equal(catalog.releasesUrl, 'https://github.com/ankemp/agy-plugins/releases');
  assert.equal(
    catalog.marketplaceRawUrl,
    'https://raw.githubusercontent.com/ankemp/agy-plugins/main/marketplace.json',
  );
  assert.equal(catalog.plugins.length, 3);

  const names = catalog.plugins.map((plugin) => plugin.name).sort();
  assert.deepEqual(names, ['agy-project-manager', 'agy-review-board', 'agy-todo']);

  for (const plugin of catalog.plugins) {
    assert.match(plugin.version, /^\d+\.\d+\.\d+/);
    assert.match(plugin.zipUrl, /^https:\/\/.*\.zip$/);
    assert.match(plugin.sha256, /^[a-f0-9]{64}$/i);
    assert.ok(plugin.archiveName.endsWith('.zip'));
    assert.ok(plugin.displayName.length > 0);
    assert.ok(plugin.author.length > 0);
    assert.ok(Array.isArray(plugin.suggestedPrompts));
    assert.ok(
      plugin.logoDataUri.startsWith('data:image/svg+xml;charset=utf-8,'),
      `expected SVG data URI for ${plugin.name}`,
    );
    const decodedSvg = decodeURIComponent(
      plugin.logoDataUri.slice('data:image/svg+xml;charset=utf-8,'.length),
    );
    assert.ok(decodedSvg.startsWith('<svg'), `expected decoded <svg> root for ${plugin.name}`);
    assert.ok(
      plugin.installCommand.includes(`unzip -q ${plugin.archiveName} -d ./${plugin.name}`),
    );
    assert.ok(plugin.installCommand.includes(`agy plugin install ./${plugin.name}`));
  }
});

test('loadCatalog tolerates two-commit release version skew and prefers marketplace.json version', () => {
  const fixture = createFixtureRepo({
    marketplacePlugins: [
      {
        name: 'sample-plugin',
        version: '1.0.0',
        description: 'Marketplace description wins',
        source: {
          url: 'https://example.com/releases/sample-plugin-v1.0.0.zip',
          sha256: VALID_SHA,
        },
      },
    ],
    manifests: {
      'sample-plugin': {
        name: 'sample-plugin',
        displayName: 'Sample Plugin',
        version: '9.9.9',
        description: 'Manifest fallback description',
        author: 'sample-author',
        logo: 'assets/logo.svg',
        suggestedPrompts: ['Run sample prompt'],
      },
    },
    logos: {
      'plugins/sample-plugin/assets/logo.svg': VALID_SVG,
    },
  });

  try {
    const catalog = loadCatalog(fixture);
    assert.equal(catalog.plugins.length, 1);
    const [plugin] = catalog.plugins;
    assert.equal(plugin.version, '1.0.0');
    assert.equal(plugin.displayName, 'Sample Plugin');
    assert.equal(plugin.description, 'Marketplace description wins');
    assert.equal(plugin.author, 'sample-author');
    assert.deepEqual(plugin.suggestedPrompts, ['Run sample prompt']);
    const decoded = decodeURIComponent(
      plugin.logoDataUri.slice('data:image/svg+xml;charset=utf-8,'.length),
    );
    assert.ok(decoded.startsWith('<svg'));
    assert.ok(!decoded.includes('<?xml'));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('loadCatalog falls back to manifest description and marketplace owner', () => {
  const fixture = createFixtureRepo({
    marketplacePlugins: [
      {
        name: 'fallback-plugin',
        version: '2.0.0',
        source: {
          url: 'https://example.com/releases/fallback-plugin-v2.0.0.zip',
          sha256: VALID_SHA,
        },
      },
    ],
    manifests: {
      'fallback-plugin': {
        name: 'fallback-plugin',
        version: '2.0.0',
        description: 'Manifest description used',
      },
    },
    logos: {
      'plugins/fallback-plugin/assets/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    },
  });

  try {
    const catalog = loadCatalog(fixture);
    const [plugin] = catalog.plugins;
    assert.equal(plugin.displayName, 'fallback-plugin');
    assert.equal(plugin.description, 'Manifest description used');
    assert.equal(plugin.author, 'fixture-owner');
    assert.deepEqual(plugin.suggestedPrompts, []);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('loadCatalog throws clearly on missing logo SVG', () => {
  const fixture = createFixtureRepo({
    marketplacePlugins: [
      {
        name: 'no-logo-plugin',
        version: '1.0.0',
        source: {
          url: 'https://example.com/releases/no-logo-plugin-v1.0.0.zip',
          sha256: VALID_SHA,
        },
      },
    ],
    manifests: {
      'no-logo-plugin': {
        name: 'no-logo-plugin',
        displayName: 'No Logo',
        version: '1.0.0',
        logo: 'assets/missing.svg',
      },
    },
    logos: {},
  });

  try {
    assert.throws(() => loadCatalog(fixture), /logo|missing\.svg/i);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('loadCatalog throws clearly on malformed non-64-hex sha256', () => {
  const fixture = createFixtureRepo({
    marketplacePlugins: [
      {
        name: 'bad-sha-plugin',
        version: '1.0.0',
        source: {
          url: 'https://example.com/releases/bad-sha-plugin-v1.0.0.zip',
          sha256: 'not-a-valid-sha256',
        },
      },
    ],
    manifests: {
      'bad-sha-plugin': {
        name: 'bad-sha-plugin',
        displayName: 'Bad SHA',
        version: '1.0.0',
      },
    },
    logos: {
      'plugins/bad-sha-plugin/assets/logo.svg': VALID_SVG,
    },
  });

  try {
    assert.throws(() => loadCatalog(fixture), /sha256/i);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('loadCatalog rejects non-https source URLs and non-zip archives', () => {
  const fixtureHttp = createFixtureRepo({
    marketplacePlugins: [
      {
        name: 'http-plugin',
        version: '1.0.0',
        source: {
          url: 'http://example.com/releases/http-plugin-v1.0.0.zip',
          sha256: VALID_SHA,
        },
      },
    ],
    manifests: {
      'http-plugin': { name: 'http-plugin', version: '1.0.0' },
    },
    logos: { 'plugins/http-plugin/assets/logo.svg': VALID_SVG },
  });

  const fixtureTar = createFixtureRepo({
    marketplacePlugins: [
      {
        name: 'tar-plugin',
        version: '1.0.0',
        source: {
          url: 'https://example.com/releases/tar-plugin-v1.0.0.tar.gz',
          sha256: VALID_SHA,
        },
      },
    ],
    manifests: {
      'tar-plugin': { name: 'tar-plugin', version: '1.0.0' },
    },
    logos: { 'plugins/tar-plugin/assets/logo.svg': VALID_SVG },
  });

  try {
    assert.throws(() => loadCatalog(fixtureHttp), /https/i);
    assert.throws(() => loadCatalog(fixtureTar), /\.zip/i);
  } finally {
    fs.rmSync(fixtureHttp, { recursive: true, force: true });
    fs.rmSync(fixtureTar, { recursive: true, force: true });
  }
});
