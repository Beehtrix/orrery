import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./web/src', import.meta.url)) } },
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: {
    // IPv4 explicitly: "localhost" can resolve to ::1 only, which the dev container port forwarding does not reach.
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // File events do not reach the dev container through the Windows bind mount, so poll.
    // Every poll is a stat over the Windows share; once a second keeps that load low.
    watch: { usePolling: true, interval: 1000, binaryInterval: 3000 },
    proxy: {
      '/api': { target: 'http://localhost:8080', changeOrigin: false },
      '/oauth': { target: 'http://localhost:8080', changeOrigin: false },
    },
  },
  test: { root: '.', include: ['test/**/*.test.ts'] },
} as never);
