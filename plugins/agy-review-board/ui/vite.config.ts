import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const highlightsThemesLoaderStub = decodeURIComponent(
  new URL('./src/lib/stubs/highlights-themes-loader.ts', import.meta.url).pathname,
);
const shikiNoopStub = decodeURIComponent(
  new URL('./src/lib/stubs/shiki-noop.ts', import.meta.url).pathname,
);

export default defineConfig({
  base: '/review/',
  plugins: [react()],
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
