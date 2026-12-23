import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/review/',
  plugins: [react()],
  worker: {
    format: 'es',
  },
  build: {
    outDir: '../sidecars/review/dist',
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
  },
});
