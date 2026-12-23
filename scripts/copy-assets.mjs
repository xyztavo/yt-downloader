// Copies the large runtime files from the pinned npm packages into public/:
//   - Pyodide snapshot with yt-dlp ready to run (yt-dlp-wasm)
//   - Pyodide runtime (so the site does not depend on a CDN)
//   - ffmpeg.wasm single-thread core
// Runs automatically before `npm run dev` and `npm run build`.

import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modules = path.join(root, 'node_modules');
const publicDir = path.join(root, 'public');

// If VITE_FFMPEG_CORE_URL is set (.env.local or environment), the ffmpeg core
// comes from elsewhere and does not need to be copied into public/.
for (const name of ['.env.local', '.env']) {
  try {
    process.loadEnvFile(path.join(root, name));
  } catch {
    /* optional file */
  }
}
const ffmpegFromCdn = Boolean((process.env.VITE_FFMPEG_CORE_URL ?? '').trim());
if (ffmpegFromCdn) {
  // Drop an old copy so the 33 MB core does not end up in dist/.
  rmSync(path.join(publicDir, 'ffmpeg'), { recursive: true, force: true });
}

const files = [
  ['@project516/yt-dlp-wasm/dist/snapshot.bin', 'ytdlp/snapshot.bin'],
  // Pyodide: only what is needed to boot the snapshot (no maps, HTML or types).
  ['pyodide/pyodide.mjs', 'pyodide/pyodide.mjs'],
  ['pyodide/pyodide.asm.mjs', 'pyodide/pyodide.asm.mjs'],
  ['pyodide/pyodide.asm.wasm', 'pyodide/pyodide.asm.wasm'],
  ['pyodide/python_stdlib.zip', 'pyodide/python_stdlib.zip'],
  ['pyodide/pyodide-lock.json', 'pyodide/pyodide-lock.json'],
  ['pyodide/package.json', 'pyodide/package.json'],
  ...(ffmpegFromCdn
    ? []
    : [
        ['@ffmpeg/core/dist/esm/ffmpeg-core.js', 'ffmpeg/ffmpeg-core.js'],
        ['@ffmpeg/core/dist/esm/ffmpeg-core.wasm', 'ffmpeg/ffmpeg-core.wasm'],
      ]),
];

let copied = 0;
let total = 0;
for (const [from, to] of files) {
  const source = path.join(modules, from);
  const destination = path.join(publicDir, to);
  if (!existsSync(source)) {
    console.error(`[assets] Missing file: ${source}. Run "npm install" first.`);
    process.exit(1);
  }
  const sourceSize = statSync(source).size;
  total += sourceSize;
  mkdirSync(path.dirname(destination), { recursive: true });
  if (existsSync(destination) && statSync(destination).size === sourceSize) continue;
  copyFileSync(source, destination);
  copied++;
  console.log(`[assets] ${to} (${(sourceSize / 1024 / 1024).toFixed(1)} MB)`);
}
console.log(`[assets] ${copied} file(s) copied; ${(total / 1024 / 1024).toFixed(1)} MB in public/ (generated, not versioned).`);
if (ffmpegFromCdn) {
  console.log(`[assets] VITE_FFMPEG_CORE_URL is set: ffmpeg core not copied (loaded from ${process.env.VITE_FFMPEG_CORE_URL}).`);
}
