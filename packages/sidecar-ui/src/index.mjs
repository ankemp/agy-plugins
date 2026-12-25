import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

export const TOKENS_CSS_PATH = path.join(SRC_DIR, 'tokens.css');
export const CLIENT_ENTRY_PATH = path.join(SRC_DIR, 'client.mjs');

export {
  computeThemeFromColor,
  createSidecarClient,
  observeHostTheme,
  syncScheme,
} from './client.mjs';
