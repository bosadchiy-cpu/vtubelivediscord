import { defineConfig } from 'vite';

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1000, // renderers are lazy chunks loaded from disk, size is fine
    rollupOptions: { input: { main: 'index.html', overlay: 'overlay.html', obs: 'obs.html' } },
  },
});

