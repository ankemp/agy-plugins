import { describe, expect, it } from 'vitest';
import type { CatalogPlugin } from 'virtual:agy-catalog';
import {
  DEFAULT_SCREENSHOT_DIMENSIONS,
  PLUGIN_ORDER,
  SCREENSHOT_DIMENSIONS,
  getInstallCommand,
  getOrderedPlugins,
  getScreenshotDimensions,
  getScreenshotSrc,
} from './catalog';

const SAMPLE_SHA = '9fd87effc55862b57bec8de81cea7a01eeb36c532148f07aadde5830d47ec3a0';

function makePlugin(name: string, overrides: Partial<CatalogPlugin> = {}): CatalogPlugin {
  return {
    name,
    displayName: name,
    version: '1.1.0',
    description: `${name} description`,
    zipUrl: `https://github.com/ankemp/agy-plugins/releases/download/v0.1.0/${name}-v1.1.0.zip`,
    sha256: SAMPLE_SHA,
    archiveName: `${name}-v1.1.0.zip`,
    installCommand: `precomputed ${name}`,
    logoDataUri: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E',
    author: 'ankemp',
    suggestedPrompts: [],
    ...overrides,
  };
}

describe('catalog helpers', () => {
  it('enforces canonical plugin display order regardless of input order', () => {
    expect(PLUGIN_ORDER).toEqual(['agy-review-board', 'agy-todo', 'agy-project-manager']);

    const shuffled = [
      makePlugin('agy-project-manager'),
      makePlugin('agy-extra-plugin'),
      makePlugin('agy-todo'),
      makePlugin('agy-review-board'),
    ];

    const ordered = getOrderedPlugins(shuffled);
    expect(ordered.map((plugin) => plugin.name)).toEqual([
      'agy-review-board',
      'agy-todo',
      'agy-project-manager',
      'agy-extra-plugin',
    ]);

    // Does not mutate input array
    expect(shuffled[0]?.name).toBe('agy-project-manager');
  });

  it('returns precomputed installCommand when present', () => {
    const plugin = makePlugin('agy-todo', {
      installCommand: 'echo custom-install',
    });

    expect(getInstallCommand(plugin)).toBe('echo custom-install');
  });

  it('formats the 4-line flat-archive CLI install command when installCommand is omitted', () => {
    const cmd = getInstallCommand({
      name: 'agy-review-board',
      zipUrl:
        'https://github.com/ankemp/agy-plugins/releases/download/agy-review-board-v0.5.0/agy-review-board-v0.5.0.zip',
      sha256: SAMPLE_SHA,
      archiveName: 'agy-review-board-v0.5.0.zip',
    });

    expect(cmd).toBe(
      [
        'curl -fLO https://github.com/ankemp/agy-plugins/releases/download/agy-review-board-v0.5.0/agy-review-board-v0.5.0.zip',
        `echo "${SAMPLE_SHA}  agy-review-board-v0.5.0.zip" | shasum -a 256 -c -`,
        'unzip -q agy-review-board-v0.5.0.zip -d ./agy-review-board',
        'agy plugin install ./agy-review-board',
      ].join('\n'),
    );
  });

  it('builds subpath-safe screenshot URLs preserving the configured base path', () => {
    expect(getScreenshotSrc('/agy-plugins/', 'agy-review-board', 'light')).toBe(
      '/agy-plugins/screenshots/agy-review-board-light.webp',
    );
    expect(getScreenshotSrc('/agy-plugins', 'agy-todo', 'dark')).toBe(
      '/agy-plugins/screenshots/agy-todo-dark.webp',
    );
    expect(getScreenshotSrc('/', 'agy-project-manager', 'light')).toBe(
      '/screenshots/agy-project-manager-light.webp',
    );
  });

  it('returns known screenshot dimensions and falls back for unknown plugins', () => {
    expect(SCREENSHOT_DIMENSIONS['agy-review-board']).toEqual({ width: 1280, height: 800 });
    expect(SCREENSHOT_DIMENSIONS['agy-todo']).toEqual({ width: 900, height: 800 });
    expect(SCREENSHOT_DIMENSIONS['agy-project-manager']).toEqual({ width: 1280, height: 800 });
    expect(DEFAULT_SCREENSHOT_DIMENSIONS).toEqual({ width: 1280, height: 800 });

    expect(getScreenshotDimensions('agy-review-board')).toEqual({ width: 1280, height: 800 });
    expect(getScreenshotDimensions('agy-todo')).toEqual({ width: 900, height: 800 });
    expect(getScreenshotDimensions('agy-project-manager')).toEqual({ width: 1280, height: 800 });
    expect(getScreenshotDimensions('unknown-plugin')).toEqual({ width: 1280, height: 800 });
  });
});
