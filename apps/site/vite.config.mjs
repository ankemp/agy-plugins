import fs from 'node:fs';
import path from 'node:path';
import { discoverPlugins } from '@agy/plugin-build';
import { defineConfig } from 'vitest/config';
import { loadCatalog, normalizeBase } from './scripts/load-catalog.mjs';
import { loadReleases } from './scripts/load-releases.mjs';

const __dirname = import.meta.dirname;
const repoRoot = path.resolve(__dirname, '../..');

const VIRTUAL_MODULE_ID = 'virtual:agy-catalog';
const RESOLVED_VIRTUAL_MODULE_ID = `\0${VIRTUAL_MODULE_ID}`;
const RELEASES_VIRTUAL_MODULE_ID = 'virtual:agy-releases';
const RESOLVED_RELEASES_VIRTUAL_MODULE_ID = `\0${RELEASES_VIRTUAL_MODULE_ID}`;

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
  const watchSet = new Set();

  return {
    name: 'agy-catalog-plugin',
    resolveId(id) {
      if (id === VIRTUAL_MODULE_ID) {
        return RESOLVED_VIRTUAL_MODULE_ID;
      }
      return undefined;
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_MODULE_ID) {
        return undefined;
      }
      const catalog = loadCatalog(repoRoot);
      for (const watchPath of collectCatalogWatchPaths(repoRoot)) {
        watchSet.add(watchPath);
        this.addWatchFile(watchPath);
      }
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
    configureServer(server) {
      const initialPaths = collectCatalogWatchPaths(repoRoot);
      for (const watchPath of initialPaths) {
        watchSet.add(watchPath);
        server.watcher.add(watchPath);
      }

      const handleCatalogChange = (filePath) => {
        const normalized = path.resolve(filePath);
        if (!watchSet.has(normalized)) {
          return;
        }
        const mod = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_MODULE_ID);
        if (mod) {
          server.moduleGraph.invalidateModule(mod);
        }
        server.ws.send({ type: 'full-reload' });
      };

      server.watcher.on('change', handleCatalogChange);
      server.watcher.on('add', handleCatalogChange);
      server.watcher.on('unlink', handleCatalogChange);
    },
  };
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
  const watchSet = new Set();

  return {
    name: 'agy-releases-plugin',
    resolveId(id) {
      if (id === RELEASES_VIRTUAL_MODULE_ID) {
        return RESOLVED_RELEASES_VIRTUAL_MODULE_ID;
      }
      return undefined;
    },
    load(id) {
      if (id !== RESOLVED_RELEASES_VIRTUAL_MODULE_ID) {
        return undefined;
      }
      const releases = loadReleases(repoRoot);
      for (const watchPath of collectReleaseWatchPaths(repoRoot)) {
        watchSet.add(watchPath);
        this.addWatchFile(watchPath);
      }
      return `export default ${JSON.stringify(releases)};`;
    },
    configureServer(server) {
      const initialPaths = collectReleaseWatchPaths(repoRoot);
      for (const watchPath of initialPaths) {
        watchSet.add(watchPath);
        server.watcher.add(watchPath);
      }

      const handleReleaseChange = (filePath) => {
        const normalized = path.resolve(filePath);
        if (!watchSet.has(normalized)) {
          return;
        }
        const mod = server.moduleGraph.getModuleById(RESOLVED_RELEASES_VIRTUAL_MODULE_ID);
        if (mod) {
          server.moduleGraph.invalidateModule(mod);
        }
        server.ws.send({ type: 'full-reload' });
      };

      server.watcher.on('change', handleReleaseChange);
      server.watcher.on('add', handleReleaseChange);
      server.watcher.on('unlink', handleReleaseChange);
    },
  };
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
