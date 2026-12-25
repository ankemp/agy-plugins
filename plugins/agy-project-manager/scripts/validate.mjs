import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertValidPluginBundle } from '@agy/plugin-build';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const outDir = path.join(repoRoot, 'dist', 'plugins', 'agy-project-manager');

// Pre-existing warning: server "projects" + plugin name produces a 33-char tool prefix
// (`mcp_agy-project-manager_projects_`). All current tool names fit under the 64-char cap;
// keep server name stable until a breaking rename is explicitly requested.
assertValidPluginBundle(outDir, {
  requiredFiles: ['server/index.mjs'],
  selfContainedHtmlFiles: ['ui/app.html'],
  requirePluginRootInMcp: true,
  strict: false,
});
