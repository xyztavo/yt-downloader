#!/usr/bin/env node
// yt-dlp smoke test in Node (no browser, no proxy).
// Lists the formats YouTube is offering; optionally downloads one format to a temp dir.
//
// Usage:
//   node scripts/smoke-node.mjs [url] [formatId]
//
// Requires Node.js >= 25 (the @project516/yt-dlp-wasm requirement) with JSPI.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createYtDlp } from '@project516/yt-dlp-wasm';

const url = process.argv[2] ?? 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const formatId = process.argv[3];

const ytdlp = await createYtDlp({
  onLog: (line, stream) => {
    if (stream === 'stderr' && /WARNING|ERROR/.test(line)) console.error(`[yt-dlp] ${line}`);
  },
});

try {
  console.log(`Analyzing ${url} ...`);
  const info = await ytdlp.extractInfo(url, { noplaylist: true });
  console.log(`Title: ${info.title}`);
  console.log(`Duration: ${info.duration}s | id: ${info.id}`);
  console.log(`Formats: ${info.formats?.length ?? 0}\n`);

  console.log('id'.padEnd(10), 'ext'.padEnd(6), 'video'.padEnd(22), 'audio'.padEnd(16), 'height'.padEnd(7), 'kbps'.padEnd(8), 'MB');
  for (const format of info.formats ?? []) {
    const size = format.filesize ?? format.filesize_approx;
    const sizeMb = typeof size === 'number' ? (size / 1024 / 1024).toFixed(1) : '-';
    console.log(
      String(format.format_id).padEnd(10),
      String(format.ext ?? '-').padEnd(6),
      String(format.vcodec ?? '-').slice(0, 21).padEnd(22),
      String(format.acodec ?? '-').slice(0, 15).padEnd(16),
      String(format.height ?? '-').padEnd(7),
      String(format.tbr !== null && format.tbr !== undefined ? Math.round(format.tbr) : '-').padEnd(8),
      sizeMb,
    );
  }

  if (formatId) {
    const outputDir = mkdtempSync(path.join(tmpdir(), 'ytdlp-smoke-'));
    console.log(`\nDownloading format ${formatId} to ${outputDir} ...`);
    const files = await ytdlp.download(
      info,
      { format: formatId, noplaylist: true, fixup: 'never', outtmpl: '%(title).120B [%(id)s].%(ext)s' },
      { outputDir },
    );
    for (const file of files) console.log(`Saved: ${file.path} (${file.size} bytes, ${file.mimeType})`);
  }
} finally {
  await ytdlp.close();
}
