import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertValidPluginBundle } from '@agy/plugin-build';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'plugins', 'agy-review-board');

assertValidPluginBundle(outDir, {
  requiredFiles: [
    'hooks.json',
    'hooks/record-round.mjs',
    'sidecars/review/main.mjs',
    'sidecars/review/sidecar.json',
    'sidecars/review/launcher/index.html',
    'sidecars/review/launcher/launcher.css',
    'sidecars/review/launcher/sidecar-ui.js',
    'sidecars/review/dist/index.html',
  ],
  strict: true,
});
