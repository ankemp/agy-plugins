import './styles/tokens.css';
import './styles/base.css';
import './styles/sections.css';
import './styles/workbench.css';

import catalog from 'virtual:agy-catalog';
import { bindCopyButtons } from './lib/clipboard';
import { initThemeController, readStoredTheme } from './lib/theme';
import { renderPage } from './render/page';
import { initWorkbench } from './workbench/index';

const root = document.querySelector<HTMLElement>('#app');

if (root) {
  const initialTheme = readStoredTheme();
  root.innerHTML = renderPage(catalog, import.meta.env.BASE_URL, initialTheme);

  const themeController = initThemeController(document);
  const workbenchEl = root.querySelector<HTMLElement>('[data-wb]');
  const cleanupWorkbench = workbenchEl ? initWorkbench(workbenchEl) : () => {};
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

  window.addEventListener(
    'pagehide',
    () => {
      window.removeEventListener('scroll', syncHeaderScroll);
      cleanupWorkbench();
      cleanupCopy();
      themeController.destroy();
    },
    { once: true },
  );
}
