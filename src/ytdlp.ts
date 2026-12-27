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

// ---------------------------------------------------------------------------
// Optional Go backend (server/ binary on :8787). When /api/health answers, the
// browser uses lightweight HTTP calls instead of booting Pyodide Web Workers;
// otherwise everything falls back to yt-dlp-wasm exactly as before.

interface BackendHealth {
  ok?: boolean;
  engine?: string;
  maxWorkers?: number;
  ytDlp?: string;
}

const backendProbes = new Map<string, { promise: Promise<BackendHealth | null>; expires: number }>();
let backendMaxWorkers = 0;

/** Number of concurrent workers reported by the Go backend (0 = Pyodide mode). */
export function getBackendMaxWorkers(): number {
  return backendMaxWorkers;
}

function backendBase(config: ProxyConfig): string {
  return config.url.replace(/\/+$/, '');
}

function probeBackend(config: ProxyConfig): Promise<BackendHealth | null> {
  const base = backendBase(config);
  const cacheKey = `${base}\u0000${config.key}`;
  const now = Date.now();
  const cached = backendProbes.get(cacheKey);
  if (cached && cached.expires > now) return cached.promise;
  const promise = (async (): Promise<BackendHealth | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const headers: Record<string, string> = {};
      if (config.key) headers['X-Ytdlp-Key'] = config.key;
      const res = await fetch(`${base}/api/health`, { headers, signal: controller.signal });
      if (!res.ok) return null;
      const data = (await res.json()) as BackendHealth;
      if (!data || data.ok !== true || data.engine !== 'go') return null;
      if (typeof data.maxWorkers === 'number' && data.maxWorkers > 0) {
        backendMaxWorkers = Math.min(32, Math.floor(data.maxWorkers));
      }
      return data;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();
  const entry = { promise, expires: now + 60_000 };
  backendProbes.set(cacheKey, entry);
  void promise.then((health) => {
    if (health) entry.expires = Date.now() + 5 * 60_000;
    else backendMaxWorkers = 0;
  });
  return promise;
}

interface RemoteProgressEvent {
  type?: unknown;
  downloadedBytes?: unknown;
  totalBytes?: unknown;
  speed?: unknown;
  eta?: unknown;
  filename?: unknown;
  name?: unknown;
  mimeType?: unknown;
  size?: unknown;
  message?: unknown;
}

/**
 * Calls the native Go server (server/). Same public surface as the subset of
 * YtDlp used by the app: extractInfo(url, options) and download(input, options,
 * { onProgress }). One HTTP job per download; cancellation kills the native
 * yt-dlp process on the server.
 */
class RemoteYtDlp {
  private readonly base: string;
  private readonly controllers = new Set<AbortController>();
  private readonly activeJobs = new Set<string>();

  constructor(
    private readonly config: ProxyConfig,
    private readonly cookies: string,
    private readonly onLog: (line: string) => void,
  ) {
    this.base = backendBase(config);
  }

  private track(): AbortController {
    const controller = new AbortController();
    this.controllers.add(controller);
    return controller;
  }

  private untrack(controller: AbortController): void {
    this.controllers.delete(controller);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const result: Record<string, string> = { ...extra };
    if (this.config.key) result['X-Ytdlp-Key'] = this.config.key;
    return result;
  }

  terminate(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    for (const id of this.activeJobs) {
      void fetch(`${this.base}/api/jobs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: this.headers(),
        keepalive: true,
      }).catch(() => undefined);
    }
    this.activeJobs.clear();
  }

  async close(): Promise<void> {
    this.terminate();
  }

  async run(_args: string[]): Promise<number> {
    throw new Error('run() is not supported in Go backend mode');
  }

  private async responseError(res: Response): Promise<Error> {
    let message = `HTTP ${res.status}`;
    try {
      const text = await res.text();
      try {
        const data = JSON.parse(text) as { error?: unknown };
        if (data && typeof data.error === 'string' && data.error.trim()) message = data.error;
        else if (text.trim()) message = text.trim();
      } catch {
        if (text.trim()) message = text.trim();
      }
    } catch {
      /* ignore body read failure */
    }
    if (/cookies are no longer valid/i.test(message)) this.onLog(message);
    return new Error(message);
  }

  async extractInfo(url: string, options: YtDlpJsonOptions = {}): Promise<Record<string, any>> {
    const controller = this.track();
    try {
      const res = await fetch(`${this.base}/api/extract`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          url,
          cookies: this.cookies,
          noplaylist: options.noplaylist !== false,
          extract_flat: Boolean(options.extract_flat),
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw await this.responseError(res);
      return (await res.json()) as Record<string, any>;
    } finally {
      this.untrack(controller);
    }
  }

  async download(
    input: string | Record<string, unknown>,
    options: YtDlpJsonOptions = {},
    downloadOptions: { onProgress?: (event: YtDlpProgress) => void } = {},
  ): Promise<BrowserFile[]> {
    let url = '';
    if (typeof input === 'string') {
      url = input;
    } else {
      const webpage = typeof input.webpage_url === 'string' ? input.webpage_url : '';
      const id = typeof input.id === 'string' ? input.id : '';
      url = webpage || (id ? `https://www.youtube.com/watch?v=${id}` : '');
    }
    if (!url) throw new UserError('Download failed', 'The video URL is missing for the backend download.');
    const format = typeof options.format === 'string' ? options.format : '';
    if (!format) throw new UserError('Download failed', 'No format was selected for the backend download.');
    const onProgress = downloadOptions.onProgress;
    const audioOnly = (options as { audioOnly?: unknown }).audioOnly === true;
    const rawBitrate = (options as { mp3Bitrate?: unknown }).mp3Bitrate;
    const mp3Bitrate = typeof rawBitrate === 'number' && Number.isFinite(rawBitrate) && rawBitrate > 0 ? Math.round(rawBitrate) : 0;

    const createController = this.track();
    let jobID = '';
    try {
      const res = await fetch(`${this.base}/api/jobs`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          url,
          format,
          cookies: this.cookies,
          audioOnly: audioOnly || undefined,
          mp3Bitrate: mp3Bitrate || undefined,
        }),
        signal: createController.signal,
      });
      if (!res.ok) throw await this.responseError(res);
      const data = (await res.json()) as { id?: unknown };
      if (typeof data.id !== 'string' || !data.id) throw new Error('ERROR: Backend did not return a job id');
      jobID = data.id;
    } finally {
      this.untrack(createController);
    }

    this.activeJobs.add(jobID);
    try {
    const eventsController = this.track();
    let doneInfo: { name: string; mimeType: string } | null = null;
    try {
      const res = await fetch(`${this.base}/api/jobs/${encodeURIComponent(jobID)}/events`, {
        headers: this.headers(),
        signal: eventsController.signal,
      });
      if (!res.ok || !res.body) throw await this.responseError(res);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const numberOrNull = (value: unknown): number | null =>
        typeof value === 'number' && Number.isFinite(value) ? value : null;
      let buffer = '';
      try {
        while (!doneInfo) {
          const { value, done } = await reader.read();
          if (value) buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf('\n');
          while (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf('\n');
            if (!line) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              continue;
            }
            if (!parsed || typeof parsed !== 'object') continue;
            const event = parsed as RemoteProgressEvent;
            if (event.type === 'progress') {
              onProgress?.({
                type: 'download',
                status: 'downloading',
                downloadedBytes: numberOrNull(event.downloadedBytes),
                totalBytes: numberOrNull(event.totalBytes),
                speed: numberOrNull(event.speed),
                eta: numberOrNull(event.eta),
                filename: typeof event.filename === 'string' ? event.filename : null,
              });
            } else if (event.type === 'done') {
              doneInfo = {
                name: typeof event.name === 'string' && event.name ? event.name : 'download',
                mimeType: typeof event.mimeType === 'string' && event.mimeType ? event.mimeType : 'application/octet-stream',
              };
              break;
            } else if (event.type === 'error') {
              const message =
                typeof event.message === 'string' && event.message.trim() ? event.message : 'ERROR: Download failed';
              if (/cookies are no longer valid/i.test(message)) this.onLog(message);
              throw new Error(message);
            }
          }
          if (done) break;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      if (!doneInfo) throw new Error('ERROR: Download stream ended before completion');
    } finally {
      this.untrack(eventsController);
    }

    const fileController = this.track();
    try {
      const res = await fetch(`${this.base}/api/jobs/${encodeURIComponent(jobID)}/file`, {
        headers: this.headers(),
        signal: fileController.signal,
      });
      if (!res.ok) throw await this.responseError(res);
      const data = new Uint8Array(await res.arrayBuffer());
      onProgress?.({
        type: 'download',
        status: 'finished',
        downloadedBytes: data.byteLength,
        totalBytes: data.byteLength,
        speed: null,
        eta: null,
        filename: doneInfo.name,
      });
      return [{ name: doneInfo.name, data, mimeType: doneInfo.mimeType }];
    } finally {
      this.untrack(fileController);
    }
    } finally {
      this.activeJobs.delete(jobID);
    // Ask the server to drop the job's temp files now instead of waiting for
    // its 10-minute cleanup loop (matters for long playlists: 13 MB source +
    // output per item).
    void fetch(`${this.base}/api/jobs/${encodeURIComponent(jobID)}`, {
      method: 'DELETE',
      headers: this.headers(),
      keepalive: true,
    }).catch(() => undefined);
    }
  }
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
    const promise = (async (): Promise<YtDlp> => {
      const backend = await probeBackend(config);
      if (backend) {
        return new RemoteYtDlp(config, cookies, (line) => this.onLog(line)) as unknown as YtDlp;
      }
      return createYtDlp({
        corsProxy: config.url,
        corsProxyKey: config.key || undefined,
        cookies: cookies || undefined,
        snapshotURL: assetUrl('ytdlp/snapshot.bin'),
        pyodideIndexURL: assetUrl('pyodide/'),
        onLog: (line) => this.onLog(line),
      });
    })().then(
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
  /** Set to false to disable alternate-client retries (Go backend handles this itself). */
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
  /**
   * Backend only (Go server): when the plan needs only the audio track of a
   * muxed MP4, ask the server to extract it as .m4a (ffmpeg -c:a copy) before
   * streaming it to the browser, instead of sending the whole video.
   */
  audioOnly?: boolean;
  /**
   * Backend only (Go server): encode MP3 natively on the server (yt-dlp -x
   * with ffmpeg/libmp3lame, ID3 tags and thumbnail) and stream the finished
   * .mp3, so the browser never runs its ffmpeg.wasm encoder.
   */
  mp3Bitrate?: number;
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
      const requestOptions: YtDlpJsonOptions & { audioOnly?: boolean; mp3Bitrate?: number } = {
        format: formatId,
        noplaylist: true,
        fixup: 'never',
        outtmpl: '%(title).120B [%(id)s].%(ext)s',
      };
      if (ytdlp instanceof RemoteYtDlp) {
        if (options.audioOnly) requestOptions.audioOnly = true;
        if (options.mp3Bitrate) requestOptions.mp3Bitrate = options.mp3Bitrate;
      }
      const files = await ytdlp.download(
        (attempt === 1 ? info : videoUrl) as unknown as string | Record<string, unknown>,
        requestOptions,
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
