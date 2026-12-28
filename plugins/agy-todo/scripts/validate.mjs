import path from 'node:path';
import { assertValidPluginBundle } from '@agy/plugin-build';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'plugins', 'agy-todo');

assertValidPluginBundle(outDir, {
  requiredFiles: [
    'sidecars/panel/main.mjs',
    'sidecars/panel/sidecar.json',
    'sidecars/panel/public/index.html',
    'sidecars/panel/public/styles.css',
    'sidecars/panel/public/board.js',
    'sidecars/panel/public/vendor/sidecar-ui.js',
    'sidecars/panel/public/vendor/cm6-bundle.js',
    'sidecars/panel/public/vendor/board-schema.js',
    'mcp/server.mjs',
    'skills/todo/SKILL.md',
  ],
  requirePluginRootInMcp: true,
  strict: true,
});
