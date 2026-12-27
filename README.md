# yt

Personal YouTube downloader that runs in the browser: MP4 (no re-encoding) and MP3 (128/192/320 kbps).
There are two engines: an optional **native Go backend** (`server/`, compiled single binary with no Python/Pyodide in the
browser) and the original in-browser fallback where yt-dlp runs on Pyodide in a Web Worker, JS challenges are solved by
yt-dlp-ejs on the browser's own JS engine, and ffmpeg.wasm merges or converts the files. The frontend probes
`/api/health` on the configured proxy URL and uses the Go backend automatically when it answers; otherwise it falls back
to Pyodide. Only the CORS relay / API endpoint is server-side.

Use it only for videos you own or are allowed to download. No DRM, paywall or login bypass.

## How it works

```
Browser (static Vite + TypeScript)
├── src/main.ts             UI, progress, cancel, large-file confirmation
├── Go backend (optional, server/ single binary, auto-detected via /api/health)
│   ├── native yt-dlp subprocesses limited by MAX_WORKERS (goroutines + semaphore)
│   ├── robust client fallback: default+cookies → clients+cookies → web_embedded
│   ├── HLS fallback remuxed to MP4 with native ffmpeg
│   ├── job API: POST /api/extract, POST /api/jobs, NDJSON progress, file streaming
│   └── legacy CORS relay for yt-dlp-wasm (replaces proxy/server.mjs on :8787)
├── Fallback: @project516/yt-dlp-wasm 0.9.2
│   └── Web Worker (Pyodide 314.0.8): yt-dlp 2026.12.12 + yt-dlp-ejs 0.9.0
├── @ffmpeg/ffmpeg 0.13.0 + @ffmpeg/core 0.13.0 (single-thread)
│   ├── MP4: H.264/AV1 video + AAC audio, -c copy
│   └── MP3: libmp3lame, -ac 2
└── fetch → Go backend / Cloudflare Worker → youtube.com / *.googlevideo.com
```

- The library wraps upstream yt-dlp unmodified. Only its documented API is used (`createYtDlp`, `extractInfo`,
  `download`, `terminate`, `onLog`).
- Pasting a YouTube link starts analysis. Opening or pasting an auto-start link (below) analyzes and downloads
  immediately; the Analyze button remains as a fallback.
- yt-dlp never merges anything here. The app downloads one format at a time, then ffmpeg.wasm merges video + audio or
  converts audio, so download and conversion have separate progress bars and cancellation.
- MP4 is always stream copy. Only direct https formats in an `mp4` container are eligible: H.264/AV1/VP9 video + AAC
  in `m4a`, or a progressive MP4 that already has both. HLS (`m3u8_native`) is excluded. Per height, H.264 + AAC wins;
  AV1 only appears where H.264 does not exist (usually 1440p and 2160p) and is labelled as such.
- MP3 uses the highest-bitrate audio-only stream as source (falls back to the best progressive MP4). The
  "Metadata + thumbnail" checkbox (on by default) embeds ID3 title/artist tags and the video thumbnail as cover art.
- **M4A (original audio, no MP3 encoding):** copies the audio stream as-is — AAC in `.m4a` (preferred for
  compatibility) or Opus/WebM when no m4a exists. If a video only offers a muxed MP4 (progressive or the
  `web_embedded` HLS fallback), the picker prefers AAC-LC (`mp4a.40.2`) and the smallest video stream that carries
  it (~13 MB instead of ~100 MB for 4 minutes) and only its AAC track is extracted with `-c:a copy` (no re-encode,
  under a second). With the Go backend, that extraction runs on the server (`audioOnly: true` in `POST /api/jobs`),
  so the browser receives a ready `.m4a` and skips ffmpeg.wasm entirely. No tags or cover are written. This is the
  fastest audio mode because libmp3lame never runs.
- Output names are the video title plus quality or bitrate (`Title 1080p60.mp4`, `Title 192kbps.mp3`); no video id.
- Files ≥ 150 MB (`VITE_LARGE_FILE_MB`) show a warning and require confirmation. Everything stays in the tab's memory.
- Assets (yt-dlp snapshot, Pyodide, ffmpeg core) are copied from the pinned npm packages into `public/` at build time;
  no CDN is needed by default.

## Layout

```
index.html
src/
  main.ts        UI flow and state
  style.css      minimal dark theme
  formats.ts     MP4/MP3 selection logic
  ytdlp.ts       yt-dlp runtime, retries, one-format download
  ffmpeg.ts      ffmpeg.wasm merge / MP3 conversion
  cover.ts       thumbnail lookup for MP3 cover art
  autostart.ts   share-link parsing (?url=...&type=...&quality=...)
  errors.ts      error messages
  util.ts        formatting
  types.ts
tests/           76 unit tests + real YouTube format fixture
scripts/
  copy-assets.mjs
  smoke-node.mjs
server/           # Go backend (own go.mod, stdlib only, ~single binary)
  main.go         # HTTP server, CORS/auth middleware, API routes
  config.go       # env / proxy/.dev.vars loader, MAX_WORKERS
  ytdlp.go        # yt-dlp discovery/auto-download, retries, format normalization
  jobs.go         # goroutine jobs, progress events, HLS→MP4 remux, audio-only m4a extraction, cleanup
  proxy.go        # legacy yt-dlp-wasm CORS relay (replaces proxy/server.mjs)
  server_test.go
proxy/
  src/worker.js
  test/worker.test.mjs   12 tests
  server.mjs              # same proxy logic as a Node server (residential egress)
  wrangler.toml
.github/workflows/deploy-pages.yml
```

## Requirements

- Node.js ≥ 25 (Node 26 recommended).
- A browser with JSPI: Chrome/Edge 137+, Firefox 153+ or Safari 27+, on `https://` or `http://localhost`.
- A Cloudflare account for the Worker (or run the Go backend locally/behind Cloudflare Tunnel).
- Go ≥ 1.24 + ffmpeg on PATH for the native backend (`server/`). Node, Deno or Bun must be on the server
  host's PATH as yt-dlp's JS runtime (the Go process passes `--js-runtimes` automatically).

## Run locally

```bash
npm install
(cd proxy && npm install)
```

Proxy (port 8787):

```bash
cd proxy
cp .dev.vars.example .dev.vars     # set ACCESS_KEY, e.g. openssl rand -hex 24
npm run dev
```

Frontend (port 5173), in another terminal:

```bash
cp .env.example .env.local         # VITE_PROXY_URL=http://127.0.0.1:8787/ and VITE_PROXY_KEY=<same key>
npm run dev
```

First analysis downloads ~30 MB (yt-dlp snapshot + Pyodide); first conversion loads ~33 MB of ffmpeg. Both are
cached by the browser.

### Go backend (native, recommended locally / over the tunnel)

`server/` is a separate Go module (standard library only, no fx/DI framework needed for this small surface).
Build and run it on port 8787 instead of `proxy/server.mjs`:

```bash
npm run build:server                # builds server/ytd-server
./server/ytd-server                 # reads ACCESS_KEY/ALLOWED_ORIGINS from proxy/.dev.vars or env
# or: MAX_WORKERS=8 ./server/ytd-server
npm run dev                         # frontend probes /api/health and switches automatically
```

- Reuses the same `ACCESS_KEY`, `HOST`, `PORT` and `ALLOWED_ORIGINS` as the Node proxy; `.dev.vars` is loaded
  automatically (or set `YT_DOWNLOADER_ENV`).
- Looks for `yt-dlp` in `YTDLP_PATH`, PATH, then `~/.cache/yt-downloader/yt-dlp`; if missing it downloads the official
  standalone `yt-dlp` release there. It also needs `ffmpeg` for HLS→MP4 remux (and Node/Deno/Bun for yt-dlp-ejs).
- `MAX_WORKERS` (default 8) caps concurrent native `yt-dlp` processes; each download job runs in its own goroutine and
  progress streams as NDJSON (`POST /api/extract`, `POST /api/jobs`, `GET /api/jobs/{id}/events`, `/file`, `DELETE`).
- The legacy yt-dlp-wasm CORS relay (`/?url=...`) is also implemented, so the same binary can serve both modes.
- Parallel M4A playlist mode uses the reported `maxWorkers` on the backend instead of Pyodide Workers (up to 8).
- `YTDLP_CACHE_DIR` overrides the binary/cache directory; `FFMPEG_PATH` overrides ffmpeg.

If you run the Go backend behind Cloudflare Tunnel, point the frontend Proxy URL at that tunnel URL; `/api/health`
is probed automatically and the browser remains stateless.

## Tests

```bash
npm test                           # 76 unit tests
npm run typecheck
npm run test:server                # Go unit tests
(cd proxy && npm test)             # 12 proxy tests
npm run smoke:node                 # yt-dlp in Node: list formats
npm run smoke:node -- "https://www.youtube.com/watch?v=jNQXAC9IVRw" 140   # download one format to a temp dir
npm run build && npm run preview   # production build on :4173
```

Proxy check with the local Worker running:

```bash
curl -i -X OPTIONS 'http://127.0.0.1:8787/?url=https%3A%2F%2Fwww.youtube.com%2F' \
  -H 'Origin: http://localhost:5173' -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: x-ytdlp-headers, x-ytdlp-key'

curl -s -D - -o /dev/null 'http://127.0.0.1:8787/?url=https%3A%2F%2Fwww.youtube.com%2Frobots.txt' \
  -H 'Origin: http://localhost:5173' -H 'X-Ytdlp-Key: YOUR_KEY'
```

## Proxy

Protocol (compatible with yt-dlp-wasm): request `/?url=<encoded target>` with `X-Ytdlp-Key` and
`X-Ytdlp-Headers` (JSON of headers the browser cannot set directly, including `Range`, `Cookie`, `User-Agent`).
Response streams the upstream body; the real status, reason and headers come back in `X-Ytdlp-Status`,
`X-Ytdlp-Reason` and `X-Ytdlp-Response-Headers`. Redirects are not followed.

- Origins: exact list in `ALLOWED_ORIGINS` (`http://localhost:*` supported). `*` is rejected.
- Key: `ACCESS_KEY` is required; requests without a matching `X-Ytdlp-Key` get 403.
- Targets: https only, default port, no credentials, and only `youtube.com`, `youtu.be`, `youtube-nocookie.com`,
  `googlevideo.com` or their subdomains. A redirect to `google.com/sorry` is never fetched: it is returned to yt-dlp
  as a synthetic 429 bot check.
- Methods: GET, HEAD, POST, OPTIONS. Bodies and responses are streamed, never buffered.
- The key is visible in the frontend bundle. It keeps random sites and scanners off the Worker; it is not a secret.

Run the same proxy on a normal machine (residential egress, e.g. behind Cloudflare Tunnel):

```bash
cd proxy
# ACCESS_KEY and optional ALLOWED_ORIGINS come from the environment or proxy/.dev.vars
ALLOWED_ORIGINS="https://xyztavo.github.io" ACCESS_KEY="<key>" PORT=8787 npm run serve
```

Or publish it with Cloudflare Tunnel: create a tunnel, add a Published application route
`ytproxy.lunai.monster` → `http://127.0.0.1:8787`, save the token in `~/.cloudflared/ytproxy.token`, and run
`cloudflared tunnel run --token-file ~/.cloudflared/ytproxy.token`.

Deploy the Worker:

```bash
cd proxy
npx wrangler login
# set ALLOWED_ORIGINS in wrangler.toml to your real origin, e.g. "https://USERNAME.github.io"
npx wrangler deploy
npx wrangler secret put ACCESS_KEY
```

If YouTube answers "Sign in to confirm you're not a bot" through the Worker, the app retries up to 3 times and now
also retries alternate clients even when cookies are loaded. Cloudflare Workers use shared datacenter IPs; for a
permanent residential setup run the Go backend (`server/ytd-server`) on the home machine behind Cloudflare Tunnel and
point `VITE_PROXY_URL` (or the app's Proxy URL) at it — the frontend auto-detects `/api/health`.

## Deploy the frontend

The build outputs `dist/` with relative paths, so it works from any subpath.

GitHub Pages is set up: push to `main`, enable **Settings → Pages → GitHub Actions**, and add the Actions variable
`VITE_PROXY_URL` plus the secret `VITE_PROXY_KEY` (Settings → Secrets and variables → Actions). Then add
`https://USERNAME.github.io` to `ALLOWED_ORIGINS` and redeploy the Worker.

Cloudflare Pages rejects files above 25 MiB and `ffmpeg-core.wasm` is ~33 MB. For that host, build with:

```
VITE_FFMPEG_CORE_URL=https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/esm
```

`copy-assets` then leaves `public/ffmpeg/` out and ffmpeg.wasm loads its core from jsDelivr at the same pinned
version.

## Auto-start links

Open (or paste into the field) a link with options to analyze and start the download without further clicks:

```
https://USERNAME.github.io/yt-downloader/?url=https%3A%2F%2Fyoutu.be%2FVIDEO&type=mp3&quality=max
https://USERNAME.github.io/yt-downloader/?url=VIDEO_ID&type=mp4&quality=1080
https://USERNAME.github.io/yt-downloader/?v=VIDEO_ID&type=mp3&quality=320
```

- `url` or `link`: YouTube URL, `youtu.be/...`, or a bare video id; `v=VIDEO_ID` also works on the app URL.
- `type`: `mp3` (or `audio`) or `mp4`. Without `type`, `quality` or a bang the link is only analyzed — the download
  never starts by itself; the page waits for you to pick MP4/MP3 (the format tabs default to MP4). 
- `quality` (alias `q`):
  - MP3: `128`, `192`, `320`, or `max` (320). Default `192`.
  - MP4: `max` (highest option listed, e.g. 2160p AV1), `h264` (best H.264), or a height such as `1080` / `720`
    (exact height if available, otherwise the closest below). Default is the usual H.264 pick.
- Pasting a YouTube URL with `&type=...` added, e.g. `https://www.youtube.com/watch?v=VIDEO&type=mp3&quality=max`,
  works as an auto-start link too; a plain YouTube URL only analyzes.
- The query string is removed from the address bar after it is read, so refreshing does not download again.
- Large files (≥ 150 MB) still pause at the confirmation dialog.

### As a browser search engine (bang-style)

The app also accepts `?q=`, so it can be registered directly as a custom search engine (Chrome/Edge: Settings →
Search engines → Add; Firefox: Settings → Search → Add). Use `https://USERNAME.github.io/yt-downloader/?q=%s` with a
keyword such as `yt`, then type in the address bar:

```
yt https://youtu.be/VIDEO             analyze only; pick MP4 or MP3 on the page
yt !mp3 https://youtu.be/VIDEO        MP3 320, starts right away
yt !mp3 192 https://youtu.be/VIDEO    MP3 192, starts right away
yt !mp4 1080 https://youtu.be/VIDEO   MP4 1080, starts right away
yt !mp4 max https://youtu.be/VIDEO    MP4 highest option listed, starts right away
```

`!mp3` (aliases `!audio`, `!ytmp3`) and `!mp4` (aliases `!video`, `!ytmp4`, `!ytdl`) are recognized; other
`!bangs` are left alone. A bare video id works too. The bang and an optional quality token can also come **after**
the link — `yt https://youtu.be/VIDEO !mp3`, `!mp4 1080 <link>`, `<link> 720 !mp4` — both in the `?q=` value and
when typed or pasted into the URL field (`URL !mp3` analyzes and downloads MP3 320 right away).

**Unduck:** the hosted `unduck.link` uses a fixed bang list, so you cannot add your own bang there. Either use the
custom search engine above (same address-bar workflow, no Unduck needed), or run your own Unduck
(`T3-Content/unduck`) and add custom bangs in `scripts/custom-bangs.json`:

```json
[
  { "t": "ytmp3", "d": "xyztavo.github.io", "u": "https://xyztavo.github.io/yt-downloader/?url={{{s}}}&type=mp3&quality=max" },
  { "t": "ytmp4", "d": "xyztavo.github.io", "u": "https://xyztavo.github.io/yt-downloader/?url={{{s}}}&type=mp4&quality=max" }
]
```

Unduck leaves `/` unencoded when substituting `{{{s}}}` (`https%3A//youtu.be/ID`); the app parses that form too.

### Embedding (Chartools)

`?embed=1` is used by the Chartools project (`/Projects/mania-bridge`). Inside an iframe the page posts
`{type:'ytdlp:ready'}` to the parent (only `chartools.lunai.monster`, `chartools.gustavocluna81.workers.dev` and
localhost origins are accepted), then handles
`{type:'ytdlp:start', requestId, url, format:'mp3'|'mp4', quality, cookies?}` (optional `cookies` is the text of a
cookies.txt, kept in memory only) and answers with `ytdlp:progress`, `ytdlp:result` (audio bytes, title/artist, cover
art; buffers are transferred) or `ytdlp:error`. `{type:'ytdlp:cancel', requestId}` cancels the job. In embed mode
nothing is auto-saved and no download link is clicked: the embedding page receives the file directly and removes the
iframe when done.

## Playlists

Paste a playlist link (`youtube.com/playlist?list=…`, or `/watch?list=…` without a `v` parameter). A watch link that
has both `v` and `list` stays a single video; use the `/playlist?list=` link to get the whole list.

- The playlist is listed flat (id, title, duration) — each video's formats are extracted only when its download
  starts. Entries are listed with checkboxes (all selected by default; **All** / **None** buttons). The first 500
  entries are listed.
- Pick **MP3** (128/192/320 kbps, applied to every selected video; 192 default), **MP4** with a per-video target
  (*Best H.264* default, *Highest available (may be AV1)*, or a height such as 1080p / 720p / 360p — each video gets
  the exact height when it exists, otherwise the closest one below), or **M4A** (original audio copied without MP3
  encoding: best AAC/Opus per video, or the AAC track extracted from a progressive MP4; fastest, no tags/cover).
- Before starting, a dialog shows the number of videos, total duration and (for MP3) the estimated output size.
  The **Playlist** bar shows the current item; the Download and Convert bars show each item's download and
  conversion. Downloading/decoding of item *i+1* starts as soon as item *i* begins converting (yt-dlp and ffmpeg
  run in separate Web Workers), so the next download overlaps the current MP3 encode. Cancel stops both workers.
- **Parallel M4A (4+ selected videos):** the M4A mode adds a pool of 2–8 yt-dlp workers. With the Go backend
  (auto-detected), each worker is a lightweight server job (bounded by `MAX_WORKERS`, up to 8) and the browser only
  receives the finished bytes; in Pyodide fallback each worker is its own Web Worker / Pyodide instance capped at 4
  by CPU cores and estimated RAM (4 at 16 GB, 3 at 8 GB, 2 at 4 GB). Workers take the next item from a shared queue
  as soon as they finish, and the Download/Convert bars are replaced by one progress row per worker. A progressive-MP4
  audio extraction (`-c:a copy`, no re-encode) still shares the single ffmpeg worker, serialized. Cancel terminates
  every runtime/job; a bot check/429 or 403 stops the other workers immediately and shows the usual error, keeping
  any files already finished. Fewer than 4 videos (or cores/RAM too low for a pool) uses the sequential pipeline.
- When the playlist finishes, its files are packed into one **`.zip`** (`Playlist title.zip`, stored without extra
  compression by `client-zip` 2.6.0, ZIP64 when needed) and saved once (the browser may ask to allow the download).
  The **Files ready** list shows the zip first (plus **Save .zip**) and every file with its own Save link; failed
  items are listed there and the loop continues with the next video. A bot check or 429 stops the whole playlist
  with the usual message (load cookies or use a residential proxy).
- Auto-start links work with playlists too, e.g. `?q=<playlist url> !mp3` or `?url=<playlist url>&type=mp3&quality=max`.

## Bot check

YouTube answers "Sign in to confirm you're not a bot" or `LOGIN_REQUIRED` for flagged IPs, even with a logged-in
cookies.txt when the file is incomplete/expired or the IP is flagged. What the Go backend does (and the browser
fallback mirrors with retries):

- **Google "sorry" redirects become a clear 429.** When YouTube flags the IP it redirects the watch page to
  `google.com/sorry`. The Go relay / Worker does not follow or relay that host; it answers yt-dlp with a synthetic
  HTTP 429 ("Sign in to confirm you're not a bot") so the app classifies it as a bot check.
- **Signed-in cookie detection.** The backend parses the Netscape file for real session cookies (`SAPISID` /
  `__Secure-*PAPISID`, `__Secure-*PSID`/`SID`, `LOGIN_INFO`). Guest/incomplete exports are ignored instead of wasting
  attempts, and if yt-dlp reports "cookies are no longer valid" the cookie strategies are skipped and the public
  fallback is used.
- **Automatic client fallbacks.** Extraction tries, in order, default clients (with cookies only if the file looks
  signed in), explicit authenticated clients (`web_safari,tv,mweb,android_vr,ios,web`) with cookies, then
  `web_embedded` (with cookies if present, then without cookies), and finally the broad client set without cookies.
  `web_embedded` currently bypasses `LOGIN_REQUIRED` on flagged IPs and returns HLS formats (144p–1080p MP4) plus
  a direct 360p MP4. The Go backend normalizes muxed HLS entries as progressive MP4 options, remuxes transport
  streams to MP4 with native ffmpeg (`-c copy`) after download, and for M4A jobs extracts the AAC track straight to
  `.m4a` on the server (`-vn -c:a copy`), keeping the transfer small and skipping browser conversion.
- **Downloads reuse the strategy that worked** (cached per video id for 2h), then retry the strategy chain if needed.
  yt-dlp runs with `-N 4` concurrent HLS fragments and native progress events stream to the UI.
- **Manual cookies.txt (optional).** Under **Cookies** you can load a Netscape `cookies.txt` exported from your own
  browser, either as a file or by pasting its text into the box. With a valid signed-in file, yt-dlp uses authenticated
  clients and can get past the bot check (and higher resolutions). The file is read locally, kept in memory only,
  never saved to localStorage, and sent only to your configured proxy/backend. The app never reads browser cookies by
  itself.
  A logged-in YouTube export is usually several KB and includes cookies named `SAPISID`, `__Secure-1PSID` /
  `__Secure-3PSID` and `LOGIN_INFO`. A tiny file (under ~1 KB) usually means the export was made while logged out or
  from the wrong page. If the Log shows `The provided YouTube account cookies are no longer valid`, the file is stale:
  re-export it while signed in at youtube.com and load it again.
- **Home Go backend through Cloudflare Tunnel (default in production).** The production `VITE_PROXY_URL` points at
  `https://ytproxy.lunai.monster/` → `http://127.0.0.1:8787`, where `server/ytd-server` runs natively on a home
  machine (`~/.cloudflared/ytproxy.token`; systemd user units `yt-downloader-proxy` and `cloudflared-ytproxy`, linger
  enabled). The deployed page probes `/api/health`, finds the Go API and skips Pyodide entirely; YouTube sees the
  residential IP and 8 native yt-dlp workers run in parallel. It only works while that machine is on; while it is
  off, switch the Proxy URL in the app (or `VITE_PROXY_URL` in the build) to the shared Worker relay
  `https://yt-downloader-proxy.gustavocluna81.workers.dev/` and the app falls back to Pyodide. The static relay still
  needs the Worker or tunnel for CORS; the Go server also speaks the legacy relay protocol at `/`.
- **PO Token providers.** The Go backend does not bundle BotGuard/PO Token generation; `web_embedded` + cookies
  covers the bot check fallback. The TOS/account rules of YouTube still apply: exports made while logged out only
  contain guest cookies and change nothing; prefer a secondary account if you load cookies.

## Limits

- Without cookies: private, age-restricted, members-only or purchased videos are not supported. A manually loaded
  `cookies.txt` can help with the bot check and with content your account can access.
- Playlists are supported (first 500 entries per run, processed sequentially). Channels, search results and
  mixes larger than what YouTube returns for a playlist link are not.
- Above 1080p YouTube usually offers only AV1 in MP4; VP9/WebM is not converted for MP4 (that would mean re-encoding).
- Memory: in browser Pyodide mode download, temporary files and output live in the tab (a 300 MB MP4 can peak around
  1 GB during merge). With the Go backend yt-dlp/ffmpeg run natively and jobs are limited by `MAX_WORKERS`; output
  still travels through the browser for ffmpeg.wasm MP3/MP4 conversion.
- Fallback `web_embedded` avoids the bot check but only offers HLS up to 720p60 (plus direct 360p); the Go backend
  remuxes HLS to MP4 with `-c copy`. Valid signed-in cookies or an unflagged IP can unlock higher resolutions.
- First Pyodide load is slow; ffmpeg.wasm is single-threaded.
- The best AAC stream may be 5.1; MP4 keeps all channels, MP3 is downmixed to stereo.

## Pinned versions

`@project516/yt-dlp-wasm` 0.9.2 (yt-dlp 2026.12.12, yt-dlp-ejs 0.9.0, Pyodide 314.0.8), `@ffmpeg/ffmpeg` 0.13.0,
`client-zip` 2.6.0,
`@ffmpeg/core` 0.13.0, `vite` 8.4.5, `typescript` 7.1.2, `vitest` 5.1.2, `@types/node` 26.6.12, `wrangler` 4.177.0.
Exact versions only; both lockfiles are committed.

## Licenses

`@project516/yt-dlp-wasm` is AGPL-3.0-or-later (fork changes) and Unlicense (yt-dlp). yt-dlp-ejs is Unlicense.
ffmpeg.wasm is MIT. If you publish the site, keep the source available.
