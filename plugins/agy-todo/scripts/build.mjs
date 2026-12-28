import fs from 'node:fs';
import path from 'node:path';
import { bundleBrowserEntry, bundleNodeEntry, cleanDir, copyFiltered } from '@agy/plugin-build';
import { BASE_CSS_PATH, CLIENT_ENTRY_PATH, TOKENS_CSS_PATH } from '@agy/sidecar-ui';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'plugins', 'agy-todo');

export async function build() {
  cleanDir(outDir);

  await Promise.all([
    bundleNodeEntry({
      entryPoint: path.join(pluginRoot, 'sidecars/panel/main.mjs'),
      outfile: path.join(outDir, 'sidecars/panel/main.mjs'),
      external: ['sidecar_sdk'],
    }),
    bundleNodeEntry({
      entryPoint: path.join(pluginRoot, 'mcp/server.mjs'),
      outfile: path.join(outDir, 'mcp/server.mjs'),
    }),
    bundleBrowserEntry({
      entryPoint: CLIENT_ENTRY_PATH,
      outfile: path.join(outDir, 'sidecars/panel/public/vendor/sidecar-ui.js'),
      format: 'iife',
      globalName: 'AGYSidecarUI',
      target: ['es2020'],
      minify: true,
      banner: '/* Built @agy/sidecar-ui client bundle for AGY Todo. */',
    }),
    bundleBrowserEntry({
      entryPoint: path.join(pluginRoot, 'scripts/cm6-entry.mjs'),
      outfile: path.join(outDir, 'sidecars/panel/public/vendor/cm6-bundle.js'),
      format: 'iife',
      globalName: 'AGYCodeMirror',
      target: ['es2020'],
      minify: true,
      banner: '/* Built CodeMirror 6 + Lezer Markdown bundle for AGY Todo. */',
    }),
    bundleBrowserEntry({
      entryPoint: path.join(pluginRoot, 'sidecars/panel/board-schema.mjs'),
      outfile: path.join(outDir, 'sidecars/panel/public/vendor/board-schema.js'),
      format: 'iife',
      globalName: 'AGYTodoBoardSchema',
      target: ['es2020'],
      minify: true,
      banner: '/* Built shared board schema bundle for AGY Todo. */',
    }),
  ]);

  // Copy static assets (excluding any legacy vendor directory)
  copyFiltered(
    path.join(pluginRoot, 'sidecars/panel/public'),
    path.join(outDir, 'sidecars/panel/public'),
    { exclude: ['.DS_Store', '__pycache__', 'vendor'] },
  );

  // Prepend canonical @agy/sidecar-ui host tokens and base styles ahead of plugin styles.
  const tokensCss = fs.readFileSync(TOKENS_CSS_PATH, 'utf8');
  const baseCss = fs.readFileSync(BASE_CSS_PATH, 'utf8');
  const appCss = fs.readFileSync(path.join(pluginRoot, 'sidecars/panel/public/styles.css'), 'utf8');
  fs.writeFileSync(
    path.join(outDir, 'sidecars/panel/public/styles.css'),
    `${tokensCss}\n${baseCss}\n/* --- agy-todo panel styles --- */\n${appCss}`,
    'utf8',
  );

  copyFiltered(
    path.join(pluginRoot, 'sidecars/panel/sidecar.json'),
    path.join(outDir, 'sidecars/panel/sidecar.json'),
  );
  copyFiltered(path.join(pluginRoot, 'plugin.json'), path.join(outDir, 'plugin.json'));
  copyFiltered(path.join(pluginRoot, 'mcp_config.json'), path.join(outDir, 'mcp_config.json'));
  copyFiltered(path.join(pluginRoot, 'assets'), path.join(outDir, 'assets'));
  copyFiltered(path.join(pluginRoot, 'skills'), path.join(outDir, 'skills'));

  const cm6Kb = (
    fs.statSync(path.join(outDir, 'sidecars/panel/public/vendor/cm6-bundle.js')).size / 1024
  ).toFixed(1);
  console.log(`Built agy-todo -> ${path.relative(repoRoot, outDir)} (cm6-bundle.js: ${cm6Kb} KiB)`);
}

if (process.argv.includes('--watch')) {
  await build();
  let timer = null;
  const trigger = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      build().catch((err) => console.error(err));
    }, 150);
  };
  for (const rel of [
    'sidecars/panel',
    'mcp',
    'skills',
    'assets',
    'plugin.json',
    'mcp_config.json',
  ]) {
    fs.watch(path.join(pluginRoot, rel), { recursive: true }, trigger);
  }
  console.log('Watching agy-todo for changes...');
} else {
  await build();
}
