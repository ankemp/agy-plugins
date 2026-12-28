import { DEFAULT_SITE_ORIGIN } from './catalog';

export type InstallerPlatform = 'unix' | 'windows';

export interface InstallerControllerOptions {
  baseUrl: string;
  orderedPluginNames: readonly string[];
  origin?: string;
  initialPlatform?: InstallerPlatform;
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim();
  return (trimmed || DEFAULT_SITE_ORIGIN).replace(/\/+$/, '');
}

export function detectPlatform(nav?: { userAgent?: string; platform?: string }): InstallerPlatform {
  const target = nav ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  const platform = target?.platform ?? '';
  const userAgent = target?.userAgent ?? '';
  if (/win/i.test(platform) || /win/i.test(userAgent)) {
    return 'windows';
  }
  return 'unix';
}

export function getInstallerScriptName(platform: InstallerPlatform): string {
  return platform === 'windows' ? 'install.ps1' : 'install.sh';
}

export function getInstallerHref(baseUrl: string, platform: InstallerPlatform): string {
  return `${normalizeBaseUrl(baseUrl)}${getInstallerScriptName(platform)}`;
}

export function getInstallerScriptUrl(
  baseUrl: string,
  platform: InstallerPlatform,
  origin = DEFAULT_SITE_ORIGIN,
): string {
  return `${normalizeOrigin(origin)}${getInstallerHref(baseUrl, platform)}`;
}

export function buildInstallerCommand(
  platform: InstallerPlatform,
  scriptUrl: string,
  pluginNames: readonly string[] = [],
): string {
  const cleaned = pluginNames.map((name) => name.trim()).filter(Boolean);
  if (platform === 'windows') {
    if (cleaned.length === 0) {
      return `irm ${scriptUrl} | iex`;
    }
    return `& ([scriptblock]::Create((irm ${scriptUrl}))) ${cleaned.join(' ')}`;
  }

  if (cleaned.length === 0) {
    return `curl -fsSL ${scriptUrl} | bash`;
  }
  return `curl -fsSL ${scriptUrl} | bash -s -- ${cleaned.join(' ')}`;
}

function isInstallerPlatform(value: string | null): value is InstallerPlatform {
  return value === 'unix' || value === 'windows';
}

export function initInstallerController(
  root: ParentNode,
  options: InstallerControllerOptions,
): () => void {
  const { baseUrl, orderedPluginNames, origin = DEFAULT_SITE_ORIGIN } = options;
  let activePlatform: InstallerPlatform = options.initialPlatform ?? detectPlatform();
  const selectedPlugins = new Set<string>();

  for (const checkbox of root.querySelectorAll<HTMLInputElement>('[data-plugin-select]')) {
    const pluginName = checkbox.getAttribute('data-plugin-select');
    if (pluginName && checkbox.checked) {
      selectedPlugins.add(pluginName);
    }
  }

  const getOrderedSelection = (): string[] => {
    const knownOrder = orderedPluginNames.filter((name) => selectedPlugins.has(name));
    const extras = [...selectedPlugins].filter((name) => !orderedPluginNames.includes(name));
    return [...knownOrder, ...extras];
  };

  const sync = (): void => {
    const scriptUrl = getInstallerScriptUrl(baseUrl, activePlatform, origin);
    const scriptHref = getInstallerHref(baseUrl, activePlatform);
    const scriptName = getInstallerScriptName(activePlatform);
    const orderedSelected = getOrderedSelection();

    for (const toggle of root.querySelectorAll<HTMLButtonElement>('[data-installer-platform]')) {
      const targetPlatform = toggle.getAttribute('data-installer-platform');
      toggle.setAttribute('aria-pressed', String(targetPlatform === activePlatform));
    }

    const mainCommand = buildInstallerCommand(activePlatform, scriptUrl, orderedSelected);
    const mainCommandEl = root.querySelector<HTMLElement>('[data-installer-command]');
    if (mainCommandEl) {
      mainCommandEl.textContent = mainCommand;
    }

    const mainCopyBtn = root.querySelector<HTMLElement>('[data-installer-copy]');
    if (mainCopyBtn) {
      mainCopyBtn.setAttribute('data-copy-text', mainCommand);
    }

    for (const sourceLink of root.querySelectorAll<HTMLAnchorElement>('[data-installer-source]')) {
      sourceLink.setAttribute('href', scriptHref);
      sourceLink.textContent = scriptName;
    }

    const summaryEl = root.querySelector<HTMLElement>('[data-installer-summary]');
    if (summaryEl) {
      if (orderedSelected.length === 0) {
        summaryEl.textContent = 'Interactive picker (or check plugins below)';
      } else {
        summaryEl.textContent = `Installing ${orderedSelected.length} selected: ${orderedSelected.join(', ')}`;
      }
    }

    const clearBtn = root.querySelector<HTMLButtonElement>('[data-installer-clear]');
    if (clearBtn) {
      clearBtn.disabled = orderedSelected.length === 0;
    }

    const selectAllBtn = root.querySelector<HTMLButtonElement>('[data-installer-select-all]');
    if (selectAllBtn) {
      selectAllBtn.disabled =
        orderedPluginNames.length > 0 &&
        orderedPluginNames.every((name) => selectedPlugins.has(name));
    }

    for (const checkbox of root.querySelectorAll<HTMLInputElement>('[data-plugin-select]')) {
      const pluginName = checkbox.getAttribute('data-plugin-select');
      if (pluginName) {
        checkbox.checked = selectedPlugins.has(pluginName);
      }
    }

    for (const codeEl of root.querySelectorAll<HTMLElement>('[data-plugin-command]')) {
      const pluginName = codeEl.getAttribute('data-plugin-command');
      if (!pluginName) {
        continue;
      }
      const pluginCommand = buildInstallerCommand(activePlatform, scriptUrl, [pluginName]);
      codeEl.textContent = pluginCommand;
      const copyBtn = root.querySelector<HTMLElement>(`[data-plugin-copy="${pluginName}"]`);
      if (copyBtn) {
        copyBtn.setAttribute('data-copy-text', pluginCommand);
      }
    }
  };

  const handleClick = (event: Event): void => {
    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) {
      return;
    }

    const platformBtn = rawTarget.closest<HTMLButtonElement>('[data-installer-platform]');
    if (platformBtn && (!(root instanceof Node) || root.contains(platformBtn))) {
      const nextPlatform = platformBtn.getAttribute('data-installer-platform');
      if (isInstallerPlatform(nextPlatform) && nextPlatform !== activePlatform) {
        activePlatform = nextPlatform;
        sync();
      }
      return;
    }

    const selectAllBtn = rawTarget.closest<HTMLButtonElement>('[data-installer-select-all]');
    if (selectAllBtn && (!(root instanceof Node) || root.contains(selectAllBtn))) {
      for (const name of orderedPluginNames) {
        selectedPlugins.add(name);
      }
      sync();
      return;
    }

    const clearBtn = rawTarget.closest<HTMLButtonElement>('[data-installer-clear]');
    if (clearBtn && (!(root instanceof Node) || root.contains(clearBtn))) {
      selectedPlugins.clear();
      sync();
    }
  };

  const handleChange = (event: Event): void => {
    const rawTarget = event.target;
    if (!(rawTarget instanceof HTMLInputElement)) {
      return;
    }
    const pluginName = rawTarget.getAttribute('data-plugin-select');
    if (!pluginName || (root instanceof Node && !root.contains(rawTarget))) {
      return;
    }
    if (rawTarget.checked) {
      selectedPlugins.add(pluginName);
    } else {
      selectedPlugins.delete(pluginName);
    }
    sync();
  };

  sync();

  if (!('addEventListener' in root) || !('removeEventListener' in root)) {
    return () => {};
  }

  const eventTarget = root as EventTarget;
  eventTarget.addEventListener('click', handleClick);
  eventTarget.addEventListener('change', handleChange);

  return () => {
    eventTarget.removeEventListener('click', handleClick);
    eventTarget.removeEventListener('change', handleChange);
  };
}
