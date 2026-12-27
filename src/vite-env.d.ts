/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** URL do backend Go local (padrao http://127.0.0.1:8787/). */
  readonly VITE_PROXY_URL?: string;
  /** Chave de acesso do backend (a mesma de ACCESS_KEY). */
  readonly VITE_PROXY_KEY?: string;
  /** A partir de quantos MB o downloader pede confirmação antes de baixar. Padrão: 150. */
  readonly VITE_LARGE_FILE_MB?: string;
  /**
   * Opcional: URL da pasta com ffmpeg-core.js e ffmpeg-core.wasm (ex.:
   * https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/esm). Quando definida,
   * o build não copia o núcleo do ffmpeg para public/ffmpeg/.
   */
  readonly VITE_FFMPEG_CORE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
