# syntax=docker/dockerfile:1
# Imagem única do app: UI Vite embutida no binário Go + yt-dlp, ffmpeg e Node
# (runtime JS que o yt-dlp usa para os challenges do YouTube).
#
#   docker build -t yt-downloader .
#   docker run -p 8080:8080 \
#     -e ACCESS_KEY=troque-esta-chave \
#     -e ALLOWED_ORIGINS=https://xyztavo.github.io \
#     -e MAX_WORKERS=8 yt-downloader

# 1) Frontend (dist/) + cópia para server/ui (go:embed)
FROM node:26-bookworm AS ui
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && node scripts/embed-ui.mjs

# 2) Binário Go com a UI embutida
FROM golang:1.24-bookworm AS build
WORKDIR /src/server
COPY server/go.mod ./
COPY server ./
COPY --from=ui /src/server/ui ./ui
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ytd-server .

# 3) Runtime: Node (yt-dlp JS runtime) + ffmpeg + yt-dlp standalone + binário
FROM node:26-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg curl \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
  && chmod 0755 /usr/local/bin/yt-dlp
COPY --from=build /out/ytd-server /usr/local/bin/ytd-server
ENV HOST=0.0.0.0 \
    PORT=8080 \
    MAX_WORKERS=8 \
    TMPDIR=/tmp
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/ytd-server"]
