# yt

Downloader pessoal de YouTube (MP4 sem recodificar, MP3 128/192/320 kbps e M4A com áudio original) para vídeos e
playlists. É um **app local**: um único binário Go (`server/ytd-server`) embute a interface web e serve tudo em
`http://127.0.0.1:8787/`; yt-dlp e ffmpeg rodam nativos no seu computador, em paralelo. Não há túnel, proxy, Worker,
Pyodide nem ffmpeg.wasm — o navegador só mostra progresso, monta o `.zip` e salva os arquivos.

Use apenas para vídeos que você tem direito de baixar ou que têm permissão. Sem DRM, paywall ou login bypass.

## Como usar

```bash
npm run app          # builda o frontend, embute em server/ui e compila server/ytd-server
./server/ytd-server  # abra http://127.0.0.1:8787/ no navegador
```

O app já está rodando nesta máquina via serviço systemd de usuário (`yt-downloader-proxy`), então basta abrir
**http://127.0.0.1:8787/**. Ele escuta apenas em `127.0.0.1`.

Requisitos no PATH: `yt-dlp` (ou deixa baixar sozinho em `~/.cache/yt-downloader/yt-dlp`), `ffmpeg` e um runtime JS
(`node`, `deno` ou `bun`) para o yt-dlp resolver os desafios do YouTube. O binário também aceita `YTDLP_PATH`,
`FFMPEG_PATH`, `YTDLP_CACHE_DIR`.

## Arquitetura

```
Navegador (UI estática embutida no binário Go)
└── fetch same-origin → http://127.0.0.1:8787/api/*
    ├── POST /api/extract         yt-dlp nativo extrai info/lista da playlist
    ├── POST /api/jobs            um job por download (formato, audioOnly, mp3Bitrate)
    │   ├── yt-dlp baixa (vídeo+áudio em expressão "299+258" é mesclado nativamente)
    │   ├── M4A: ffmpeg extrai AAC com -c:a copy para .m4a (sem re-encode)
    │   ├── MP3: yt-dlp -x + ffmpeg/libmp3lame, com tags ID3 e capa
    │   ├── HLS/MPEG-TS: ffmpeg remuxa para MP4 (-c copy)
    │   └── MAX_WORKERS processos simultâneos (1–32, padrão 8)
    ├── GET  /api/jobs/{id}/events  progresso NDJSON
    ├── GET  /api/jobs/{id}/file    arquivo final em streaming
    └── DELETE /api/jobs/{id}       cancela/remove temporários na hora
```

- **`server/`** (Go, stdlib only, módulo próprio):
  - `main.go` — HTTP, CORS/check de origem, painel de rotas, serve a UI embutida.
  - `ui.go` — `go:embed` de `server/ui/` (gerado por `scripts/embed-ui.mjs`) e injeção de `window.__YTDLP_LOCAL__`
    com a URL/chave da API no `index.html`; fallback para `dist/` em desenvolvimento.
  - `jobs.go` — jobs concorrentes, progresso, M4A servidor, MP3 servidor, merge MP4 via expressão `+`, remux HLS.
  - `ytdlp.go` — descoberta/download do binário yt-dlp, fallback de clientes do YouTube (default → clients →
    `web_embedded`), detecção de cookies assinados, cache de estratégia por vídeo e última estratégia boa.
  - `config.go` — env / `proxy/.dev.vars` (`ACCESS_KEY`, `HOST`, `PORT`, `ALLOWED_ORIGINS`, `MAX_WORKERS`, ...).
- **`src/`** (TypeScript + Vite, saída ~100 KB):
  - `main.ts` — fluxo da UI, playlists, pool paralelo, retry, zip (`client-zip`).
  - `ytdlp.ts` — cliente HTTP do backend (`/api/health`, `/api/extract`, `/api/jobs/...`); se o backend não
    responder, mostra “Local backend not reachable” em vez de tentar outro motor.
  - `formats.ts` — escolha de formatos/planos (MP4, MP3, M4A) e nomes seguros.
  - `autostart.ts`, `errors.ts`, `util.ts`, `types.ts`, `style.css`.
- **`cli/ytfast`** — CLI em Go standalone para baixar playlists direto no terminal (não precisa do servidor nem do
  navegador; ver `cli/README.md`).

## Formatos e escolhas

- **MP4:** H.264 + AAC preferidos, sem recodificar; `-c copy` no merge/remux. Quando o backend só consegue formatos
  muxed via `web_embedded`, usa o HLS/progressivo disponível e remuxa no servidor.
- **MP3:** melhor faixa de áudio; se só houver streams muxed, prefere AAC-LC no menor stream muxado (evita baixar
  1080p só pelo áudio). O backend codifica e embute título/artista/capa.
- **M4A (padrão em playlists):** áudio original sem encodar. Prefere AAC em `.m4a`, depois WebM/Opus; se só houver
  MP4 muxado, o servidor extrai a faixa AAC com `-c:a copy` para `.m4a`. Não escreve tags/capa.
- Nomes: `Título 1080p60.mp4`, `Título 192kbps.mp3`, `Título audio.m4a`; caracteres inválidos são limpos e o zip
  deduplica nomes (`Nome (2).ext`).

## Playlists

- Suporta link `youtube.com/playlist?list=…` (os primeiros 500 itens); watch com `v` + `list` continua vídeo único.
- Checkboxes com **All** / **None**; modo padrão **M4A** (links automáticos `!mp3`/`!mp4` ainda escolhem o modo).
- **Paralelo:** com o backend Go, playlists com 2+ itens rodam num pool de até `MAX_WORKERS` jobs simultâneos
  (download + pós-processamento no servidor). O seletor **Parallel workers** na playlist oferece 1…`MAX_WORKERS`
  (padrão `min(8, MAX_WORKERS)`; lembrado no localStorage). Para aumentar, edite `MAX_WORKERS` em
  `~/.config/yt-downloader-proxy.env` (1–32; padrão 8), reinicie o serviço e recarregue a página. Mais workers = mais
  RAM/CPU e maior chance de rate limit do YouTube.
- Cada worker aparece num grid compacto de 2 colunas com progresso próprio; Download/Convert globais são ocultados.
- **Bot check / rate limit:** não aborta a playlist. Workers compartilham cooldown de 8 s e o item é retentado até 3
  vezes; se um item falhar de vez entra em `Failed` e a fila continua; só para se 3 itens seguidos falharem após os
  retries (ou se o usuário cancelar).
- **Zip:** ao final (mesmo após abort/cancelamento parcial com itens prontos) os arquivos concluídos viram um único
  `.zip` store-only (`Título.zip`), salvo automaticamente quando o navegador permite e sempre disponível em
  **Save .zip**. Os arquivos individuais também têm link Save.
- **Retry failed (N):** aparece quando algo falha ou é pulado; reexecuta só esses itens com as mesmas configurações,
  mesmos workers e cooldown maior (20 s), gerando `Título (retry).zip`.
- **Cancel** interrompe todos os jobs/runtimes e mantém o que já foi baixado.

## Cookies, proxy e terceiros

- **cookies.txt (opcional)** em **Cookies** (Netscape, exportado do seu navegador) fica só em memória e é enviado
  apenas ao backend local. O backend ignora arquivos sem cookies de sessão (`SAPISID`, `__Secure-*PSID`, `LOGIN_INFO`).
- **IP residencial** é o que faz a diferença: rode o app local na sua conexão. Se o YouTube pedir bot check mesmo
  assim, use cookies válidos ou aguarde alguns minutos.
- O backend não gera PO Token/BotGuard; o fallback `web_embedded` cobre o bot check na maioria dos casos.

## Desenvolvimento e testes

```bash
npm run dev          # Vite em :5173 (fala com o backend em .env.local, ex.: http://127.0.0.1:8787/)
npm run server       # go run . (serve dist/ se existir)
npm test             # 75 testes unitários (vitest)
npm run test:server  # testes Go do servidor
npm run typecheck
npm run app          # build completo (frontend + embed + binário)
```

Serviço systemd de usuário desta máquina:

```bash
systemctl --user restart yt-downloader-proxy
journalctl --user -u yt-downloader-proxy -f
```

## Hospedar o backend para todo mundo usar

O backend é um servidor HTTP comum (Go + yt-dlp + ffmpeg) e já tem CORS + chave de API. Para a página pública
(`https://xyztavo.github.io/yt-downloader/`) usar um backend remoto em vez do loopback:

1. **Suba o backend** num VPS/máquina com Docker:
   ```bash
   docker build -t yt-downloader .
   docker run -d --name yt-downloader -p 127.0.0.1:8080:8080 --restart unless-stopped \
     -e ACCESS_KEY=uma-chave-forte \
     -e ALLOWED_ORIGINS=https://xyztavo.github.io \
     -e MAX_WORKERS=8 \
     yt-downloader
   ```
   (ou os comandos manuais: baixe `yt-dlp`, tenha `ffmpeg` e `node` no PATH, rode `npm run app && ./server/ytd-server`
   com `HOST=0.0.0.0 PORT=8080`). Coloque HTTPS na frente com Caddy/Nginx ou o proxy da plataforma
   (Fly.io, Railway, Render, Hetzner etc. — a imagem do `Dockerfile` funciona em qualquer uma).
2. **Configure o frontend hospedado** para falar com esse backend:
   - GitHub → Settings → Variables: `VITE_PROXY_URL=https://api.seudominio.com/`
   - GitHub → Settings → Secrets: `VITE_PROXY_KEY=<mesmo valor de ACCESS_KEY>`
   - Faça um push em `main` (o workflow rebuilda e publica). Com uma URL `https://` remota o `boot.ts` carrega o app
     completo na página pública; com a URL loopback atual ele mostra a landing local.
3. **Atenção ao IP e ao abuso:**
   - IPs de datacenter (VPS/Fly/Render) levam bot check com mais frequência; o backend já cai para
     `web_embedded`/HLS e aceita `cookies.txt`. Se puder, prefira hospedar em conexão residencial com HTTPS
     (porta 80/443 + Caddy + DNS), que é o que dá mais velocidade.
   - A `ACCESS_KEY` vai no bundle público (não é segredo contra quem quiser abusar). Coloque Cloudflare na frente
     (rate limit/WAF), limite `MAX_WORKERS` e monitore disco/CPU; `TMPDIR` é usado para os arquivos temporários.
   - O app não faz login nem conta; cada visitante baixa pelo seu servidor. Respeite os ToS do YouTube e limites do
     seu provedor.

## Segurança / notas

- O backend escuta só em `127.0.0.1`; a API exige `ACCESS_KEY` (injetada na página local). Origens diferentes só
  passam se listadas em `ALLOWED_ORIGINS` (necessário apenas para desenvolvimento no Vite ou página hospedada).
- O binário embute a UI (`server/ui/`) e é gerado por `npm run build:server`; `server/ui/*` é ignorado no git.
- `server/ytd-server` é ignorado no git; a página de GitHub Pages, se usada, só funciona apontando para o backend
  local (`VITE_PROXY_URL=http://127.0.0.1:8787/`).
