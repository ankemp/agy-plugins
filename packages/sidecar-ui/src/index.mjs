import path from 'node:path';

const SRC_DIR = import.meta.dirname;

export const TOKENS_CSS_PATH = path.join(SRC_DIR, 'tokens.css');
export const BASE_CSS_PATH = path.join(SRC_DIR, 'base.css');
export const CLIENT_ENTRY_PATH = path.join(SRC_DIR, 'client.mjs');

export {
  computeThemeFromColor,
  copyTextSafe,
  createSidecarClient,
  createVisibilityPoller,
  downloadBlobSafe,
  observeHostTheme,
  syncScheme,
} from './client.mjs';
