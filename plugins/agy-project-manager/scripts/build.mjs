import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInlineHtml, bundleNodeEntry, cleanDir, copyFiltered } from '@agy/plugin-build';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'plugins', 'agy-project-manager');

export async function build() {
  cleanDir(outDir);

  const [{ byteSize }] = await Promise.all([
    buildInlineHtml({
      templatePath: path.join(pluginRoot, 'src/ui/template.html'),
      cssPath: path.join(pluginRoot, 'src/ui/styles.css'),
      entryPoint: path.join(pluginRoot, 'src/ui/app.js'),
      outPath: path.join(outDir, 'ui/app.html'),
    }),
    bundleNodeEntry({
      entryPoint: path.join(pluginRoot, 'src/server/index.mjs'),
      outfile: path.join(outDir, 'server/index.mjs'),
    }),
  ]);

  copyFiltered(path.join(pluginRoot, 'plugin.json'), path.join(outDir, 'plugin.json'));
  copyFiltered(path.join(pluginRoot, 'mcp_config.json'), path.join(outDir, 'mcp_config.json'));
  copyFiltered(path.join(pluginRoot, 'assets'), path.join(outDir, 'assets'));

  console.log(
    `Built agy-project-manager -> ${path.relative(repoRoot, outDir)} (ui/app.html: ${(byteSize / 1024).toFixed(1)} KiB)`,
  );
}

if (process.argv.includes('--watch')) {
  const fs = await import('node:fs');
  await build();
  let timer = null;
  const trigger = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      build().catch((err) => console.error(err));
    }, 120);
  };
  for (const rel of ['src', 'assets', 'plugin.json', 'mcp_config.json']) {
    fs.watch(path.join(pluginRoot, rel), { recursive: true }, trigger);
  }
  console.log('Watching agy-project-manager for changes...');
} else {
  await build();
}
