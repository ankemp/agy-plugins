import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOKENS_CSS_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'tokens.css',
);

export {
  computeThemeFromColor,
  createSidecarClient,
  observeHostTheme,
  syncScheme,
} from './client.mjs';
