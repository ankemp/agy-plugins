import './styles/tokens.css';
import './styles/base.css';
import './styles/sections.css';
import './styles/workbench.css';

import catalog from 'virtual:agy-catalog';
import { getOrderedPlugins } from './lib/catalog';
import { bindCopyButtons } from './lib/clipboard';
import { bindPageHideCleanup, detectPlatform, initInstallerController } from './lib/installer';
import { getForcedProgress, initParallax, markScreenshotReady } from './lib/parallax';
import { initThemeController, readStoredTheme } from './lib/theme';
import { renderPage } from './render/page';
import { initWorkbench } from './workbench/index';

const root = document.querySelector<HTMLElement>('#app');

if (root) {
  const initialTheme = readStoredTheme();
  const initialPlatform = detectPlatform();
  root.innerHTML = renderPage(catalog, import.meta.env.BASE_URL, initialTheme, initialPlatform);

  const themeController = initThemeController(document);
  const cleanupParallax = initParallax(root, window);
  const workbenchEl = root.querySelector<HTMLElement>('[data-wb]');
  const cleanupWorkbench = workbenchEl ? initWorkbench(workbenchEl) : () => {};
  const cleanupInstaller = initInstallerController(root, {
    baseUrl: import.meta.env.BASE_URL,
    orderedPluginNames: getOrderedPlugins(catalog.plugins).map((plugin) => plugin.name),
    repositoryUrl: catalog.repositoryUrl,
    initialPlatform,
    installerUrls: catalog.installerUrls,
  });
  const cleanupCopy = bindCopyButtons(root);

  const header = root.querySelector<HTMLElement>('[data-site-header]');
  const forcedP = getForcedProgress(window);
  const syncHeaderScroll = (): void => {
    if (!header) {
      return;
    }
    header.classList.toggle(
      'is-scrolled',
      window.scrollY > 12 || (forcedP !== null && forcedP > 0.02),
    );
  };

  if (window.location.hash.length > 1) {
    try {
      const id = decodeURIComponent(window.location.hash.slice(1));
      document.getElementById(id)?.scrollIntoView({ behavior: 'auto' });
    } catch {
      // ignore malformed hash
    }
  }

  syncHeaderScroll();
  window.addEventListener('scroll', syncHeaderScroll, { passive: true });

  if (new URLSearchParams(window.location.search).get('screenshot') === '1') {
    void markScreenshotReady(document, window);
  }

  bindPageHideCleanup(window, () => {
    window.removeEventListener('scroll', syncHeaderScroll);
    cleanupParallax();
    cleanupWorkbench();
    cleanupInstaller();
    cleanupCopy();
    themeController.destroy();
  });
}
