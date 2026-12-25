import type { CatalogPlugin } from 'virtual:agy-catalog';
import type { Theme } from './theme';

export const PLUGIN_ORDER = [
  'agy-review-board',
  'agy-todo',
  'agy-project-manager',
] as const;

export const SCREENSHOT_DIMENSIONS: Record<string, { width: number; height: number }> = {
  'agy-review-board': { width: 1280, height: 800 },
  'agy-todo': { width: 900, height: 800 },
  'agy-project-manager': { width: 1280, height: 800 },
};

export const DEFAULT_SCREENSHOT_DIMENSIONS = { width: 1280, height: 800 } as const;

const ORDER_INDEX = new Map<string, number>(
  PLUGIN_ORDER.map((name, index) => [name, index]),
);

export function getOrderedPlugins(plugins: readonly CatalogPlugin[]): CatalogPlugin[] {
  return [...plugins].sort((a, b) => {
    const rankA = ORDER_INDEX.get(a.name) ?? PLUGIN_ORDER.length;
    const rankB = ORDER_INDEX.get(b.name) ?? PLUGIN_ORDER.length;
    return rankA - rankB;
  });
}

export function getInstallCommand(
  plugin: Pick<CatalogPlugin, 'name' | 'zipUrl' | 'sha256' | 'archiveName'> & {
    installCommand?: string;
  },
): string {
  if (typeof plugin.installCommand === 'string' && plugin.installCommand.trim()) {
    return plugin.installCommand;
  }

  return [
    `curl -fLO ${plugin.zipUrl}`,
    `echo "${plugin.sha256}  ${plugin.archiveName}" | shasum -a 256 -c -`,
    `unzip -q ${plugin.archiveName} -d ./${plugin.name}`,
    `agy plugin install ./${plugin.name}`,
  ].join('\n');
}

export function getScreenshotSrc(baseUrl: string, pluginName: string, theme: Theme): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${normalizedBase}screenshots/${pluginName}-${theme}.webp`;
}

export function getScreenshotDimensions(pluginName: string): { width: number; height: number } {
  const dims = SCREENSHOT_DIMENSIONS[pluginName];
  if (dims) {
    return { width: dims.width, height: dims.height };
  }
  return {
    width: DEFAULT_SCREENSHOT_DIMENSIONS.width,
    height: DEFAULT_SCREENSHOT_DIMENSIONS.height,
  };
}
