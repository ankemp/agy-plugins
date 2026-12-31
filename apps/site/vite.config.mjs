import fs from 'node:fs';
import path from 'node:path';
import { discoverPlugins } from '@agy/plugin-build';
import { defineConfig } from 'vitest/config';
import { loadCatalog, normalizeBase } from './scripts/load-catalog.mjs';
import { loadReleases } from './scripts/load-releases.mjs';

const __dirname = import.meta.dirname;
const repoRoot = path.resolve(__dirname, '../..');

const VIRTUAL_MODULE_ID = 'virtual:agy-catalog';
const RELEASES_VIRTUAL_MODULE_ID = 'virtual:agy-releases';

function createVirtualWatchPlugin({ name, virtualId, collectWatchPaths, loadModule }) {
  const resolvedId = `\0${virtualId}`;
  const watchSet = new Set();

  return {
    name,
    resolveId(id) {
      if (id === virtualId) {
        return resolvedId;
      }
      return undefined;
    },
    load(id) {
      if (id !== resolvedId) {
        return undefined;
      }
      for (const watchPath of collectWatchPaths(repoRoot)) {
        watchSet.add(watchPath);
        this.addWatchFile(watchPath);
      }
      return loadModule();
    },
    configureServer(server) {
      for (const watchPath of collectWatchPaths(repoRoot)) {
        watchSet.add(watchPath);
        server.watcher.add(watchPath);
      }

      const handleChange = (filePath) => {
        const normalized = path.resolve(filePath);
        if (!watchSet.has(normalized)) {
          return;
        }
        const mod = server.moduleGraph.getModuleById(resolvedId);
        if (mod) {
          server.moduleGraph.invalidateModule(mod);
        }
        server.ws.send({ type: 'full-reload' });
      };

      server.watcher.on('change', handleChange);
      server.watcher.on('add', handleChange);
      server.watcher.on('unlink', handleChange);
    },
  };
}

function collectCatalogWatchPaths(rootDir) {
  const paths = [path.join(rootDir, 'marketplace.json')];
  const pluginsDir = path.join(rootDir, 'plugins');

  for (const name of discoverPlugins(pluginsDir)) {
    const pluginDir = path.join(pluginsDir, name);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    paths.push(manifestPath);
    const resolvedPluginDir = path.resolve(pluginDir);
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const logoRel =
        typeof manifest?.logo === 'string' && manifest.logo.trim()
          ? manifest.logo.trim()
          : 'assets/logo.svg';
      const logoPath = path.resolve(resolvedPluginDir, logoRel);
      const rel = path.relative(resolvedPluginDir, logoPath);
      if (
        !path.isAbsolute(logoRel) &&
        rel !== '' &&
        !rel.startsWith('..') &&
        !path.isAbsolute(rel)
      ) {
        paths.push(logoPath);
      }
    } catch {
      paths.push(path.join(resolvedPluginDir, 'assets', 'logo.png'));
      paths.push(path.join(resolvedPluginDir, 'assets', 'logo.svg'));
    }
  }

  return paths;
}

function agyCatalogPlugin() {
  return createVirtualWatchPlugin({
    name: 'agy-catalog-plugin',
    virtualId: VIRTUAL_MODULE_ID,
    collectWatchPaths: collectCatalogWatchPaths,
    loadModule() {
      const catalog = loadCatalog(repoRoot);
      const imports = [];
      const serializedPlugins = catalog.plugins.map((plugin, index) => {
        const ident = `logo_${index}`;
        imports.push(`import ${ident} from ${JSON.stringify(plugin.logoPath)};`);
        const { logoPath: _logoPath, ...rest } = plugin;
        return `Object.assign(${JSON.stringify(rest)}, { logoUrl: ${ident} })`;
      });
      const { plugins: _plugins, ...catalogMeta } = catalog;
      return [
        ...imports,
        `export default Object.assign(${JSON.stringify(catalogMeta)}, { plugins: [${serializedPlugins.join(', ')}] });`,
      ].join('\n');
    },
  });
}

function collectReleaseWatchPaths(rootDir) {
  const paths = [path.join(rootDir, 'marketplace.json')];
  const pluginsDir = path.join(rootDir, 'plugins');

  for (const name of discoverPlugins(pluginsDir)) {
    const pluginDir = path.join(pluginsDir, name);
    paths.push(path.join(pluginDir, 'plugin.json'));
    paths.push(path.join(pluginDir, 'CHANGELOG.md'));
  }

  return paths;
}

function agyReleasesPlugin() {
  return createVirtualWatchPlugin({
    name: 'agy-releases-plugin',
    virtualId: RELEASES_VIRTUAL_MODULE_ID,
    collectWatchPaths: collectReleaseWatchPaths,
    loadModule() {
      const releases = loadReleases(repoRoot);
      return `export default ${JSON.stringify(releases)};`;
    },
  });
}

export default defineConfig({
  base: normalizeBase(process.env.SITE_BASE ?? '/agy-plugins/'),
  server: {
    fs: {
      allow: [repoRoot],
    },
  },
  build: {
    outDir: '../../dist/site',
    emptyOutDir: true,
  },
  plugins: [agyCatalogPlugin(), agyReleasesPlugin()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts'],
  },
});
