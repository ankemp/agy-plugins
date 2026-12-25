import catalog from 'virtual:agy-catalog';

const root = document.querySelector<HTMLElement>('#app');
if (root) {
  root.textContent = `${catalog.marketplaceName} (${catalog.plugins.length} plugins)`;
}
