import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { bundleBrowserEntry, bundleNodeEntry, cleanDir, copyFiltered } from '@agy/plugin-build';
import { BASE_CSS_PATH, CLIENT_ENTRY_PATH, TOKENS_CSS_PATH } from '@agy/sidecar-ui';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'plugins', 'agy-review-board');

function buildUi() {
  const viteBin = path.join(pluginRoot, 'node_modules', '.bin', 'vite');
  const res = spawnSync(
    viteBin,
    ['build', '--config', path.join(pluginRoot, 'ui/vite.config.ts'), path.join(pluginRoot, 'ui')],
    {
      cwd: pluginRoot,
      stdio: 'inherit',
    },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`vite build failed with exit code ${res.status}`);
  }
}

export async function build() {
  cleanDir(outDir);

  await Promise.all([
    bundleNodeEntry({
      entryPoint: path.join(pluginRoot, 'sidecars/review/main.mjs'),
      outfile: path.join(outDir, 'sidecars/review/main.mjs'),
      external: ['sidecar_sdk'],
    }),
    bundleNodeEntry({
      entryPoint: path.join(pluginRoot, 'mcp/server.mjs'),
      outfile: path.join(outDir, 'mcp/server.mjs'),
    }),
    bundleNodeEntry({
      entryPoint: path.join(pluginRoot, 'hooks/record-turn-start.mjs'),
      outfile: path.join(outDir, 'hooks/record-turn-start.mjs'),
    }),
    bundleNodeEntry({
      entryPoint: path.join(pluginRoot, 'hooks/record-round.mjs'),
      outfile: path.join(outDir, 'hooks/record-round.mjs'),
    }),
    bundleBrowserEntry({
      entryPoint: CLIENT_ENTRY_PATH,
      outfile: path.join(outDir, 'sidecars/review/launcher/sidecar-ui.js'),
      format: 'iife',
      globalName: 'AGYSidecarUI',
      target: ['es2020'],
      minify: true,
      banner: '/* Built @agy/sidecar-ui client bundle for AGY Review Board launcher. */',
    }),
    bundleBrowserEntry({
      entryPoint: path.join(pluginRoot, 'sidecars/review/launcher/launcher.js'),
      outfile: path.join(outDir, 'sidecars/review/launcher/launcher.js'),
      format: 'iife',
      target: ['es2020'],
      minify: true,
      banner: '/* Built AGY Review Board AUX_PANE launcher bundle. */',
    }),
  ]);

  // Run Vite after cleaning outDir (it outputs directly into dist/plugins/agy-review-board/sidecars/review/dist)
  buildUi();

  // Copy launcher files and prepend canonical @agy/sidecar-ui host tokens and base styles ahead of launcher.css
  copyFiltered(
    path.join(pluginRoot, 'sidecars/review/launcher'),
    path.join(outDir, 'sidecars/review/launcher'),
    { exclude: ['.DS_Store', '__pycache__', 'launcher.js'] },
  );
  const tokensCss = fs.readFileSync(TOKENS_CSS_PATH, 'utf8');
  const baseCss = fs.readFileSync(BASE_CSS_PATH, 'utf8');
  const launcherCss = fs.readFileSync(
    path.join(pluginRoot, 'sidecars/review/launcher/launcher.css'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(outDir, 'sidecars/review/launcher/launcher.css'),
    `${tokensCss}\n${baseCss}\n/* --- agy-review-board launcher styles --- */\n${launcherCss}`,
    'utf8',
  );

  copyFiltered(
    path.join(pluginRoot, 'sidecars/review/sidecar.json'),
    path.join(outDir, 'sidecars/review/sidecar.json'),
  );
  copyFiltered(path.join(pluginRoot, 'plugin.json'), path.join(outDir, 'plugin.json'));
  copyFiltered(path.join(pluginRoot, 'mcp_config.json'), path.join(outDir, 'mcp_config.json'));
  copyFiltered(path.join(pluginRoot, 'hooks.json'), path.join(outDir, 'hooks.json'));
  copyFiltered(path.join(pluginRoot, 'assets'), path.join(outDir, 'assets'));
  copyFiltered(path.join(pluginRoot, 'skills'), path.join(outDir, 'skills'));

  console.log(`Built agy-review-board -> ${path.relative(repoRoot, outDir)}`);
}

if (process.argv.includes('--watch')) {
  await build();
  let timer = null;
  const trigger = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      build().catch((err) => console.error(err));
    }, 200);
  };
  for (const rel of [
    'sidecars/review',
    'hooks',
    'mcp',
    'skills',
    'ui/src',
    'assets',
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
  ]) {
    fs.watch(path.join(pluginRoot, rel), { recursive: true }, trigger);
  }
  console.log('Watching agy-review-board for changes...');
} else {
  await build();
}
