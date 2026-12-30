import path from 'node:path';
import { assertValidPluginBundle } from '@agy/plugin-build';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'plugins', 'agy-review-board');

assertValidPluginBundle(outDir, {
  requiredFiles: [
    'hooks.json',
    'hooks/record-turn-start.mjs',
    'hooks/record-round.mjs',
    'sidecars/review/main.mjs',
    'sidecars/review/sidecar.json',
    'sidecars/review/launcher/index.html',
    'sidecars/review/launcher/launcher.css',
    'sidecars/review/launcher/sidecar-ui.js',
    'sidecars/review/dist/index.html',
    'mcp_config.json',
    'mcp/server.mjs',
    'skills/review-board/SKILL.md',
  ],
  requirePluginRootInMcp: true,
  strict: true,
});
