import fs from 'node:fs';
import path from 'node:path';

/**
 * Discover workspace plugins by scanning subdirectories of `pluginsDir` for `plugin.json`.
 * Returns an empty array when `pluginsDir` does not exist; otherwise returns sorted directory names.
 * @param {string} pluginsDir
 * @returns {string[]}
 */
export function discoverPlugins(pluginsDir) {
  if (!fs.existsSync(pluginsDir)) {
    return [];
  }
  return fs
    .readdirSync(pluginsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && fs.existsSync(path.join(pluginsDir, entry.name, 'plugin.json')),
    )
    .map((entry) => entry.name)
    .sort();
}
