import { defineConfig } from 'vite';

export default defineConfig({
  // Base relativa: o app local funciona em qualquer origem (http://127.0.0.1:8787,
  // GitHub Pages etc.) falando com o backend Go em /api.
  base: './',
  build: {
    target: 'es2022',
  },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
});
