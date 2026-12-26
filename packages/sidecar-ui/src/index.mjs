import path from 'node:path';

const SRC_DIR = import.meta.dirname;

export const TOKENS_CSS_PATH = path.join(SRC_DIR, 'tokens.css');
export const CLIENT_ENTRY_PATH = path.join(SRC_DIR, 'client.mjs');

export {
  computeThemeFromColor,
  createSidecarClient,
  observeHostTheme,
  syncScheme,
} from './client.mjs';
