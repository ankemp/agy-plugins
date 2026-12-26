import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const highlightsThemesLoaderStub = decodeURIComponent(
  new URL('./src/lib/stubs/highlights-themes-loader.ts', import.meta.url).pathname,
);
const shikiNoopStub = decodeURIComponent(
  new URL('./src/lib/stubs/shiki-noop.ts', import.meta.url).pathname,
);
const mainHighlightsNoopStub = decodeURIComponent(
  new URL('./src/lib/stubs/main-highlights-noop.ts', import.meta.url).pathname,
);

/**
 * Main-build-only plugin that redirects `@pierre/highlights` and `@pierre/diffs`'s
 * main-thread `./backends/highlights.js` dynamic import to a lightweight noop stub.
 *
 * Omitted from `worker.plugins` so the ES worker bundle keeps the real
 * `@pierre/highlights` package, and scoped to `apply: 'build'` so Vitest is
 * unaffected.
 */
function stubMainThreadHighlights(): Plugin {
  return {
    name: 'stub-main-thread-highlights',
    enforce: 'pre',
    apply: 'build',
    resolveId(source, importer) {
      if (source === '@pierre/highlights') {
        return mainHighlightsNoopStub;
      }
      if (
        (source === './backends/highlights.js' || source === './backends/highlights') &&
        importer &&
        /[\\/]@pierre[\\/]diffs[\\/]/.test(importer)
      ) {
        return mainHighlightsNoopStub;
      }
      return null;
    },
  };
}

export default defineConfig({
  base: '/review/',
  plugins: [stubMainThreadHighlights(), react()],
  resolve: {
    alias: [
      {
        find: /^@pierre\/highlights\/themes\/loader$/,
        replacement: highlightsThemesLoaderStub,
      },
      {
        find: /^@pierre\/theming\/themes$/,
        replacement: shikiNoopStub,
      },
      {
        find: /^shiki\/(core|langs|textmate|wasm|engine\/oniguruma|engine\/javascript)$/,
        replacement: shikiNoopStub,
      },
    ],
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: '../../../dist/plugins/agy-review-board/sidecars/review/dist',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            {
              name: 'vendor-pierre-diffs',
              test: /[\\/]node_modules[\\/](?:@pierre[\\/](?:diffs|patches|theming)|diff|hast-util-to-html|property-information|lru_map)[\\/]/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4173',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
  },
});
