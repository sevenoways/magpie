import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // Relative asset URLs, so the built UI works wherever it is mounted. Home
  // Assistant serves an add-on panel from /api/hassio_ingress/<token>/, and an
  // absolute /assets/index.js would 404 there.
  base: './',
  plugins: [react()],
  server: {
    port: 5273,
    // During development the UI runs on its own port, so API and WebSocket
    // calls are proxied to the Magpie server rather than hard-coding an origin
    // into the client.
    proxy: {
      '/api': { target: 'http://localhost:8080', changeOrigin: true },
      '/ws': { target: 'ws://localhost:8080', ws: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
