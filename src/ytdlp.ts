// Camada de acesso ao yt-dlp (Python + Pyodide em um Web Worker, via
// @project516/yt-dlp-wasm). O Worker é criado pela própria biblioteca; aqui
// cuidamos do ciclo de vida (reaproveitar, encerrar para cancelar, recriar).

import {
  createYtDlp,
  type BrowserFile,
  type YtDlp,
  type YtDlpJsonOptions,
  type YtDlpProgress,
} from '@project516/yt-dlp-wasm';

import { CancelledError, UserError, isRetryableDownloadError, isTransientBotCheck } from './errors';
import type { ProxyConfig, YtInfo } from './types';

/** URL de um arquivo gerado em public/ (funciona com base relativa). */
export function assetUrl(relativePath: string): string {
  return new URL(relativePath, document.baseURI).href;
}

/** Validates the proxy URL. Returns an error message or an empty string. */
export function proxyUrlProblem(value: string): string {
  if (!value.trim()) return 'Enter the proxy URL (for example https://your-worker.workers.dev/).';
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return 'The proxy URL is not valid.';
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return 'The proxy URL must start with https:// (http:// is only allowed for localhost).';
  }
  if (url.search || url.hash) return 'The proxy URL must not contain ? or #.';
  return '';
}

export interface RuntimeLog {
  line: string;
  source: 'yt-dlp' | 'ffmpeg' | 'app';
}

/**
 * Mantém uma instância do yt-dlp. `terminate()` é a única forma de cancelar
 * um download em andamento; a próxima chamada a `get()` cria outra instância.
 */
export class YtDlpRuntime {
  private instance: YtDlp | null = null;
  private pending: Promise<YtDlp> | null = null;
  private pendingToken: object | null = null;
  private activeKey = '';

  constructor(private readonly onLog: (line: string) => void) {}

  /**
   * Returns the runtime for this proxy + cookies pair. `cookies` is the text
   * of a Netscape cookies.txt file (optional); it stays in memory only.
   */
  get(config: ProxyConfig, cookies = ''): Promise<YtDlp> {
    const key = JSON.stringify([config.url, config.key, cookies]);
    if (this.instance && this.activeKey === key) return Promise.resolve(this.instance);
    if (this.pending && this.pendingToken) return this.pending;

    this.terminate();
    const token = {};
    this.pendingToken = token;
    const promise = createYtDlp({
      corsProxy: config.url,
      corsProxyKey: config.key || undefined,
      cookies: cookies || undefined,
      snapshotURL: assetUrl('ytdlp/snapshot.bin'),
      pyodideIndexURL: assetUrl('pyodide/'),
      onLog: (line) => this.onLog(line),
    }).then(
      (ytdlp) => {
        if (this.pendingToken !== token) {
          // Cancelado enquanto o runtime carregava: descarta esta instância.
          ytdlp.terminate();
          throw new CancelledError();
        }
        this.pending = null;
        this.pendingToken = null;
        this.instance = ytdlp;
        this.activeKey = key;
        return ytdlp;
      },
      (error) => {
        if (this.pendingToken === token) {
          this.pending = null;
          this.pendingToken = null;
        }
        throw error;
      },
    );
    this.pending = promise;
    return promise;
  }

  /** Encerra o Worker imediatamente (cancela qualquer chamada em andamento). */
  terminate(): void {
    this.pendingToken = null;
    this.pending = null;
    this.activeKey = '';
    const instance = this.instance;
    this.instance = null;
    if (instance) {
      try {
        instance.terminate();
      } catch {
        /* já encerrado */
      }
    }
  }
}

function sleep(ms: number, isCancelled: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (isCancelled()) return reject(new CancelledError());
      if (Date.now() - started >= ms) return resolve();
      setTimeout(tick, Math.min(250, ms));
    };
    setTimeout(tick, Math.min(250, ms));
  });
}

// Alternate player clients tried after a bot check, when no cookies are loaded.
// The yt-dlp defaults (tv_samsung, visionos) are skipped here on purpose. Some
// of these may only yield progressive 360p/HLS formats, which is still enough
// for the fallback paths (the format picker simply offers what is usable).
const FALLBACK_PLAYER_CLIENTS = ['web_safari', 'tv', 'mweb', 'web_embedded', 'android_vr'];

export interface ExtractOptions {
  retries?: number;
  isCancelled: () => boolean;
  /** Set to false when cookies are loaded (authenticated clients work better). */
  useClientFallback?: boolean;
  /** Called before each retry (1 = first retry). */
  onRetry?: (attempt: number, retries: number) => void;
}

/**
 * Extracts video info. When YouTube answers with a bot check or 429, retries a
 * few times: shared Worker IPs are flagged intermittently, and from the second
 * attempt on it also asks yt-dlp for alternate player clients.
 */
export async function extractInfoWithRetry(ytdlp: YtDlp, url: string, options: ExtractOptions): Promise<YtInfo> {
  const retries = options.retries ?? 3;
  const useFallback = options.useClientFallback ?? true;
  for (let attempt = 1; ; attempt++) {
    if (options.isCancelled()) throw new CancelledError();
    try {
      const extra: YtDlpJsonOptions =
        attempt > 1 && useFallback ? { extractor_args: { youtube: { player_client: FALLBACK_PLAYER_CLIENTS } } } : {};
      const info = (await ytdlp.extractInfo(url, { noplaylist: true, ...extra })) as YtInfo;
      if (options.isCancelled()) throw new CancelledError();
      return info;
    } catch (error) {
      if (options.isCancelled()) throw new CancelledError();
      if (attempt > retries || !isTransientBotCheck(error)) throw error;
      options.onRetry?.(attempt, retries);
      await sleep(1500 * attempt, options.isCancelled);
    }
  }
}

export interface PlaylistEntryInfo {
  videoId: string;
  url: string;
  title: string;
  duration: number | null;
}

export interface PlaylistInfo {
  title: string;
  channel: string;
  entries: PlaylistEntryInfo[];
}

/**
 * Lists a playlist's videos quickly (flat extraction: no per-video formats
 * yet). Each selected entry is fully extracted later, one at a time, when its
 * download starts. Bot checks / 429 are retried like for single videos.
 */
export async function extractPlaylistWithRetry(
  ytdlp: YtDlp,
  url: string,
  options: ExtractOptions,
): Promise<PlaylistInfo> {
  const retries = options.retries ?? 3;
  for (let attempt = 1; ; attempt++) {
    if (options.isCancelled()) throw new CancelledError();
    try {
      const raw = (await ytdlp.extractInfo(url, { noplaylist: false, extract_flat: true })) as {
        _type?: string;
        title?: string;
        channel?: string;
        uploader?: string;
        entries?: Array<{ id?: string; url?: string; title?: string; duration?: number | null } | null> | null;
      };
      if (options.isCancelled()) throw new CancelledError();
      if (!Array.isArray(raw.entries)) {
        throw new UserError('Not a playlist', 'This link did not load as a playlist. Paste a youtube.com/playlist?list=… link.');
      }
      const entries: PlaylistEntryInfo[] = [];
      for (const entry of raw.entries) {
        if (!entry) continue;
        const id = typeof entry.id === 'string' ? entry.id : '';
        const entryUrl =
          typeof entry.url === 'string' && /^https?:\/\//.test(entry.url)
            ? entry.url
            : id
              ? `https://www.youtube.com/watch?v=${id}`
              : '';
        if (!entryUrl) continue;
        entries.push({
          videoId: id || entryUrl,
          url: entryUrl,
          title: (entry.title ?? '').trim() || id || 'Video',
          duration: typeof entry.duration === 'number' && entry.duration > 0 ? entry.duration : null,
        });
      }
      return { title: (raw.title ?? '').trim() || 'Playlist', channel: (raw.channel || raw.uploader || '').trim(), entries };
    } catch (error) {
      if (options.isCancelled()) throw new CancelledError();
      if (attempt > retries || !isTransientBotCheck(error)) throw error;
      options.onRetry?.(attempt, retries);
      await sleep(1500 * attempt, options.isCancelled);
    }
  }
}

export interface DownloadOptions {
  isCancelled: () => boolean;
  onProgress?: (event: YtDlpProgress) => void;
  retries?: number;
  /** Called before retrying with a fresh extraction (1 = first retry). */
  onRetry?: (attempt: number, retries: number) => void;
}

/**
 * Baixa UM formato (um arquivo). Não pede merge nem postprocessamento ao
 * yt-dlp: juntar vídeo + áudio e converter para MP3 é papel do nosso
 * ffmpeg.wasm, com barra de progresso própria.
 *
 * O primeiro try reaproveita o info já analisado. Se o googlevideo responder
 * 403 (URL expirada ou presa ao IP do proxy) ou houver bot check/429, tenta de
 * novo passando a URL do vídeo: o yt-dlp extrai URLs novas e baixa na hora.
 */
export async function downloadFormat(
  ytdlp: YtDlp,
  info: YtInfo,
  formatId: string,
  options: DownloadOptions,
): Promise<BrowserFile> {
  const retries = options.retries ?? 2;
  const videoUrl = info.webpage_url || `https://www.youtube.com/watch?v=${info.id}`;

  for (let attempt = 1; ; attempt++) {
    if (options.isCancelled()) throw new CancelledError();
    try {
      const files = await ytdlp.download(
        (attempt === 1 ? info : videoUrl) as unknown as string | Record<string, unknown>,
        {
          format: formatId,
          noplaylist: true,
          fixup: 'never',
          outtmpl: '%(title).120B [%(id)s].%(ext)s',
        },
        { onProgress: (event) => options.onProgress?.(event) },
      );
      if (options.isCancelled()) throw new CancelledError();
      const file = files[0];
      if (!file || !('data' in file)) {
        throw new UserError(
          'No file produced',
          `yt-dlp produced no file for format ${formatId}. Analyze the link again or pick another quality.`,
        );
      }
      return file;
    } catch (error) {
      if (options.isCancelled()) throw new CancelledError();
      if (attempt > retries || !isRetryableDownloadError(error)) throw error;
      options.onRetry?.(attempt, retries);
      await sleep(1500 * attempt, options.isCancelled);
    }
  }
}
