import { defineConfig } from 'vite';

export default defineConfig({
  // Base relativa: o site funciona em qualquer subcaminho (GitHub Pages,
  // Cloudflare Pages, etc.) sem recompilar.
  base: './',
  // A biblioteca do yt-dlp cria o próprio Worker com new URL('./worker.mjs',
  // import.meta.url); pré-agrupar quebraria esse caminho. O ffmpeg.wasm tem o
  // mesmo padrão para o worker da classe.
  optimizeDeps: {
    exclude: ['@project516/yt-dlp-wasm', '@ffmpeg/ffmpeg'],
  },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 3000,
  },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
});
