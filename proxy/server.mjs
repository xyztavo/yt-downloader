// Runs the same proxy logic as src/worker.js as a plain Node.js server.
// Use it on a residential connection together with Cloudflare Tunnel to avoid
// YouTube's datacenter-IP bot checks (Workers always egress from Cloudflare).
//
//   ALLOWED_ORIGINS="https://xyztavo.github.io" ACCESS_KEY="..." node server.mjs
//
// Environment (or proxy/.dev.vars):
//   ALLOWED_ORIGINS  comma-separated frontend origins (default: localhost dev ports)
//   ACCESS_KEY       required access key (same value as the frontend's VITE_PROXY_KEY)
//   HOST, PORT       listen address (default 127.0.0.1:8787)

import { existsSync } from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import worker from './src/worker.js';

const here = fileURLToPath(new URL('.', import.meta.url));
if (existsSync(`${here}.dev.vars`)) {
  try {
    process.loadEnvFile(`${here}.dev.vars`);
  } catch {
    /* ignore malformed file */
  }
}

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const env = {
  ALLOWED_ORIGINS:
    process.env.ALLOWED_ORIGINS ||
    'http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173',
  ACCESS_KEY: process.env.ACCESS_KEY || '',
};

if (!env.ACCESS_KEY) {
  console.error('ACCESS_KEY is not set (environment or proxy/.dev.vars).');
  process.exit(1);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host || `${HOST}:${PORT}`}${req.url || '/'}`;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else headers.set(name, value);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? 'half' : undefined,
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(res);
    else res.end();
  } catch (error) {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Proxy error: ${error?.message ?? error}`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`yt-downloader proxy listening on http://${HOST}:${PORT}`);
});
