# ytfast — CLI em Go para playlists rápidas

Baixa uma playlist (ou vídeo único) do YouTube com um pool de processos
**yt-dlp nativos** e empacota tudo num **`.zip` store-only** (sem recompressão,
ZIP64 automático). Go só orquestra; yt-dlp e ffmpeg continuam sendo os binários
que fazem o trabalho pesado. Nada fica em memória: cada item é baixado para
disco, o zip é montado por streaming e o diretório temporário é apagado no fim.

## Build

```bash
cd cli
go build -o ytfast .        # stdlib only, binário ~8 MB
# ou: go run . ...
go test ./...
```

Requisitos:
- **yt-dlp**: procura em `--ytdlp`, `YTDLP_PATH`, `PATH` e depois em
  `~/.cache/yt-downloader/yt-dlp` (o mesmo cache do backend Go em `server/`).
  Se não existir, baixa o release oficial sozinho.
- **Runtime JS** (`node`, `deno` ou `bun`) no `PATH` — o yt-dlp atual precisa
  para resolver os challenges JS do YouTube. Use `--verbose` para ver os
  fallbacks quando o primeiro cliente leva bot check.
- **ffmpeg** no `PATH` (ou `--ffmpeg`): obrigatório para `--mp3` e `--mp4`;
  no `--m4a` só é usado quando o vídeo não oferece stream só de áudio
  (extrai a faixa AAC de um MP4 progressivo com `-c:a copy`, sem recodificar).

## Uso

```bash
./ytfast [flags] <url-da-playlist-ou-video>
```

Flags podem vir antes ou depois da URL.

| Flag | Descrição |
| --- | --- |
| `--m4a` | (padrão) áudio original sem encodar em MP3: AAC `.m4a` > WebM/Opus > faixa AAC extraída de MP4 progressivo. Mais rápido, sem tags/capa. |
| `--mp3` | codifica para MP3 estéreo com ffmpeg nativo; `--bitrate 128\|192\|320` (padrão 192), com tags ID3 e capa do vídeo. |
| `--mp4` | melhor MP4 (H.264 + AAC preferidos, merge/remux sem re-encode); `--height 1080` limita a altura. |
| `--workers N` | processos yt-dlp em paralelo (padrão `min(8, núcleos)`; máx. 32). |
| `--out DIR` | pasta de saída (padrão: diretório atual). |
| `--name NOME` | nome do zip (padrão `<título da playlist>.zip`). |
| `--zip=false` | não cria zip; mantém os arquivos individuais em `--out`. |
| `--keep-files` | além do zip, mantém os arquivos individuais em `--out`. |
| `--start N` / `--limit N` | recorte da playlist (1-based; padrão tudo). |
| `--retries N` | tentativas por item/listagem, alternando clientes do YouTube. |
| `--cookies FILE` | `cookies.txt` (Netscape) passado ao yt-dlp; nunca persiste nada. |
| `--proxy URL` | proxy para o yt-dlp (ex.: `socks5://127.0.0.1:1080`). |
| `--verbose` | mostra cada tentativa/fallback e diagnóstico dos filhos. |
| `--ytdlp PATH` / `--ffmpeg PATH` | sobrescreve os binários. |

Exemplos:

```bash
# 100 músicas em M4A, 8 downloads simultâneos, zip no diretório atual
./ytfast "https://www.youtube.com/playlist?list=PL..." --m4a --workers 8

# MP3 320 kbps dos primeiros 50 itens, com cookies
./ytfast "https://www.youtube.com/playlist?list=PL..." --mp3 --bitrate 320 \
  --limit 50 --cookies ~/cookies.txt

# vídeo único em MP4 1080p mantendo o arquivo
./ytfast "https://www.youtube.com/watch?v=..." --mp4 --height 1080 --zip=false
```

## Comportamento

- A listagem é flat (`--flat-playlist`, primeiros 500 itens) e cada vídeo só é
  extraído quando um worker o pega. Estratégias de extração/download: cliente
  padrão → clientes alternativos (`web_safari,tv,mweb,android_vr,ios,web`,
  `web_embedded`), com espera crescente entre tentativas; se houver cookies, as
  primeiras tentativas usam cookies.
- **Pipeline por item**: cada worker baixa e finaliza seu próprio vídeo; assim
  que termina, pega o próximo da fila. O zip é montado uma única vez no final
  (arquivos concluídos são preservados mesmo se algum item falhar).
- **Bot check / 429** que sobrevive às tentativas: a execução é abortada, os
  processos em andamento são mortos (`context.Cancel`) e o zip é montado com os
  itens já concluídos. A mensagem final sugere `--cookies`, menos workers ou
  `--proxy`. Falhas pontuais (vídeo privado/removido, por exemplo) entram em
  `Failed (...)` e o resto continua.
- **Cancelar** (`Ctrl+C`) mata os processos filhos; o zip não é montado e os
  itens parciais ficam no temporário (removido).
- Saída: linhas `[i/N] OK ...` / `FAIL ...` por item, depois `Zip: caminho
  (tamanho)` e `Done: X ok · Y failed · Z skipped · tempo`. Código de saída 0
  só quando tudo foi baixado; 1 para falhas/abort; 2 para flags inválidas; 130
  para interrupção.
- Nomes: `safeTitle` (mesma lógica do app web, mantém acentos, remove
  `\/:*?"<>|`, limita a 100 runes); duplicados no zip viram `Nome (2).ext`.
  O zip final nunca sobrescreve outro existente: ganha ` (2)` no nome.
- O `.zip` é escrito como `<nome>.tmp` e renomeado ao final; arquivos e zip são
  `0644`.
