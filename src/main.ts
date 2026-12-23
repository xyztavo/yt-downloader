// UI flow: analyze → download → convert → save.
// No processing happens on a server: yt-dlp (Pyodide) and ffmpeg.wasm run in
// Web Workers in the browser; only YouTube requests go through the proxy.

import './style.css';

import type { BrowserFile, YtDlpProgress } from '@project516/yt-dlp-wasm';

import { mp3BitrateFor, mp4IndexFor, parseAutoLink, parseInputCommand, type AutoLink } from './autostart';
import { fetchCover, type CoverImage } from './cover';
import { CancelledError, UserError, explainError, type ErrorInfo } from './errors';
import { FfmpegConverter, mp3Args, muxArgs, type ConversionProgress } from './ffmpeg';
import {
  MP3_BITRATES,
  audioCodecLabel,
  buildMp3Plan,
  buildMp4Plan,
  formatBitrateKbps,
  pickMp3Source,
  pickMp4Options,
  type DownloadPlan,
  type Mp3Bitrate,
} from './formats';
import type { Mp3Source, Mp4Option, ProxyConfig, YtInfo } from './types';
import { cleanLogLine, formatBytes, formatDuration, formatEta, formatPercent } from './util';
import { YtDlpRuntime, downloadFormat, extractInfoWithRetry, proxyUrlProblem } from './ytdlp';

// ---------------------------------------------------------------------------
// Elements

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}.`);
  return element as T;
}

const urlInput = $<HTMLInputElement>('url');
const urlError = $('url-error');
const analyzeForm = $<HTMLFormElement>('analyze-form');
const analyzeBtn = $<HTMLButtonElement>('analyze');
const cancelAnalyzeBtn = $<HTMLButtonElement>('cancel-analyze');
const engineStatus = $('engine-status');
const engineText = $('engine-text');

const errorBox = $('error-box');
const errorTitle = $('error-title');
const errorDetail = $('error-detail');
const showLogBtn = $<HTMLButtonElement>('show-log');

const mediaCard = $('media-card');
const thumb = $<HTMLImageElement>('thumb');
const mediaTitle = $('media-title');
const mediaMeta = $('media-meta');

const optionsCard = $('options-card');
const tabVideo = $<HTMLButtonElement>('tab-video');
const tabAudio = $<HTMLButtonElement>('tab-audio');
const panelVideo = $('panel-video');
const panelAudio = $('panel-audio');
const qualitySelect = $<HTMLSelectElement>('quality');
const videoDetail = $('video-detail');
const videoWarning = $('video-warning');
const bitrateSelect = $<HTMLSelectElement>('bitrate');
const metadataCheck = $<HTMLInputElement>('mp3-metadata');
const audioDetail = $('audio-detail');
const audioWarning = $('audio-warning');
const downloadBtn = $<HTMLButtonElement>('download');
const cancelBtn = $<HTMLButtonElement>('cancel');

const progressCard = $('progress-card');
const cancelProgressBtn = $<HTMLButtonElement>('cancel-progress');
const downloadBar = $('download-bar');
const downloadFill = $('download-fill');
const downloadPercent = $('download-percent');
const downloadDetail = $('download-detail');
const convertBar = $('convert-bar');
const convertFill = $('convert-fill');
const convertPercent = $('convert-percent');
const convertDetail = $('convert-detail');
const progressAnnounce = $('progress-announce');

const resultCard = $('result-card');
const resultName = $('result-name');
const resultMeta = $('result-meta');
const resultLink = $<HTMLAnchorElement>('result-link');
const canceledBox = $('canceled-box');

const logPanel = $<HTMLDetailsElement>('log-panel');
const logEl = $('log');
const copyLogBtn = $<HTMLButtonElement>('copy-log');

const cookiesFile = $<HTMLInputElement>('cookies-file');
const cookiesTextarea = $<HTMLTextAreaElement>('cookies-text');
const cookiesClearBtn = $<HTMLButtonElement>('cookies-clear');
const cookiesStatus = $('cookies-status');

const settingsPanel = $<HTMLDetailsElement>('settings-panel');
const proxyUrlInput = $<HTMLInputElement>('proxy-url');
const proxyKeyInput = $<HTMLInputElement>('proxy-key');
const proxyError = $('proxy-error');
const saveProxyBtn = $<HTMLButtonElement>('save-proxy');
const resetProxyBtn = $<HTMLButtonElement>('reset-proxy');

const confirmDialog = $<HTMLDialogElement>('confirm-dialog');
const confirmDetail = $('confirm-detail');
const confirmList = $('confirm-list');
const confirmOk = $<HTMLButtonElement>('confirm-ok');
const toast = $('toast');

// ---------------------------------------------------------------------------
// State

type Phase = 'idle' | 'analyzing' | 'ready' | 'downloading' | 'converting';
type RunPhase = 'analyze' | 'download' | 'convert';
type Kind = 'video' | 'audio';
type BarState = 'pending' | 'running' | 'done' | 'skipped' | 'error';

interface RunToken {
  canceled: boolean;
  phase: RunPhase;
}

const DEFAULT_LARGE_FILE_MB = 150;
const configuredLimitMb = Number(import.meta.env.VITE_LARGE_FILE_MB);
const LARGE_FILE_BYTES =
  Math.max(1, Number.isFinite(configuredLimitMb) && configuredLimitMb > 0 ? configuredLimitMb : DEFAULT_LARGE_FILE_MB) *
  1024 *
  1024;

const SETTINGS_KEY = 'yt-downloader:proxy';
const BUILD_PROXY: ProxyConfig = {
  url: (import.meta.env.VITE_PROXY_URL ?? '').trim(),
  key: (import.meta.env.VITE_PROXY_KEY ?? '').trim(),
};

let phase: Phase = 'idle';
let busy = false;
let currentRun: RunToken | null = null;
let currentInfo: YtInfo | null = null;
let mp4Options: Mp4Option[] = [];
let mp3Source: Mp3Source | null = null;
let currentPlan: DownloadPlan | null = null;
let activeKind: Kind = 'video';
let resultUrl: string | null = null;
/** cookies.txt text, kept in memory only (never persisted). */
let cookiesText = '';
let cookiesSelection = 0;
/** Set when yt-dlp logs that the provided cookies are no longer valid. */
let cookiesRejected = false;

// Embed mode (hidden iframe in Chartools): the parent window sends
// {type:'ytdlp:start', requestId, url, format, quality} and receives
// ytdlp:progress / ytdlp:result / ytdlp:error messages.
interface EmbedPeer {
  origin: string;
  source: Window;
  requestId: string;
}
let embedPeer: EmbedPeer | null = null;
const EMBED_ORIGINS = ['https://chartools.lunai.monster', 'https://chartools.gustavocluna81.workers.dev'];

function isEmbedOrigin(origin: string): boolean {
  return EMBED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

// ---------------------------------------------------------------------------
// Log

const MAX_LOG_LINES = 600;
const logs: string[] = [];
let logRenderScheduled = false;

function renderLogs(): void {
  logRenderScheduled = false;
  if (!logPanel.open) return;
  logEl.textContent = logs.join('\n');
  logEl.scrollTop = logEl.scrollHeight;
}

function appendLog(prefix: 'yt-dlp' | 'ffmpeg' | 'app', raw: string): void {
  const line = cleanLogLine(raw);
  if (!line) return;
  if (prefix === 'yt-dlp' && /provided YouTube account cookies are no longer valid|cookies are no longer valid/i.test(line)) {
    cookiesRejected = true;
  }
  const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
  for (const part of line.split(/\r?\n/)) {
    if (!part.trim()) continue;
    logs.push(`[${time}] [${prefix}] ${part}`);
  }
  while (logs.length > MAX_LOG_LINES) logs.shift();
  if (logPanel.open && !logRenderScheduled) {
    logRenderScheduled = true;
    requestAnimationFrame(renderLogs);
  }
}

const runtime = new YtDlpRuntime((line) => appendLog('yt-dlp', line));
const converter = new FfmpegConverter((line) => appendLog('ffmpeg', line));

// ---------------------------------------------------------------------------
// Proxy settings

function loadProxyConfig(): ProxyConfig {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ProxyConfig>;
      if (typeof parsed.url === 'string' && typeof parsed.key === 'string') {
        return { url: parsed.url, key: parsed.key };
      }
    }
  } catch {
    /* no localStorage (private mode): use build defaults */
  }
  return { ...BUILD_PROXY };
}

let proxyConfig = loadProxyConfig();

function showProxyError(message: string): void {
  proxyError.textContent = message;
  proxyError.hidden = !message;
  proxyUrlInput.setAttribute('aria-invalid', String(Boolean(message) && !message.includes('key')));
  proxyKeyInput.setAttribute('aria-invalid', String(Boolean(message) && message.includes('key')));
}

function openSettings(focus: 'url' | 'key'): void {
  settingsPanel.open = true;
  settingsPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  (focus === 'url' ? proxyUrlInput : proxyKeyInput).focus({ preventScroll: true });
}

function currentProxy(): ProxyConfig | null {
  const url = proxyConfig.url.trim();
  const key = proxyConfig.key.trim();
  const problem = proxyUrlProblem(url);
  if (problem) {
    showError({
      title: 'Proxy not configured',
      detail: `${problem} Open Proxy below and enter your Worker URL (see README to deploy it).`,
    });
    openSettings('url');
    return null;
  }
  if (!key) {
    showError({
      title: 'Proxy not configured',
      detail: 'Enter the proxy access key (ACCESS_KEY on the Worker) under Proxy or set VITE_PROXY_KEY in .env.local.',
    });
    openSettings('key');
    return null;
  }
  return { url, key };
}

// ---------------------------------------------------------------------------
// Messages

function showError(info: ErrorInfo): void {
  errorTitle.textContent = info.title;
  errorDetail.textContent = info.detail;
  errorBox.hidden = false;
  showLogBtn.hidden = logs.length === 0;
  errorBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function clearError(): void {
  errorBox.hidden = true;
  errorTitle.textContent = '';
  errorDetail.textContent = '';
}

function hideCanceled(): void {
  canceledBox.hidden = true;
}

function showUrlError(message: string): void {
  urlError.textContent = message;
  urlError.hidden = !message;
  urlInput.setAttribute('aria-invalid', String(Boolean(message)));
}

let toastTimer: number | undefined;
function showToast(message: string): void {
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 3000);
}

// ---------------------------------------------------------------------------
// Embedded mode messages (Chartools integration)

function postEmbed(message: Record<string, unknown>, transfer: Transferable[] = []): void {
  if (!embedPeer) return;
  try {
    embedPeer.source.postMessage({ ...message, requestId: embedPeer.requestId }, embedPeer.origin, transfer);
  } catch {
    /* parent window is gone */
  }
}

function postEmbedProgress(phase: 'analyze' | 'download' | 'convert', ratio: number | null): void {
  if (embedPeer) postEmbed({ type: 'ytdlp:progress', phase, ratio });
}

function postEmbedError(info: ErrorInfo): void {
  if (!embedPeer) return;
  // Keep embedPeer: the embedding page may show this downloader so the user can
  // fix the problem (e.g. load cookies) and retry; the result still goes back.
  postEmbed({ type: 'ytdlp:error', title: info.title, detail: info.detail });
}

// ---------------------------------------------------------------------------
// URL validation

function validateVideoUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) {
    showUrlError('Paste a YouTube link.');
    urlInput.focus();
    return null;
  }
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    showUrlError('That does not look like a valid URL.');
    urlInput.focus();
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    showUrlError('Use an http:// or https:// YouTube link.');
    urlInput.focus();
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const isYouTube =
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtu.be' ||
    host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube-nocookie.com');
  if (!isYouTube) {
    showUrlError('Paste a youtube.com or youtu.be link. The proxy only allows YouTube domains.');
    urlInput.focus();
    return null;
  }
  return url.href;
}

// ---------------------------------------------------------------------------
// Rendering

function renderMedia(info: YtInfo): void {
  const channel = info.channel || info.uploader || '';
  mediaTitle.textContent = info.title?.trim() || `Video ${info.id}`;
  mediaMeta.textContent = [channel, formatDuration(info.duration)].filter(Boolean).join(' · ');

  thumb.hidden = true;
  thumb.alt = '';
  thumb.onload = () => {
    thumb.hidden = false;
  };
  thumb.onerror = () => {
    thumb.hidden = true;
  };
  if (info.thumbnail) thumb.src = info.thumbnail;
  else thumb.removeAttribute('src');

  mediaCard.hidden = false;
}

function syncTabs(): void {
  const isVideo = activeKind === 'video';
  tabVideo.setAttribute('aria-selected', String(isVideo));
  tabVideo.tabIndex = isVideo ? 0 : -1;
  tabAudio.setAttribute('aria-selected', String(!isVideo));
  tabAudio.tabIndex = isVideo ? -1 : 0;
  panelVideo.hidden = !isVideo;
  panelAudio.hidden = isVideo;
}

function selectedBitrate(): Mp3Bitrate {
  const value = Number(bitrateSelect.value);
  return (MP3_BITRATES as readonly number[]).includes(value) ? (value as Mp3Bitrate) : 192;
}

function setLargeFileWarning(element: HTMLElement, plan: DownloadPlan): void {
  const bigBytes = Math.max(plan.estimatedBytes ?? 0, plan.downloadBytes ?? 0);
  if (bigBytes >= LARGE_FILE_BYTES) {
    element.hidden = false;
    element.textContent = `Large file (~${formatBytes(bigBytes)}). You'll be asked to confirm.`;
  } else {
    element.hidden = true;
    element.textContent = '';
  }
}

function updatePlanView(): void {
  if (!currentInfo) {
    currentPlan = null;
    refreshControls();
    return;
  }

  if (activeKind === 'video') {
    const option = mp4Options[Number(qualitySelect.value)];
    if (!option) {
      currentPlan = null;
    } else {
      const plan = buildMp4Plan(currentInfo, option);
      currentPlan = plan;
      const size = plan.estimatedBytes !== null ? `~${formatBytes(plan.estimatedBytes)}` : 'size unknown';
      const parts = [option.codecLabel, option.needsMux ? 'merge, no re-encode' : 'no conversion', size];
      if (option.family === 'av1') parts.push('AV1 may not play on older players');
      videoDetail.textContent = parts.join(' · ');
      setLargeFileWarning(videoWarning, plan);
    }
  } else {
    if (!mp3Source) {
      currentPlan = null;
    } else {
      const kbps = selectedBitrate();
      const embedMetadata = metadataCheck.checked;
      const plan = buildMp3Plan(currentInfo, mp3Source, kbps, embedMetadata);
      currentPlan = plan;
      const rate = formatBitrateKbps(mp3Source.format);
      const sourceLabel = mp3Source.fromVideo
        ? 'MP4 audio'
        : `${audioCodecLabel(mp3Source.format)}${rate ? ` ${Math.round(rate)} kbps` : ''} (${mp3Source.format.ext ?? 'audio'})`;
      audioDetail.textContent =
        `Source: ${sourceLabel} → MP3 ${kbps} kbps · ` +
        `${plan.estimatedBytes !== null ? `~${formatBytes(plan.estimatedBytes)}` : 'size unknown'}` +
        `${plan.downloadBytes !== null ? ` (download ~${formatBytes(plan.downloadBytes)})` : ''}` +
        `${embedMetadata ? ' · tags + cover' : ''}`;
      setLargeFileWarning(audioWarning, plan);
    }
  }

  refreshControls();
}

function populateOptions(): void {
  qualitySelect.replaceChildren(
    ...mp4Options.map((option, index) => {
      const element = document.createElement('option');
      element.value = String(index);
      element.textContent = `${option.qualityLabel} · ${option.codecLabel} · ~${formatBytes(option.estimatedBytes)}`;
      return element;
    }),
  );
  if (mp4Options.length > 0) {
    // Prefer the highest H.264 + AAC quality; AV1 (1440p/2160p) is the fallback.
    const preferred = mp4Options.findIndex((option) => option.family === 'h264');
    qualitySelect.value = String(preferred >= 0 ? preferred : 0);
  }

  const videoAvailable = mp4Options.length > 0;
  const audioAvailable = mp3Source !== null;
  tabVideo.disabled = !videoAvailable;
  tabAudio.disabled = !audioAvailable;
  tabVideo.setAttribute('aria-disabled', String(!videoAvailable));
  tabAudio.setAttribute('aria-disabled', String(!audioAvailable));

  activeKind = videoAvailable ? 'video' : 'audio';
  optionsCard.hidden = false;
  syncTabs();
  updatePlanView();
}

function selectKind(kind: Kind): void {
  if (kind === 'video' && mp4Options.length === 0) return;
  if (kind === 'audio' && mp3Source === null) return;
  if (activeKind === kind) return;
  activeKind = kind;
  syncTabs();
  updatePlanView();
}

/** Applies type/quality from a share link after the video was analyzed. */
function applyAutoOptions(auto: AutoLink): void {
  if (auto.type === 'mp3') {
    if (mp3Source) {
      bitrateSelect.value = String(mp3BitrateFor(auto.quality));
      activeKind = 'audio';
    }
  } else if (mp4Options.length > 0) {
    qualitySelect.value = String(mp4IndexFor(mp4Options, auto.quality));
    activeKind = 'video';
  }
  syncTabs();
  updatePlanView();
}

/** Share link flow: analyze the video, apply type/quality, start downloading. */
async function runAuto(auto: AutoLink): Promise<void> {
  urlInput.value = auto.video;
  showUrlError('');
  const ok = await analyze(auto.video, auto);
  if (!ok) {
    // Validation failures return before analyze() reaches its catch block.
    if (embedPeer) postEmbedError({ title: 'Invalid link', detail: urlError.textContent || 'Paste a YouTube video link.' });
    return;
  }
  // A plain link only analyzes; auto-download needs a !bang or explicit type/quality.
  if (auto.start !== false) await startDownload();
}

// ---------------------------------------------------------------------------
// Progress bars

function setBar(bar: HTMLElement, fill: HTMLElement, ratio: number | null, state: BarState): void {
  bar.dataset.state = state;
  bar.classList.toggle('is-indeterminate', state === 'running' && ratio === null);
  if (state === 'pending') {
    fill.style.width = '0%';
  } else if (state === 'running') {
    fill.style.width = ratio === null ? '' : `${(Math.min(1, Math.max(0, ratio)) * 100).toFixed(1)}%`;
  } else {
    fill.style.width = '100%';
  }
  if (ratio !== null) bar.setAttribute('aria-valuenow', String(Math.round(Math.min(1, Math.max(0, ratio)) * 100)));
  else bar.removeAttribute('aria-valuenow');
}

function resetProgress(): void {
  setBar(downloadBar, downloadFill, null, 'pending');
  downloadPercent.textContent = '';
  downloadDetail.textContent = '';
  setBar(convertBar, convertFill, null, 'pending');
  convertPercent.textContent = '';
  convertDetail.textContent = '';
  progressAnnounce.textContent = '';
}

function onDownloadProgress(
  event: Extract<YtDlpProgress, { type: 'download' }>,
  partIndex: number,
  totalParts: number,
  plan: DownloadPlan,
): void {
  const partLabel = plan.kind === 'video' && plan.needsConversion ? (partIndex === 0 ? 'video' : 'audio') : '';
  const { downloadedBytes, totalBytes, speed, eta } = event;
  const partRatio =
    totalBytes !== null && totalBytes > 0 && downloadedBytes !== null
      ? Math.min(1, Math.max(0, downloadedBytes / totalBytes))
      : null;
  const overall = (partIndex + (partRatio ?? 0)) / totalParts;

  if (partRatio === null) {
    setBar(downloadBar, downloadFill, null, 'running');
    downloadPercent.textContent = '…';
  } else {
    setBar(downloadBar, downloadFill, overall, 'running');
    downloadPercent.textContent = formatPercent(overall);
  }

  const pieces = [
    totalParts > 1 ? `Part ${partIndex + 1}/${totalParts}${partLabel ? ` ${partLabel}` : ''}` : '',
    totalBytes !== null && downloadedBytes !== null
      ? `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)}`
      : downloadedBytes !== null
        ? formatBytes(downloadedBytes)
        : '',
    speed ? `${formatBytes(speed)}/s` : '',
    eta ? `${formatEta(eta)} left` : '',
  ].filter(Boolean);
  downloadDetail.textContent = pieces.join(' · ');
  postEmbedProgress('download', partRatio === null ? null : overall);
}

function beginConversion(label: string): void {
  setBar(convertBar, convertFill, null, 'running');
  convertPercent.textContent = '…';
  convertDetail.textContent = label;
  progressAnnounce.textContent = `${label}.`;
  postEmbedProgress('convert', 0);
}

function onConversionProgress(progress: ConversionProgress, label: string): void {
  if (progress.ratio === null) {
    setBar(convertBar, convertFill, null, 'running');
    convertPercent.textContent = '…';
  } else {
    setBar(convertBar, convertFill, progress.ratio, 'running');
    convertPercent.textContent = formatPercent(progress.ratio);
  }
  convertDetail.textContent = label;
  postEmbedProgress('convert', progress.ratio);
}

function elapsedText(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.max(1, Math.round(milliseconds))} ms`;
  const seconds = milliseconds / 1000;
  return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
}

function finishConversion(doneLabel: string, startedAt: number): void {
  setBar(convertBar, convertFill, 1, 'done');
  convertPercent.textContent = '100%';
  convertDetail.textContent = `${doneLabel} in ${elapsedText(performance.now() - startedAt)}`;
  progressAnnounce.textContent = 'Conversion finished. File ready.';
  postEmbedProgress('convert', 1);
}

// ---------------------------------------------------------------------------
// Controls

function refreshControls(): void {
  const analyzing = busy && phase === 'analyzing';
  const working = busy && (phase === 'downloading' || phase === 'converting');

  urlInput.disabled = busy;
  analyzeBtn.disabled = busy;
  analyzeBtn.hidden = analyzing;
  cancelAnalyzeBtn.hidden = !analyzing;

  qualitySelect.disabled = busy || mp4Options.length === 0;
  bitrateSelect.disabled = busy || mp3Source === null;
  metadataCheck.disabled = busy || mp3Source === null;
  tabVideo.disabled = busy || mp4Options.length === 0;
  tabAudio.disabled = busy || mp3Source === null;

  downloadBtn.hidden = working;
  downloadBtn.disabled = busy || currentPlan === null;
  downloadBtn.textContent = !currentPlan ? 'Download' : currentPlan.kind === 'video' ? 'Download MP4' : 'Download MP3';
  cancelBtn.hidden = !working;
  cancelProgressBtn.hidden = !working;

  proxyUrlInput.disabled = busy;
  proxyKeyInput.disabled = busy;
  saveProxyBtn.disabled = busy;
  resetProxyBtn.disabled = busy;
  cookiesFile.disabled = busy;
  cookiesTextarea.disabled = busy;
  cookiesClearBtn.disabled = busy;
}

function setBusy(value: boolean): void {
  busy = value;
  refreshControls();
}

// ---------------------------------------------------------------------------
// Result

function clearResult(): void {
  resultCard.hidden = true;
  resultName.textContent = '';
  resultMeta.textContent = '';
  resultLink.removeAttribute('href');
  if (resultUrl) {
    URL.revokeObjectURL(resultUrl);
    resultUrl = null;
  }
}

function presentResult(data: Uint8Array, plan: DownloadPlan): void {
  const blob = new Blob([data as BlobPart], { type: plan.mimeType });
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = URL.createObjectURL(blob);
  resultLink.href = resultUrl;
  resultLink.download = plan.fileName;
  resultName.textContent = plan.fileName;
  resultMeta.textContent = `${formatBytes(blob.size)} · ${plan.kind === 'video' ? 'MP4' : `MP3 ${plan.mp3Bitrate ?? ''} kbps`}`;
  resultCard.hidden = false;
  resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  // Try to save right away. If the browser blocks it, the "Save again" link stays.
  try {
    resultLink.click();
  } catch {
    /* user can click "Save again" */
  }
}

/** Sends the finished audio (and cover, when present) to the embedding page. */
function sendEmbedResult(data: Uint8Array, plan: DownloadPlan, info: YtInfo, cover: CoverImage | null): void {
  const peer = embedPeer;
  if (!peer) return;
  try {
    const fileBuffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const transfer: Transferable[] = [fileBuffer];
    let coverPayload: { ext: string; mime: string; buffer: ArrayBuffer } | null = null;
    if (cover && cover.data.byteLength > 0) {
      const ext = cover.name.toLowerCase().endsWith('.png') ? 'png' : 'jpg';
      const buffer = cover.data.buffer.slice(
        cover.data.byteOffset,
        cover.data.byteOffset + cover.data.byteLength,
      ) as ArrayBuffer;
      coverPayload = { ext, mime: ext === 'png' ? 'image/png' : 'image/jpeg', buffer };
      transfer.push(buffer);
    }
    peer.source.postMessage(
      {
        type: 'ytdlp:result',
        requestId: peer.requestId,
        file: { name: plan.fileName, mime: plan.mimeType, size: fileBuffer.byteLength, buffer: fileBuffer },
        meta: {
          title: info.title ?? info.id,
          artist: info.channel || info.uploader || '',
          duration: info.duration ?? null,
        },
        cover: coverPayload,
      },
      peer.origin,
      transfer,
    );
    embedPeer = null;
  } catch (error) {
    appendLog('app', `Embed result delivery failed: ${String(error)}`);
    // Never leave the parent waiting forever.
    try {
      peer.source.postMessage(
        { type: 'ytdlp:error', requestId: peer.requestId, title: 'Download failed', detail: 'Could not hand the file to the page.' },
        peer.origin,
      );
    } catch {
      /* parent gone */
    }
    if (embedPeer === peer) embedPeer = null;
  }
}

function extOf(fileName: string, fallback: string): string {
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : fallback;
}

// ---------------------------------------------------------------------------
// Analyze

function resetForNewAnalysis(): void {
  currentInfo = null;
  mp4Options = [];
  mp3Source = null;
  currentPlan = null;
  activeKind = 'video';
  optionsCard.hidden = true;
  mediaCard.hidden = true;
  progressCard.hidden = true;
  clearResult();
  resetProgress();
  thumb.removeAttribute('src');
}

async function analyze(rawUrl: string, auto: AutoLink | null = null): Promise<boolean> {
  if (busy) return false;
  const url = validateVideoUrl(rawUrl);
  if (!url) return false;

  clearError();
  hideCanceled();
  resetForNewAnalysis();
  const config = currentProxy();
  if (!config) return false;

  const token: RunToken = { canceled: false, phase: 'analyze' };
  currentRun = token;
  phase = 'analyzing';
  setBusy(true);
  engineText.textContent = 'Loading yt-dlp runtime…';
  engineStatus.hidden = false;
  postEmbedProgress('analyze', 0);

  try {
    const ytdlp = await runtime.get(config, cookiesText);
    if (token.canceled) return false;
    engineText.textContent = 'Fetching video info…';

    const info = await extractInfoWithRetry(ytdlp, url, {
      isCancelled: () => token.canceled,
      useClientFallback: !cookiesText,
      onRetry: (attempt, retries) => {
        engineText.textContent = `Bot check. Retrying (${attempt} of ${retries})…`;
        appendLog('app', `YouTube bot check; retry ${attempt}/${retries}`);
        postEmbedProgress('analyze', null);
      },
    });
    if (token.canceled) return false;

    const maybePlaylist = info as YtInfo & { entries?: unknown };
    if (maybePlaylist._type === 'playlist' || Array.isArray(maybePlaylist.entries)) {
      throw new UserError('This is a playlist or channel', "Paste the link of a single video. Playlists, channels and search results are not supported.");
    }
    if (!info || typeof info.id !== 'string' || !Array.isArray(info.formats)) {
      throw new UserError('Could not read video info', 'YouTube returned an unexpected response. Try analyzing the link again.');
    }

    const options = pickMp4Options(info);
    const audioSource = pickMp3Source(info);
    if (options.length === 0 && !audioSource) {
      throw new UserError(
        'No downloadable formats',
        "YouTube offered no MP4 without re-encoding and no audio to convert. The video may be region-, age- or members-only.",
      );
    }

    currentInfo = info;
    mp4Options = options;
    mp3Source = audioSource;
    appendLog(
      'app',
      `Analyzed: ${options.length} MP4 option(s), audio source: ${audioSource?.format.format_id ?? 'none'}`,
    );
    renderMedia(info);
    populateOptions();
    if (auto) applyAutoOptions(auto);
    phase = 'ready';
    return true;
  } catch (error) {
    if (token.canceled) return false;
    phase = 'idle';
    const info = explainError(error, { proxyUrl: config.url, hasCookies: Boolean(cookiesText), cookiesRejected });
    showError(info);
    postEmbedError(info);
    return false;
  } finally {
    if (currentRun === token) {
      engineStatus.hidden = true;
      currentRun = null;
      setBusy(false);
    }
  }
}

// ---------------------------------------------------------------------------
// Large file confirmation

function confirmLargeDownload(plan: DownloadPlan, bigBytes: number): Promise<boolean> {
  return new Promise((resolve) => {
    const items: string[] = [];
    if (plan.downloadBytes !== null) items.push(`Download: ${formatBytes(plan.downloadBytes)}`);
    if (plan.estimatedBytes !== null) items.push(`Output: ${formatBytes(plan.estimatedBytes)}`);
    if (plan.kind === 'video' && plan.needsConversion) {
      items.push('Merging holds video, audio and the output in memory at once.');
    }
    confirmDetail.textContent =
      `About ${formatBytes(bigBytes)}. Everything is processed in this tab's memory and may fail on low-memory devices.`;
    confirmList.replaceChildren(
      ...items.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      }),
    );
    confirmDialog.returnValue = 'cancel';
    const onClose = () => {
      confirmDialog.removeEventListener('close', onClose);
      resolve(confirmDialog.returnValue === 'confirm');
    };
    confirmDialog.addEventListener('close', onClose);
    confirmDialog.showModal();
    confirmOk.focus();
  });
}

// ---------------------------------------------------------------------------
// Download + conversion

async function startDownload(): Promise<void> {
  if (busy || !currentInfo || !currentPlan) return;
  const config = currentProxy();
  if (!config) return;

  const plan = currentPlan;
  const info = currentInfo;
  const bigBytes = Math.max(plan.estimatedBytes ?? 0, plan.downloadBytes ?? 0);
  if (bigBytes >= LARGE_FILE_BYTES) {
    const confirmed = await confirmLargeDownload(plan, bigBytes);
    if (!confirmed || busy) return;
  }

  clearError();
  hideCanceled();
  clearResult();
  progressCard.hidden = false;
  resetProgress();
  setBar(downloadBar, downloadFill, null, 'running');
  downloadDetail.textContent = 'Starting…';
  progressCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const token: RunToken = { canceled: false, phase: 'download' };
  currentRun = token;
  phase = 'downloading';
  setBusy(true);

  let totalDownloaded = 0;
  let conversionStarted = false;

  try {
    // Usually the runtime is already loaded. After a canceled download it is
    // recreated here (fast, since the assets are in the browser cache).
    const ytdlp = await runtime.get(config, cookiesText);
    if (token.canceled) throw new CancelledError();

    const totalParts = plan.formatIds.length;
    const parts: BrowserFile[] = [];
    for (let index = 0; index < totalParts; index++) {
      if (token.canceled) throw new CancelledError();
      const partLabel = plan.kind === 'video' && plan.needsConversion ? (index === 0 ? 'video' : 'audio') : '';
      if (index > 0) {
        downloadDetail.textContent = `Part ${index + 1}/${totalParts}${partLabel ? ` (${partLabel})` : ''}…`;
      }

      const file = await downloadFormat(ytdlp, info, plan.formatIds[index]!, {
        isCancelled: () => token.canceled,
        onRetry: (attempt, retries) => {
          appendLog('app', `Download refused (403/bot check); retrying with a fresh extraction (${attempt}/${retries})`);
          downloadDetail.textContent = `Retrying with a fresh extraction (${attempt}/${retries})…`;
          postEmbedProgress('download', null);
        },
        onProgress: (event) => {
          if (token.canceled || token.phase !== 'download') return;
          if (event.type !== 'download') return;
          if (event.status === 'finished') {
            totalDownloaded += event.downloadedBytes ?? 0;
            return;
          }
          if (event.status === 'downloading') onDownloadProgress(event, index, totalParts, plan);
        },
      });
      parts.push(file);
    }
    if (token.canceled) throw new CancelledError();

    setBar(downloadBar, downloadFill, 1, 'done');
    downloadPercent.textContent = '100%';
    downloadDetail.textContent = `Downloaded${totalDownloaded > 0 ? ` · ${formatBytes(totalDownloaded)}` : ''}`;
    progressAnnounce.textContent = 'Download finished. Starting conversion.';

    token.phase = 'convert';
    phase = 'converting';
    refreshControls();
    if (token.canceled) throw new CancelledError();

    let output: Uint8Array;
    let coverForResult: CoverImage | null = null;

    if (plan.kind === 'video') {
      if (plan.needsConversion) {
        const video = parts[0]!;
        const audio = parts[1]!;
        const videoName = `video.${extOf(video.name, 'mp4')}`;
        const audioName = `audio.${extOf(audio.name, 'm4a')}`;
        conversionStarted = true;
        beginConversion(plan.conversionLabel);
        const startedAt = performance.now();
        output = await converter.run({
          inputs: [
            { name: videoName, data: video.data },
            { name: audioName, data: audio.data },
          ],
          args: muxArgs(videoName, audioName, 'output.mp4'),
          outputName: 'output.mp4',
          durationSeconds: info.duration ?? null,
          onProgress: (progress) => onConversionProgress(progress, plan.conversionLabel),
        });
        finishConversion('Merged', startedAt);
      } else {
        output = parts[0]!.data;
        setBar(convertBar, convertFill, 1, 'skipped');
        convertPercent.textContent = '—';
        convertDetail.textContent = 'No conversion needed: MP4 already has audio.';
        progressAnnounce.textContent = 'No conversion needed. File ready.';
        postEmbedProgress('convert', 1);
      }
    } else {
      const audio = parts[0]!;
      const inputName = `audio.${extOf(audio.name, 'm4a')}`;
      const kbps = plan.mp3Bitrate ?? 192;
      conversionStarted = true;
      beginConversion(plan.conversionLabel);

      // Optional MP3 metadata: ID3 title/artist + the video thumbnail as cover art.
      let cover: CoverImage | null = null;
      if (plan.embedMetadata) {
        cover = await fetchCover(info);
        if (token.canceled) throw new CancelledError();
        if (!cover) appendLog('app', 'Thumbnail unavailable; writing tags without cover.');
      }
      // ffmpeg takes ownership of the cover buffer; keep a copy for the embed reply.
      coverForResult = cover && embedPeer ? { name: cover.name, data: cover.data.slice() } : null;
      const metadata = plan.embedMetadata
        ? { title: info.title ?? '', artist: info.channel || info.uploader || '', coverName: cover?.name }
        : undefined;
      const inputs = [{ name: inputName, data: audio.data }];
      if (cover) inputs.push({ name: cover.name, data: cover.data });

      const startedAt = performance.now();
      output = await converter.run({
        inputs,
        args: mp3Args(inputName, kbps, 'output.mp3', metadata),
        outputName: 'output.mp3',
        durationSeconds: info.duration ?? null,
        onProgress: (progress) => onConversionProgress(progress, plan.conversionLabel),
      });
      finishConversion(`MP3 ${kbps} kbps`, startedAt);
    }

    if (token.canceled) throw new CancelledError();
    phase = 'ready';
    if (embedPeer) sendEmbedResult(output, plan, info, coverForResult);
    else presentResult(output, plan);
  } catch (error) {
    if (token.canceled || error instanceof CancelledError) return;
    phase = 'ready';
    if (conversionStarted) {
      setBar(convertBar, convertFill, null, 'error');
      convertPercent.textContent = 'Failed';
    } else {
      setBar(downloadBar, downloadFill, null, 'error');
      downloadPercent.textContent = 'Failed';
    }
    const info = explainError(error, { proxyUrl: config.url, hasCookies: Boolean(cookiesText), cookiesRejected });
    showError(info);
    postEmbedError(info);
  } finally {
    if (currentRun === token) {
      currentRun = null;
      setBusy(false);
    }
  }
}

// ---------------------------------------------------------------------------
// Cancel

function cancelRun(): void {
  const token = currentRun;
  if (!token) return;
  token.canceled = true;
  currentRun = null;
  embedPeer = null;

  // terminate() is the only way to stop an in-flight download/conversion.
  if (token.phase === 'convert') converter.terminate();
  else runtime.terminate();

  engineStatus.hidden = true;
  progressCard.hidden = true;
  canceledBox.hidden = false;
  phase = currentInfo ? 'ready' : 'idle';
  setBusy(false);
  appendLog('app', 'Canceled by user.');
}

// ---------------------------------------------------------------------------
// Events

// Embedded in Chartools: accept jobs from the parent window. Only the
// Chartools origins (and localhost during development) are trusted.
window.addEventListener('message', (event) => {
  if (!isEmbedOrigin(event.origin) || !event.source) return;
  const data = event.data as
    | { type?: unknown; requestId?: unknown; url?: unknown; format?: unknown; quality?: unknown; cookies?: unknown }
    | null;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'ytdlp:start') {
    const requestId = typeof data.requestId === 'string' ? data.requestId : '';
    const videoUrl = typeof data.url === 'string' ? data.url.trim() : '';
    if (!requestId || !videoUrl) return;
    if (busy) {
      (event.source as Window).postMessage(
        { type: 'ytdlp:error', requestId, title: 'Busy', detail: 'The downloader is busy. Try again in a moment.' },
        event.origin,
      );
      return;
    }
    const format = data.format === 'mp4' || data.format === 'video' ? 'mp4' : 'mp3';
    const quality = typeof data.quality === 'string' ? data.quality.trim() : '';
    const link = `https://embed.invalid/?url=${encodeURIComponent(videoUrl)}&type=${format}${quality ? `&quality=${encodeURIComponent(quality)}` : ''}`;
    const auto = parseAutoLink(link);
    if (!auto) {
      (event.source as Window).postMessage(
        { type: 'ytdlp:error', requestId, title: 'Invalid link', detail: 'Paste a YouTube video link.' },
        event.origin,
      );
      return;
    }
    // Optional cookies.txt text supplied by the trusted parent page (Chartools).
    // They stay in this iframe's memory for this job and are never displayed.
    if (typeof data.cookies === 'string' && data.cookies.trim() && data.cookies !== cookiesText) {
      cookiesText = data.cookies;
      cookiesRejected = false;
      runtime.terminate();
      appendLog('app', 'Cookies received from the embedding page.');
    }
    embedPeer = { origin: event.origin, source: event.source as Window, requestId };
    void runAuto(auto);
  } else if (data.type === 'ytdlp:cancel') {
    if (embedPeer && data.requestId === embedPeer.requestId) cancelRun();
  }
});

analyzeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  // "URL !mp3", "!mp4 1080 URL", or a full share link.
  const auto = parseInputCommand(urlInput.value) ?? parseAutoLink(urlInput.value);
  if (auto) {
    void runAuto(auto);
    return;
  }
  // Inside an embedded job (Chartools), clicking Analyze again after fixing the
  // problem (e.g. loading cookies) retries the job as MP3 and sends the result back.
  if (embedPeer) {
    void runAuto({ video: urlInput.value.trim(), type: 'mp3', quality: '192' });
    return;
  }
  void analyze(urlInput.value);
});

urlInput.addEventListener('input', () => {
  if (urlInput.getAttribute('aria-invalid') === 'true') showUrlError('');
});

// Pasting a YouTube link starts analysis. Pasting a share link (or a YouTube
// link with &type=... added) analyzes and starts the download. Pastes into
// Proxy fields are ignored.
document.addEventListener('paste', (event) => {
  if (busy) return;
  const text = event.clipboardData?.getData('text/plain')?.trim() ?? '';
  if (!text) return;
  const target = event.target;
  const inField = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  if (inField && target !== urlInput) return;

  const auto = parseInputCommand(text) ?? parseAutoLink(text);
  if (auto) {
    event.preventDefault();
    showUrlError('');
    void runAuto(auto);
    return;
  }
  if (!inField && !/youtu\.?be|youtube\.com/i.test(text)) return;
  event.preventDefault();
  urlInput.value = text;
  showUrlError('');
  void analyze(text);
});

// Cookies: optional cookies.txt, kept in memory only. The file picker fills the
// textarea; either source can be used, and the textarea accepts a paste directly.
// Changing them restarts the runtime so yt-dlp picks them up.
let cookiesInputTimer: number | undefined;

function applyCookies(text: string, name: string, size: number): void {
  const changed = text !== cookiesText;
  cookiesText = text;
  if (changed) cookiesRejected = false;
  cookiesStatus.textContent = text ? `${name || 'Cookies'} loaded (${formatBytes(size)})` : '';
  cookiesClearBtn.hidden = !text;
  if (!text) {
    cookiesFile.value = '';
    cookiesTextarea.value = '';
  }
  if (!changed) return;
  runtime.terminate();
  if (text) appendLog('app', `Cookies loaded (${formatBytes(size)})`);
}

cookiesFile.addEventListener('change', async () => {
  if (busy) return;
  const selection = ++cookiesSelection;
  window.clearTimeout(cookiesInputTimer);
  const file = cookiesFile.files?.[0];
  if (!file) return applyCookies('', '', 0);
  if (file.size > 2 * 1024 * 1024) {
    cookiesFile.value = '';
    applyCookies('', '', 0);
    showToast('Cookies file is too large (max 2 MB).');
    return;
  }
  try {
    const text = await file.text();
    if (selection !== cookiesSelection) return;
    // The file contents stay in memory only; they are not mirrored into the
    // textarea, so they never show up on screen.
    cookiesTextarea.value = '';
    applyCookies(text, file.name, file.size);
  } catch {
    if (selection === cookiesSelection) {
      cookiesFile.value = '';
      applyCookies('', '', 0);
      showToast("Couldn't read that file.");
    }
  }
});

cookiesTextarea.addEventListener('input', () => {
  if (busy) return;
  window.clearTimeout(cookiesInputTimer);
  cookiesInputTimer = window.setTimeout(() => {
    if (busy) return;
    cookiesSelection++;
    cookiesFile.value = '';
    const value = cookiesTextarea.value.trim() ? cookiesTextarea.value : '';
    const size = new TextEncoder().encode(value).length;
    applyCookies(value, '', size);
  }, 250);
});

cookiesClearBtn.addEventListener('click', () => {
  if (busy) return;
  cookiesSelection++;
  window.clearTimeout(cookiesInputTimer);
  applyCookies('', '', 0);
});

cancelAnalyzeBtn.addEventListener('click', cancelRun);
cancelBtn.addEventListener('click', cancelRun);
cancelProgressBtn.addEventListener('click', cancelRun);
downloadBtn.addEventListener('click', () => {
  void startDownload();
});

for (const tab of [tabVideo, tabAudio]) {
  tab.addEventListener('click', () => {
    selectKind(tab.dataset.kind === 'audio' ? 'audio' : 'video');
  });
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const target = tab === tabVideo ? tabAudio : tabVideo;
    if (target.disabled) return;
    selectKind(target === tabAudio ? 'audio' : 'video');
    target.focus();
  });
}

qualitySelect.addEventListener('change', updatePlanView);
bitrateSelect.addEventListener('change', updatePlanView);
metadataCheck.addEventListener('change', updatePlanView);

showLogBtn.addEventListener('click', () => {
  logPanel.open = true;
  renderLogs();
  logPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  logEl.focus({ preventScroll: true });
});

logPanel.addEventListener('toggle', renderLogs);

copyLogBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(logs.join('\n') || '(empty)');
    showToast('Log copied.');
  } catch {
    showToast("Couldn't copy; select the text manually.");
  }
});

saveProxyBtn.addEventListener('click', () => {
  if (busy) return;
  const url = proxyUrlInput.value.trim();
  const key = proxyKeyInput.value.trim();
  const problem = proxyUrlProblem(url);
  if (problem) return showProxyError(problem);
  if (!key) return showProxyError('Enter the access key (ACCESS_KEY on the Worker).');
  showProxyError('');
  proxyConfig = { url, key };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(proxyConfig));
  } catch {
    /* no localStorage: applies to this page only */
  }
  // The next yt-dlp call uses the new config; the current analysis stays valid.
  runtime.terminate();
  appendLog('app', `Proxy set to ${url}`);
  showToast('Proxy settings saved.');
});

resetProxyBtn.addEventListener('click', () => {
  if (busy) return;
  proxyConfig = { ...BUILD_PROXY };
  proxyUrlInput.value = proxyConfig.url;
  proxyKeyInput.value = proxyConfig.key;
  try {
    localStorage.removeItem(SETTINGS_KEY);
  } catch {
    /* ignore */
  }
  runtime.terminate();
  showProxyError('');
  showToast('Using build defaults.');
});

// ---------------------------------------------------------------------------
// Init

proxyUrlInput.value = proxyConfig.url;
proxyKeyInput.value = proxyConfig.key;
resetProgress();
clearResult();
refreshControls();

const embedMode = new URLSearchParams(location.search).has('embed');

// Embedded in an iframe: tell the parent (Chartools) that the message
// listener is ready. The parent then sends ytdlp:start with the video URL.
if (embedMode && window.parent !== window) {
  let parentOrigin = new URLSearchParams(location.search).get('origin')?.trim() ?? '';
  if (parentOrigin && !isEmbedOrigin(parentOrigin)) parentOrigin = '';
  if (!parentOrigin) {
    try {
      if (document.referrer) parentOrigin = new URL(document.referrer).origin;
    } catch {
      /* invalid referrer */
    }
  }
  if (!parentOrigin) {
    const ancestors = (location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
    parentOrigin = ancestors?.[0] ?? '';
  }
  if (parentOrigin && isEmbedOrigin(parentOrigin)) {
    window.parent.postMessage({ type: 'ytdlp:ready' }, parentOrigin);
  }
}

// Share link on page load: /?url=...&type=mp3&quality=max (or ?v=ID...).
const initialAuto = embedMode ? null : parseAutoLink(location.href);
if (initialAuto) {
  // Consume the query once so a refresh does not start another download.
  try {
    history.replaceState(null, '', location.pathname);
  } catch {
    /* file:// or sandboxed context */
  }
  void runAuto(initialAuto);
}
