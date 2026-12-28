import './styles/tokens.css';
import './styles/base.css';
import './styles/sections.css';
import './styles/workbench.css';

import catalog from 'virtual:agy-catalog';
import { getOrderedPlugins } from './lib/catalog';
import { bindCopyButtons } from './lib/clipboard';
import { bindPageHideCleanup, detectPlatform, initInstallerController } from './lib/installer';
import { initParallax } from './lib/parallax';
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
  const syncHeaderScroll = (): void => {
    if (!header) {
      return;
    }
    header.classList.toggle('is-scrolled', window.scrollY > 12);
  };

  syncHeaderScroll();
  window.addEventListener('scroll', syncHeaderScroll, { passive: true });

  bindPageHideCleanup(window, () => {
    window.removeEventListener('scroll', syncHeaderScroll);
    cleanupParallax();
    cleanupWorkbench();
    cleanupInstaller();
    cleanupCopy();
    themeController.destroy();
  });
}
