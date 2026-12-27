// UI flow: analyze → download → convert → save.
// No processing happens on a server: yt-dlp (Pyodide) and ffmpeg.wasm run in
// Web Workers in the browser; only YouTube requests go through the proxy.

import './style.css';

import type { BrowserFile, YtDlp, YtDlpProgress } from '@project516/yt-dlp-wasm';
import { downloadZip } from 'client-zip';

import { mp3BitrateFor, mp4IndexFor, parseAutoLink, parseInputCommand, type AutoLink } from './autostart';
import { fetchCover, type CoverImage } from './cover';
import { CancelledError, UserError, explainError, isTransientBotCheck, type ErrorInfo } from './errors';
import { FfmpegConverter, extractAudioArgs, mp3Args, muxArgs, type ConversionProgress } from './ffmpeg';
import {
  MP3_BITRATES,
  audioCodecLabel,
  buildCopyAudioPlan,
  buildMp3Plan,
  buildMp4Plan,
  formatBitrateKbps,
  pickAudioCopySource,
  pickMp3Source,
  pickMp4Options,
  safeTitle,
  type AudioCopySource,
  type DownloadPlan,
  type Mp3Bitrate,
} from './formats';
import type { Mp3Source, Mp4Option, ProxyConfig, YtInfo } from './types';
import { cleanLogLine, formatBytes, formatDuration, formatEta, formatPercent, uniqueFileName } from './util';
import {
  YtDlpRuntime,
  downloadFormat,
  extractInfoWithRetry,
  extractPlaylistWithRetry,
  getBackendMaxWorkers,
  proxyUrlProblem,
} from './ytdlp';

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

const playlistCard = $('playlist-card');
const playlistTitle = $('playlist-title');
const playlistMeta = $('playlist-meta');
const playlistList = $('playlist-list');
const playlistAllBtn = $<HTMLButtonElement>('playlist-all');
const playlistNoneBtn = $<HTMLButtonElement>('playlist-none');
const playlistWorkersRow = $('playlist-workers-row');
const workersSelect = $<HTMLSelectElement>('workers');
const workersHint = $('workers-hint');

const optionsCard = $('options-card');
const tabVideo = $<HTMLButtonElement>('tab-video');
const tabAudio = $<HTMLButtonElement>('tab-audio');
const tabCopy = $<HTMLButtonElement>('tab-copy');
const panelVideo = $('panel-video');
const panelAudio = $('panel-audio');
const panelCopy = $('panel-copy');
const qualitySelect = $<HTMLSelectElement>('quality');
const videoDetail = $('video-detail');
const videoWarning = $('video-warning');
const bitrateSelect = $<HTMLSelectElement>('bitrate');
const metadataCheck = $<HTMLInputElement>('mp3-metadata');
const audioDetail = $('audio-detail');
const audioWarning = $('audio-warning');
const copyDetail = $('copy-detail');
const copyWarning = $('copy-warning');
const downloadBtn = $<HTMLButtonElement>('download');
const cancelBtn = $<HTMLButtonElement>('cancel');

const progressCard = $('progress-card');
const cancelProgressBtn = $<HTMLButtonElement>('cancel-progress');
const playlistStep = $('playlist-step');
const workerList = $<HTMLUListElement>('worker-list');
const downloadStep = $('download-step');
const convertStep = $('convert-step');
const playlistBar = $('playlist-bar');
const playlistFill = $('playlist-fill');
const playlistPercent = $('playlist-percent');
const playlistDetail = $('playlist-detail');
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
const playlistResultCard = $('playlist-result-card');
const playlistResultList = $('playlist-result-list');
const playlistResultFailed = $('playlist-result-failed');
const playlistSaveAllBtn = $<HTMLButtonElement>('playlist-save-all');
const playlistRetryFailedBtn = $<HTMLButtonElement>('playlist-retry-failed');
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
const confirmTitle = $('confirm-title');
const confirmDetail = $('confirm-detail');
const confirmList = $('confirm-list');
const confirmOk = $<HTMLButtonElement>('confirm-ok');
const toast = $('toast');

// ---------------------------------------------------------------------------
// State

type Phase = 'idle' | 'analyzing' | 'ready' | 'downloading' | 'converting';
type RunPhase = 'analyze' | 'download' | 'convert';
type Kind = 'video' | 'audio' | 'copy';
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
/** Original audio stream copied without conversion (M4A/WebM), single video. */
let copySource: AudioCopySource | null = null;
let currentPlan: DownloadPlan | null = null;
let activeKind: Kind = 'video';
let resultUrl: string | null = null;

// Playlist mode: set while a playlist URL is loaded (currentInfo stays null then).
interface PlaylistItemState {
  url: string;
  title: string;
  duration: number | null;
  selected: boolean;
}
interface PlaylistState {
  title: string;
  channel: string;
  items: PlaylistItemState[];
}
let playlist: PlaylistState | null = null;
let playlistResultUrls: Array<{ name: string; url: string }> = [];
let playlistZipUrl: string | null = null;
let playlistZipName = '';
/** Items from the last playlist run that did not finish (failed or skipped), for Retry failed. */
let lastFailedItems: PlaylistItemState[] = [];
/** Mode settings of the last playlist run, reused by Retry failed. */
let lastRunSettings: { kind: Kind; kbps: Mp3Bitrate; videoTarget: string | null } | null = null;
const MAX_PLAYLIST_ITEMS = 500;
/** Extra yt-dlp runtimes of a running parallel M4A playlist (terminated on cancel/end). */
let activePoolExtras: YtDlpRuntime[] = [];
/** Serializes work on the single ffmpeg worker (used by the parallel M4A pool). */
let converterChain: Promise<unknown> = Promise.resolve();

// MP4 target for playlists (per video, since formats differ from video to video).
const PLAYLIST_MP4_TARGETS: Array<[string, string]> = [
  ['', 'Best H.264 (per video)'],
  ['max', 'Highest available (may be AV1)'],
  ['2160', '2160p or closest below'],
  ['1440', '1440p or closest below'],
  ['1080', '1080p or closest below'],
  ['720', '720p or closest below'],
  ['480', '480p or closest below'],
  ['360', '360p or closest below'],
  ['240', '240p or closest below'],
  ['144', '144p or closest below'],
];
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

/** Config for the local Go binary: the server injects this into index.html. */
function localProxyConfig(): ProxyConfig | null {
  const local = (window as Window & { __YTDLP_LOCAL__?: { url?: unknown; key?: unknown } }).__YTDLP_LOCAL__;
  if (local && typeof local.url === 'string' && local.url.trim()) {
    return { url: local.url, key: typeof local.key === 'string' ? local.key : '' };
  }
  return null;
}

function defaultProxyConfig(): ProxyConfig {
  return localProxyConfig() ?? { ...BUILD_PROXY };
}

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
    /* no localStorage (private mode): use local/build defaults */
  }
  return defaultProxyConfig();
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

/** True for a playlist link (youtube.com/playlist?list=… or /watch?list=… without a video). */
function isPlaylistUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(parsed.hostname.toLowerCase().replace(/\.$/, ''))) {
      return false;
    }
    if (!parsed.searchParams.get('list')) return false;
    return parsed.pathname === '/playlist' || (parsed.pathname === '/watch' && !parsed.searchParams.get('v'));
  } catch {
    return false;
  }
}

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
  const isAudio = activeKind === 'audio';
  const isCopy = activeKind === 'copy';
  tabVideo.setAttribute('aria-selected', String(isVideo));
  tabVideo.tabIndex = isVideo ? 0 : -1;
  tabAudio.setAttribute('aria-selected', String(isAudio));
  tabAudio.tabIndex = isAudio ? 0 : -1;
  tabCopy.setAttribute('aria-selected', String(isCopy));
  tabCopy.tabIndex = isCopy ? 0 : -1;
  panelVideo.hidden = !isVideo;
  panelAudio.hidden = !isAudio;
  panelCopy.hidden = !isCopy;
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
  if (playlist) {
    updatePlaylistPlanView();
    refreshControls();
    return;
  }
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
  } else if (activeKind === 'copy') {
    if (!copySource) {
      currentPlan = null;
    } else {
      const plan = buildCopyAudioPlan(currentInfo, copySource);
      currentPlan = plan;
      const rate = copySource.rateKbps ? `${Math.round(copySource.rateKbps)} kbps` : 'bitrate unknown';
      const sourceLabel = copySource.fromVideo
        ? `Original audio: AAC extracted from the video stream (copied, not re-encoded)`
        : `Original audio: ${audioCodecLabel(copySource.format)} ${rate} (${copySource.ext})`;
      copyDetail.textContent =
        `${sourceLabel} · no MP3 encoding (fastest) · ` +
        `${plan.estimatedBytes !== null ? `~${formatBytes(plan.estimatedBytes)}` : 'size unknown'}` +
        ' · no tags/cover' +
        `${copySource.ext === 'webm' && !copySource.fromVideo ? ' · WebM/Opus may not play in some players' : ''}`;
      setLargeFileWarning(copyWarning, plan);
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

function selectedPlaylistItems(): PlaylistItemState[] {
  return playlist ? playlist.items.filter((item) => item.selected) : [];
}

function updatePlaylistPlanView(): void {
  if (!playlist) return;
  const selected = selectedPlaylistItems();
  const count = selected.length;
  const knownDuration = selected.reduce((sum, item) => sum + (item.duration ?? 0), 0);
  const allDurations = count > 0 && selected.every((item) => item.duration !== null);
  const totalLabel = count === 0 ? 'nothing selected' : allDurations ? formatDuration(knownDuration) : 'duration unknown';

  if (activeKind === 'video') {
    const target = PLAYLIST_MP4_TARGETS.find(([value]) => value === qualitySelect.value)?.[1] ?? PLAYLIST_MP4_TARGETS[0]![1];
    const parts = [`${count} video${count === 1 ? '' : 's'} selected`, totalLabel, target, 'MP4 without re-encoding (per video)'];
    if (qualitySelect.value === 'max') parts.push('AV1 may not play on older players');
    videoDetail.textContent = parts.join(' · ');
    videoWarning.hidden = true;
    videoWarning.textContent = '';
  } else if (activeKind === 'copy') {
    const parts = [
      `${count} audio${count === 1 ? '' : 's'} selected`,
      totalLabel,
      'original audio per video (AAC .m4a, or WebM/Opus; extracted from the video when needed)',
      'no MP3 encoding (fastest)',
      'no tags/cover',
    ];
    copyDetail.textContent = parts.join(' · ');
    copyWarning.hidden = true;
    copyWarning.textContent = '';
  } else {
    const kbps = selectedBitrate();
    const estimated = allDurations && knownDuration > 0 ? Math.round((kbps * 1000 * knownDuration) / 8) : null;
    audioDetail.textContent =
      `${count} audio${count === 1 ? '' : 's'} selected · MP3 ${kbps} kbps · ${totalLabel}` +
      `${estimated !== null ? ` · ~${formatBytes(estimated)}` : ''}` +
      `${metadataCheck.checked ? ' · tags + cover' : ''}`;
    if (estimated !== null && estimated >= LARGE_FILE_BYTES) {
      audioWarning.hidden = false;
      audioWarning.textContent = `Large playlist (~${formatBytes(estimated)}): you'll be asked to confirm before downloading. Files are processed one at a time in this tab's memory.`;
    } else {
      audioWarning.hidden = true;
      audioWarning.textContent = '';
    }
  }
}

function populatePlaylistOptions(auto: AutoLink | null): void {
  if (!playlist) return;
  qualitySelect.replaceChildren(
    ...PLAYLIST_MP4_TARGETS.map(([value, label]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      return option;
    }),
  );
  qualitySelect.value = '';
  bitrateSelect.value = '192';
  tabVideo.disabled = false;
  tabAudio.disabled = false;
  tabCopy.disabled = false;
  tabVideo.setAttribute('aria-disabled', 'false');
  tabAudio.setAttribute('aria-disabled', 'false');
  tabCopy.setAttribute('aria-disabled', 'false');
  // Playlists default to M4A (original audio, no encoding): fastest and
  // lightest. Explicit auto links (!mp3 / !mp4) still pick their mode.
  activeKind = 'copy';

  if (auto) {
    if (auto.type === 'mp3') {
      bitrateSelect.value = String(mp3BitrateFor(auto.quality));
      activeKind = 'audio';
    } else {
      activeKind = 'video';
      if (auto.quality) {
        const digits = /(\d{2,4})/.exec(auto.quality);
        const target = digits ? digits[1]! : /^(max|best)$/.test(auto.quality) ? 'max' : '';
        qualitySelect.value = PLAYLIST_MP4_TARGETS.some(([value]) => value === target) ? target : '';
      }
    }
  }

  optionsCard.hidden = false;
  syncTabs();
  updatePlanView();
  populateWorkersSelect();
}

function renderPlaylist(data: { title: string; channel: string; entries: Array<{ videoId: string; url: string; title: string; duration: number | null }> }): void {
  const entries = data.entries.slice(0, MAX_PLAYLIST_ITEMS);
  const items: PlaylistItemState[] = entries.map((entry) => ({
    url: entry.url,
    title: entry.title,
    duration: entry.duration,
    selected: true,
  }));
  playlist = { title: data.title, channel: data.channel, items };
  playlistTitle.textContent = data.title;
  const totalDuration = items.reduce((sum, item) => sum + (item.duration ?? 0), 0);
  const unknowns = items.filter((item) => item.duration === null).length;
  const durationLabel = unknowns === items.length ? '' : `${unknowns > 0 ? '≥ ' : ''}${formatDuration(totalDuration)}`;
  playlistMeta.textContent = [
    data.channel,
    `${data.entries.length} video${data.entries.length === 1 ? '' : 's'}${data.entries.length > MAX_PLAYLIST_ITEMS ? ` (first ${MAX_PLAYLIST_ITEMS})` : ''}`,
    durationLabel,
  ]
    .filter(Boolean)
    .join(' · ');
  playlistList.replaceChildren(
    ...items.map((item, index) => {
      const li = document.createElement('li');
      const label = document.createElement('label');
      label.className = 'playlist-item';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = item.selected;
      checkbox.dataset.index = String(index);
      const number = document.createElement('span');
      number.className = 'pl-index';
      number.textContent = `${index + 1}.`;
      const title = document.createElement('span');
      title.className = 'pl-title';
      title.textContent = item.title;
      const duration = document.createElement('span');
      duration.className = 'pl-dur';
      duration.textContent = formatDuration(item.duration);
      label.append(checkbox, number, title, duration);
      li.append(label);
      return li;
    }),
  );
  playlistCard.hidden = false;
  mediaCard.hidden = true;
}

function updatePlaylistSelection(index: number, selected: boolean): void {
  if (!playlist || !playlist.items[index]) return;
  playlist.items[index]!.selected = selected;
  updatePlanView();
}

function setAllPlaylistItems(selected: boolean): void {
  if (!playlist) return;
  for (const item of playlist.items) item.selected = selected;
  for (const input of playlistList.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    input.checked = selected;
  }
  updatePlanView();
}

function clearPlaylistResults(): void {
  for (const entry of playlistResultUrls) URL.revokeObjectURL(entry.url);
  playlistResultUrls = [];
  playlistZipUrl = null;
  playlistZipName = '';
  lastFailedItems = [];
  playlistResultList.replaceChildren();
  playlistResultFailed.replaceChildren();
  playlistResultFailed.hidden = true;
  playlistRetryFailedBtn.hidden = true;
  playlistResultCard.hidden = true;
}

function updateRetryFailedButton(): void {
  const count = lastFailedItems.length;
  playlistRetryFailedBtn.hidden = count === 0;
  playlistRetryFailedBtn.textContent = `Retry failed (${count})`;
}

function triggerSave(url: string, name: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.style.display = 'none';
  document.body.append(link);
  try {
    link.click();
  } catch {
    /* the Save link stays available */
  }
  link.remove();
}

function addPlaylistResultRow(entry: { name: string; url: string }, options: { autoSave?: boolean; prepend?: boolean } = {}): void {
  const li = document.createElement('li');
  const name = document.createElement('span');
  name.className = 'pl-name';
  name.textContent = entry.name;
  const link = document.createElement('a');
  link.className = 'link';
  link.href = entry.url;
  link.download = entry.name;
  link.textContent = 'Save';
  li.append(name, link);
  if (options.prepend) playlistResultList.prepend(li);
  else playlistResultList.append(li);
  playlistResultCard.hidden = false;
  if (options.autoSave) {
    try {
      link.click();
    } catch {
      /* the Save link stays available */
    }
  }
}

/** Packs the finished playlist files into one .zip (stored, no recompression). */
async function buildPlaylistZip(done: Array<{ name: string; blob: Blob }>, title: string, suffix = ''): Promise<void> {
  if (done.length === 0) return;
  const used = new Set<string>();
  const files = done.map((item) => ({
    name: uniqueFileName(item.name, used),
    input: item.blob,
    lastModified: new Date(),
  }));
  const zipName = `${safeTitle(title, 'playlist')}${suffix}.zip`;
  try {
    const zipBlob = await downloadZip(files).blob();
    const url = URL.createObjectURL(zipBlob);
    playlistZipUrl = url;
    playlistZipName = zipName;
    const entry = { name: zipName, url };
    playlistResultUrls.push(entry);
    playlistSaveAllBtn.textContent = 'Save .zip';
    addPlaylistResultRow(entry, { autoSave: true, prepend: true });
    appendLog('app', `Zip ready: ${zipName} (${formatBytes(zipBlob.size)})`);
  } catch (error) {
    appendLog('app', `Zip failed: ${String(error)}`);
    showError({
      title: 'Could not build the .zip',
      detail: 'The finished files are still listed below; save them individually.',
    });
  }
}

function renderPlaylistOutcome(done: number, failed: Array<{ title: string; error: string }>): void {
  if (failed.length > 0) {
    playlistResultFailed.replaceChildren(
      ...failed.map((item) => {
        const li = document.createElement('li');
        li.textContent = `${item.title}: ${item.error}`;
        return li;
      }),
    );
    playlistResultFailed.hidden = false;
  } else {
    playlistResultFailed.replaceChildren();
    playlistResultFailed.hidden = true;
  }
  // Keep the card visible when everything failed, so the reasons and the
  // Retry failed button stay reachable.
  playlistResultCard.hidden = done === 0 && failed.length === 0;
  updateRetryFailedButton();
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
  const copyAvailable = copySource !== null;
  tabVideo.disabled = !videoAvailable;
  tabAudio.disabled = !audioAvailable;
  tabCopy.disabled = !copyAvailable;
  tabVideo.setAttribute('aria-disabled', String(!videoAvailable));
  tabAudio.setAttribute('aria-disabled', String(!audioAvailable));
  tabCopy.setAttribute('aria-disabled', String(!copyAvailable));

  activeKind = videoAvailable ? 'video' : audioAvailable ? 'audio' : 'copy';
  optionsCard.hidden = false;
  syncTabs();
  updatePlanView();
}

function selectKind(kind: Kind): void {
  if (!playlist && kind === 'video' && mp4Options.length === 0) return;
  if (!playlist && kind === 'audio' && mp3Source === null) return;
  if (!playlist && kind === 'copy' && copySource === null) return;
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

function resetItemProgress(): void {
  setBar(downloadBar, downloadFill, null, 'pending');
  downloadPercent.textContent = '';
  downloadDetail.textContent = '';
  setBar(convertBar, convertFill, null, 'pending');
  convertPercent.textContent = '';
  convertDetail.textContent = '';
  progressAnnounce.textContent = '';
}

function resetProgress(): void {
  playlistStep.hidden = true;
  workerList.hidden = true;
  workerList.replaceChildren();
  downloadStep.hidden = false;
  convertStep.hidden = false;
  setBar(playlistBar, playlistFill, null, 'pending');
  playlistPercent.textContent = '';
  playlistDetail.textContent = '';
  resetItemProgress();
}

const WORKERS_KEY = 'yt-downloader:workers';
const MAX_WORKERS = 32;
const DEFAULT_BACKEND_WORKERS = 8;

/** Parallel playlist workers: backend-reported MAX_WORKERS (up to 32); Pyodide 2-4 light M4A slots. */
function computePlaylistPoolSize(itemCount: number): number {
  const backendMax = getBackendMaxWorkers();
  if (backendMax > 0) {
    // Backend workers are server-side jobs (no browser RAM cost): use the
    // server's configured MAX_WORKERS, capped at 32 and at the item count.
    return Math.max(1, Math.min(MAX_WORKERS, backendMax, itemCount));
  }
  const cores = navigator.hardwareConcurrency || 4;
  const memoryGb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  let size = Math.min(4, Math.max(1, cores - 1));
  if (typeof memoryGb === 'number') {
    size = Math.min(size, memoryGb >= 16 ? 4 : memoryGb >= 8 ? 3 : memoryGb >= 4 ? 2 : 1);
  }
  return Math.max(1, Math.min(size, itemCount));
}

/**
 * Fills the playlist "Parallel workers" selector from the backend's reported
 * MAX_WORKERS. The pool can be scaled down for fewer bot checks or up to the
 * server limit; the chosen value is remembered in localStorage.
 */
function populateWorkersSelect(): void {
  const backendMax = Math.min(MAX_WORKERS, getBackendMaxWorkers());
  if (!playlist || backendMax < 2) {
    playlistWorkersRow.hidden = true;
    workersSelect.replaceChildren();
    return;
  }
  let remembered = 0;
  try {
    remembered = Number(localStorage.getItem(WORKERS_KEY)) || 0;
  } catch {
    /* private mode */
  }
  const options: HTMLOptionElement[] = [];
  for (let n = 1; n <= backendMax; n++) {
    const option = document.createElement('option');
    option.value = String(n);
    option.textContent = String(n);
    options.push(option);
  }
  workersSelect.replaceChildren(...options);
  const preferred = remembered >= 1 && remembered <= backendMax ? remembered : Math.min(backendMax, DEFAULT_BACKEND_WORKERS);
  workersSelect.value = String(preferred);
  workersHint.textContent = `up to ${backendMax} native jobs (server MAX_WORKERS)`;
  playlistWorkersRow.hidden = false;
}

function selectedWorkers(): number {
  const backendMax = Math.min(MAX_WORKERS, getBackendMaxWorkers());
  const raw = Number(workersSelect.value);
  if (backendMax >= 2 && Number.isFinite(raw) && raw >= 1) return Math.min(backendMax, Math.floor(raw));
  return backendMax;
}

workersSelect.addEventListener('change', () => {
  try {
    localStorage.setItem(WORKERS_KEY, String(selectedWorkers()));
  } catch {
    /* private mode */
  }
});

function runConverterExclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = converterChain.then(task, task);
  converterChain = run.catch(() => undefined);
  return run;
}

function onDownloadProgress(
  event: Extract<YtDlpProgress, { type: 'download' }>,
  partIndex: number,
  totalParts: number,
  plan: DownloadPlan,
  prefix = '',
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
  downloadDetail.textContent = prefix ? prefix + pieces.join(' · ') : pieces.join(' · ');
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

  const videoAvailable = playlist !== null || mp4Options.length > 0;
  const audioAvailable = playlist !== null || mp3Source !== null;
  const copyAvailable = playlist !== null || copySource !== null;
  qualitySelect.disabled = busy || !videoAvailable;
  bitrateSelect.disabled = busy || !audioAvailable;
  metadataCheck.disabled = busy || !audioAvailable;
  tabVideo.disabled = busy || !videoAvailable;
  tabAudio.disabled = busy || !audioAvailable;
  tabCopy.disabled = busy || !copyAvailable;
  playlistAllBtn.disabled = busy;
  playlistNoneBtn.disabled = busy;
  workersSelect.disabled = busy;
  playlistSaveAllBtn.disabled = busy;
  playlistRetryFailedBtn.disabled = busy;

  const playlistCount = playlist ? selectedPlaylistItems().length : 0;
  const canDownload = playlist ? playlistCount > 0 : currentPlan !== null;
  downloadBtn.hidden = working;
  downloadBtn.disabled = busy || !canDownload;
  downloadBtn.textContent = playlist
    ? activeKind === 'copy'
      ? `Download ${playlistCount} M4A${playlistCount === 1 ? '' : 's'}`
      : activeKind === 'audio'
        ? `Download ${playlistCount} MP3${playlistCount === 1 ? '' : 's'}`
        : `Download ${playlistCount} MP4${playlistCount === 1 ? '' : 's'}`
    : !currentPlan
      ? 'Download'
      : currentPlan.kind === 'video'
        ? 'Download MP4'
        : currentPlan.copyOnly
          ? 'Download M4A'
          : 'Download MP3';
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
  const label = plan.kind === 'video'
    ? 'MP4'
    : plan.copyOnly
      ? plan.mimeType === 'audio/mp4' ? 'M4A' : 'WebM audio'
      : `MP3 ${plan.mp3Bitrate ?? ''} kbps`;
  resultMeta.textContent = `${formatBytes(blob.size)} · ${label}`;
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
  copySource = null;
  currentPlan = null;
  playlist = null;
  playlistWorkersRow.hidden = true;
  workersSelect.replaceChildren();
  activeKind = 'video';
  optionsCard.hidden = true;
  mediaCard.hidden = true;
  playlistCard.hidden = true;
  playlistList.replaceChildren();
  playlistTitle.textContent = '';
  playlistMeta.textContent = '';
  progressCard.hidden = true;
  clearResult();
  clearPlaylistResults();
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

    if (isPlaylistUrl(url)) {
      if (embedPeer) throw new UserError('Playlists are not supported here', 'Paste the link of a single video.');
      engineText.textContent = 'Loading playlist…';
      const list = await extractPlaylistWithRetry(ytdlp, url, {
        isCancelled: () => token.canceled,
        onRetry: (attempt, retries) => {
          engineText.textContent = `Bot check. Retrying (${attempt} of ${retries})…`;
          appendLog('app', `YouTube bot check (playlist); retry ${attempt}/${retries}`);
        },
      });
      if (token.canceled) return false;
      if (list.entries.length === 0) {
        throw new UserError('Empty playlist', 'This playlist has no downloadable videos (it may be private or empty).');
      }
      appendLog('app', `Playlist: ${list.entries.length} entries`);
      renderPlaylist(list);
      populatePlaylistOptions(auto);
      phase = 'ready';
      return true;
    }

    engineText.textContent = 'Fetching video info…';

    const info = await extractInfoWithRetry(ytdlp, url, {
      isCancelled: () => token.canceled,
      useClientFallback: true,
      retries: getBackendMaxWorkers() > 0 ? 1 : undefined,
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
    copySource = pickAudioCopySource(info);
    appendLog(
      'app',
      `Analyzed: ${options.length} MP4 option(s), audio source: ${audioSource?.format.format_id ?? 'none'}, copy source: ${copySource?.format.format_id ?? 'none'}`,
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
    confirmTitle.textContent = 'Large file';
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

interface ItemOutput {
  data: Uint8Array;
  embedCover: CoverImage | null;
}

/** Downloads the parts of one plan and updates the Download bar. */
async function downloadParts(
  ytdlp: YtDlp,
  info: YtInfo,
  plan: DownloadPlan,
  token: RunToken,
  prefix = '',
): Promise<BrowserFile[]> {
  token.phase = 'download';
  phase = 'downloading';
  refreshControls();

  let totalDownloaded = 0;
  const totalParts = plan.formatIds.length;
  const parts: BrowserFile[] = [];
  for (let index = 0; index < totalParts; index++) {
    if (token.canceled) throw new CancelledError();
    const partLabel = plan.kind === 'video' && plan.needsConversion ? (index === 0 ? 'video' : 'audio') : '';
    if (index > 0) {
      downloadDetail.textContent = `${prefix}Part ${index + 1}/${totalParts}${partLabel ? ` (${partLabel})` : ''}…`;
    }

    const file = await downloadFormat(ytdlp, info, plan.formatIds[index]!, {
      isCancelled: () => token.canceled,
      // Backend asks the server to extract/encode the audio itself.
      audioOnly: plan.copyOnly === true && plan.extractAudio === true,
      mp3Bitrate: plan.kind === 'audio' && !plan.copyOnly ? (plan.mp3Bitrate ?? 192) : undefined,
      onRetry: (attempt, retries) => {
        appendLog('app', `Download refused (403/bot check); retrying with a fresh extraction (${attempt}/${retries})`);
        downloadDetail.textContent = `${prefix}Retrying with a fresh extraction (${attempt}/${retries})…`;
        postEmbedProgress('download', null);
      },
      onProgress: (event) => {
        if (token.canceled) return;
        if (event.type !== 'download') return;
        if (event.status === 'finished') {
          totalDownloaded += event.downloadedBytes ?? 0;
          return;
        }
        if (event.status === 'downloading') onDownloadProgress(event, index, totalParts, plan, prefix);
      },
    });
    parts.push(file);
  }
  if (token.canceled) throw new CancelledError();

  setBar(downloadBar, downloadFill, 1, 'done');
  downloadPercent.textContent = '100%';
  downloadDetail.textContent = `${prefix}Downloaded${totalDownloaded > 0 ? ` · ${formatBytes(totalDownloaded)}` : ''}`;
  progressAnnounce.textContent = 'Download finished. Starting conversion.';
  return parts;
}

/** Converts (or copies) the downloaded parts and updates the Convert bar. */
async function convertParts(
  info: YtInfo,
  plan: DownloadPlan,
  parts: BrowserFile[],
  token: RunToken,
  prefix = '',
): Promise<ItemOutput> {
  token.phase = 'convert';
  phase = 'converting';
  refreshControls();
  if (token.canceled) throw new CancelledError();

  let output: Uint8Array;
  let embedCover: CoverImage | null = null;

  // Original audio copy mode: no MP3 encoding. Audio-only streams are copied
  // directly (no ffmpeg at all); a muxed MP4 only has its AAC track extracted
  // with -c:a copy (still no re-encode, under a second). In Go backend mode
  // the server already does that extraction, so the browser receives a ready
  // .m4a and skips its own ffmpeg.wasm step.
  if (plan.copyOnly) {
    const first = parts[0]!;
    const alreadyM4a = /\.m4a$/i.test(first.name) || first.mimeType === 'audio/mp4';
    if (plan.extractAudio && !alreadyM4a) {
      const inputName = `input.${extOf(first.name, 'mp4')}`;
      const label = `${prefix}${plan.conversionLabel}`;
      beginConversion(label);
      const startedAt = performance.now();
      output = await converter.run({
        inputs: [{ name: inputName, data: first.data }],
        args: extractAudioArgs(inputName, 'output.m4a'),
        outputName: 'output.m4a',
        durationSeconds: info.duration ?? null,
        onProgress: (progress) => onConversionProgress(progress, label),
      });
      finishConversion(`${prefix}Audio extracted`, startedAt);
    } else {
      output = first.data;
      setBar(convertBar, convertFill, 1, 'skipped');
      convertPercent.textContent = '—';
      convertDetail.textContent = `${prefix}${
        plan.extractAudio ? 'Original audio extracted without re-encoding (server).' : `${plan.conversionLabel}.`
      }`;
      progressAnnounce.textContent = 'No conversion needed. File ready.';
      postEmbedProgress('convert', 1);
    }
    return { data: output, embedCover };
  }

  const conversionLabel = `${prefix}${plan.conversionLabel}`;

  if (plan.kind === 'video') {
    if (plan.needsConversion) {
      const video = parts[0]!;
      const audio = parts[1]!;
      const videoName = `video.${extOf(video.name, 'mp4')}`;
      const audioName = `audio.${extOf(audio.name, 'm4a')}`;
      beginConversion(conversionLabel);
      const startedAt = performance.now();
      output = await converter.run({
        inputs: [
          { name: videoName, data: video.data },
          { name: audioName, data: audio.data },
        ],
        args: muxArgs(videoName, audioName, 'output.mp4'),
        outputName: 'output.mp4',
        durationSeconds: info.duration ?? null,
        onProgress: (progress) => onConversionProgress(progress, conversionLabel),
      });
      finishConversion(`${prefix}Merged`, startedAt);
    } else {
      output = parts[0]!.data;
      setBar(convertBar, convertFill, 1, 'skipped');
      convertPercent.textContent = '—';
      convertDetail.textContent = `${prefix}No conversion needed: MP4 already has audio.`;
      progressAnnounce.textContent = 'No conversion needed. File ready.';
      postEmbedProgress('convert', 1);
    }
  } else {
    const audio = parts[0]!;
    const kbps = plan.mp3Bitrate ?? 192;
    // Go backend jobs already return a finished MP3 (yt-dlp -x with native
    // ffmpeg, tags and cover): nothing for ffmpeg.wasm to do here.
    const alreadyMp3 = /\.mp3$/i.test(audio.name) || audio.mimeType === 'audio/mpeg';
    if (alreadyMp3) {
      output = audio.data;
      setBar(convertBar, convertFill, 1, 'done');
      convertPercent.textContent = '100%';
      convertDetail.textContent = `${prefix}MP3 ${kbps} kbps encoded on the server.`;
      progressAnnounce.textContent = 'Conversion finished. File ready.';
      postEmbedProgress('convert', 1);
      return { data: output, embedCover };
    }
    const inputName = `audio.${extOf(audio.name, 'm4a')}`;
    beginConversion(conversionLabel);

    // Optional MP3 metadata: ID3 title/artist + the video thumbnail as cover art.
    let cover: CoverImage | null = null;
    if (plan.embedMetadata) {
      cover = await fetchCover(info);
      if (token.canceled) throw new CancelledError();
      if (!cover) appendLog('app', 'Thumbnail unavailable; writing tags without cover.');
    }
    // ffmpeg takes ownership of the cover buffer; keep a copy for the embed reply.
    embedCover = cover && embedPeer ? { name: cover.name, data: cover.data.slice() } : null;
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
      onProgress: (progress) => onConversionProgress(progress, conversionLabel),
    });
    finishConversion(`${prefix}MP3 ${kbps} kbps`, startedAt);
  }

  return { data: output, embedCover };
}

async function startDownload(): Promise<void> {
  if (busy) return;
  if (playlist) {
    await startPlaylistDownload();
    return;
  }
  if (!currentInfo || !currentPlan) return;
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
  clearPlaylistResults();
  progressCard.hidden = false;
  resetProgress();
  progressCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const token: RunToken = { canceled: false, phase: 'download' };
  currentRun = token;
  phase = 'downloading';
  setBusy(true);

  try {
    // Usually the runtime is already loaded. After a canceled download it is
    // recreated here (fast, since the assets are in the browser cache).
    const ytdlp = await runtime.get(config, cookiesText);
    if (token.canceled) throw new CancelledError();
    const parts = await downloadParts(ytdlp, info, plan, token);
    if (token.canceled) throw new CancelledError();
    const result = await convertParts(info, plan, parts, token);
    if (token.canceled) throw new CancelledError();
    phase = 'ready';
    if (embedPeer) sendEmbedResult(result.data, plan, info, result.embedCover);
    else presentResult(result.data, plan);
  } catch (error) {
    if (token.canceled || error instanceof CancelledError) return;
    phase = 'ready';
    if (token.phase === 'convert') {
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

function confirmPlaylistDownload(options: {
  count: number;
  kind: Kind;
  kbps: Mp3Bitrate;
  videoLabel: string;
  totalDuration: number;
  allDurations: boolean;
  estimatedBytes: number | null;
  parallelWorkers?: number;
}): Promise<boolean> {
  return new Promise((resolve) => {
    confirmTitle.textContent = 'Download playlist';
    const { count, kind, kbps, videoLabel, totalDuration, allDurations, estimatedBytes } = options;
    const formatLabel =
      kind === 'audio' ? `MP3 ${kbps} kbps` : kind === 'copy' ? 'original audio, no conversion' : `MP4 · ${videoLabel}`;
    const items = [`${count} video${count === 1 ? '' : 's'} · ${formatLabel}`];
    if (allDurations && totalDuration > 0) items.push(`Total duration: ${formatDuration(totalDuration)}`);
    if (estimatedBytes !== null) items.push(`Estimated output: ~${formatBytes(estimatedBytes)}`);
    if (options.parallelWorkers && options.parallelWorkers > 1) {
      const backend = getBackendMaxWorkers() > 0;
      items.push(
        backend
          ? `Parallel mode: ${options.parallelWorkers} Go backend workers (native yt-dlp processes, low RAM).`
          : `Parallel mode: ${options.parallelWorkers} browser Workers fetch different videos at once (uses more memory and CPU).`,
      );
      confirmDetail.textContent = backend
        ? 'Each video is downloaded and converted separately by the Go backend; the files are bundled into a single .zip at the end. ' +
          'Server-side jobs avoid loading multiple Pyodide instances in this tab.'
        : 'Each video is downloaded and converted separately with its own yt-dlp Worker; the files are bundled into a single .zip at the end. ' +
          'Parallel Workers use more memory than the normal flow.';
    } else {
      confirmDetail.textContent =
        'Each video is downloaded and converted separately; the next download starts while the current one converts. ' +
        'When the playlist finishes, the files are bundled into a single .zip (no extra compression); failed items are listed at the end.';
    }
    items.push('Files are processed in this tab and packed into one .zip at the end; keep it open.');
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

interface FetchedItem {
  index: number;
  item: PlaylistItemState;
  info?: YtInfo;
  plan?: DownloadPlan;
  parts?: BrowserFile[];
  error?: unknown;
}

async function startPlaylistDownload(): Promise<void> {
  if (busy || !playlist) return;
  const config = currentProxy();
  if (!config) return;
  const selected = selectedPlaylistItems();
  if (selected.length === 0) return;

  const kind = activeKind;
  const kbps = selectedBitrate();
  const videoTarget = qualitySelect.value || null;
  const videoLabel =
    PLAYLIST_MP4_TARGETS.find(([value]) => value === qualitySelect.value)?.[1] ?? PLAYLIST_MP4_TARGETS[0]![1];
  const allDurations = selected.every((item) => item.duration !== null);
  const totalDuration = selected.reduce((sum, item) => sum + (item.duration ?? 0), 0);
  const estimatedBytes =
    kind === 'audio' && allDurations && totalDuration > 0 ? Math.round((kbps * 1000 * totalDuration) / 8) : null;
  // Parallel playlist: the native Go backend runs many server-side yt-dlp +
  // ffmpeg jobs at once for every mode (MP3, MP4 and M4A). In browser-only
  // Pyodide mode the pool stays limited to M4A copy (2-4 lightweight Workers).
  const backendWorkers = getBackendMaxWorkers();
  const poolEligible = (kind === 'copy' && selected.length >= 4) || (backendWorkers > 0 && selected.length >= 2);
  const poolSize = poolEligible
    ? backendWorkers > 0
      ? Math.max(1, Math.min(selected.length, selectedWorkers()))
      : computePlaylistPoolSize(selected.length)
    : 1;

  const confirmed = await confirmPlaylistDownload({
    count: selected.length,
    kind,
    kbps,
    videoLabel,
    totalDuration,
    allDurations,
    estimatedBytes,
    parallelWorkers: poolSize > 1 ? poolSize : undefined,
  });
  if (!confirmed || busy) return;

  lastRunSettings = { kind, kbps, videoTarget };
  lastFailedItems = [];

  if (poolSize > 1) {
    const ran = await startParallelPlaylist(selected, poolSize, config, kind, kbps, videoTarget);
    if (ran) return;
    appendLog('app', 'Parallel workers unavailable; using the sequential playlist flow.');
  }

  clearError();
  hideCanceled();
  clearResult();
  clearPlaylistResults();
  progressCard.hidden = false;
  resetProgress();
  playlistStep.hidden = false;
  setBar(playlistBar, playlistFill, 0, 'running');
  playlistPercent.textContent = '0%';
  playlistDetail.textContent = `0 of ${selected.length}`;
  progressCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const token: RunToken = { canceled: false, phase: 'download' };
  currentRun = token;
  phase = 'downloading';
  setBusy(true);

  const done: Array<{ name: string; blob: Blob }> = [];
  const failed: Array<{ title: string; error: string }> = [];
  const doneIdx = new Set<number>();
  let completed = 0;

  const prefixFor = (index: number): string =>
    `Item ${index + 1} of ${selected.length} · ${selected[index]!.title} — `;

  try {
    const ytdlp = await runtime.get(config, cookiesText);
    if (token.canceled) throw new CancelledError();

    // Extracts info and downloads the parts of one playlist item. Never throws:
    // errors are returned so the pipeline never leaves an unhandled rejection.
    const fetchItemParts = async (index: number): Promise<FetchedItem> => {
      const item = selected[index]!;
      const prefix = prefixFor(index);
      try {
        if (token.canceled) throw new CancelledError();
        downloadPercent.textContent = '';
        setBar(downloadBar, downloadFill, null, 'running');
        downloadDetail.textContent = `${prefix}Loading video info…`;

        let info: YtInfo;
        try {
          info = await extractInfoWithRetry(ytdlp, item.url, {
            isCancelled: () => token.canceled,
            useClientFallback: true,
            retries: getBackendMaxWorkers() > 0 ? 1 : undefined,
            onRetry: (attempt, retries) => {
              downloadDetail.textContent = `${prefix}Bot check. Retrying (${attempt} of ${retries})…`;
              appendLog('app', `YouTube bot check (playlist item ${index + 1}); retry ${attempt}/${retries}`);
            },
          });
        } catch (error) {
          return { index, item, error };
        }
        if (token.canceled) throw new CancelledError();

        let plan: DownloadPlan | null = null;
        if (kind === 'video') {
          const options = pickMp4Options(info);
          const option = options[mp4IndexFor(options, videoTarget)];
          if (option) plan = buildMp4Plan(info, option);
        } else if (kind === 'copy') {
          const source = pickAudioCopySource(info);
          if (source) plan = buildCopyAudioPlan(info, source);
        } else {
          const source = pickMp3Source(info);
          if (source) plan = buildMp3Plan(info, source, kbps, metadataCheck.checked);
        }
        if (!plan) {
          return {
            index,
            item,
            error: new UserError('Format unavailable', 'No downloadable format for this video.'),
          };
        }

        const parts = await downloadParts(ytdlp, info, plan, token, prefix);
        return { index, item, info, plan, parts };
      } catch (error) {
        return { index, item, error };
      }
    };

    // Pipeline: while item i is converted by ffmpeg, item i+1 is already being
    // extracted and downloaded by yt-dlp (separate Web Workers).
    let pendingFetch: Promise<FetchedItem> | null = fetchItemParts(0);
    for (let index = 0; index < selected.length; index++) {
      const fetched = await pendingFetch!;
      pendingFetch = null;
      if (token.canceled) throw new CancelledError();

      if (fetched.error) {
        if (fetched.error instanceof CancelledError) throw fetched.error;
        // A bot check / 429 is an IP or cookies problem: stop the whole playlist.
        if (isTransientBotCheck(fetched.error)) throw fetched.error;
        const errorInfo = explainError(fetched.error, { proxyUrl: config.url });
        failed.push({ title: fetched.item.title, error: errorInfo.title });
        appendLog('app', `Playlist item ${index + 1} failed: ${errorInfo.title}`);
        completed++;
        setBar(playlistBar, playlistFill, completed / selected.length, 'running');
        playlistPercent.textContent = formatPercent(completed / selected.length);
        playlistDetail.textContent = `Item ${index + 1} of ${selected.length} failed · ${fetched.item.title}`;
        if (index + 1 < selected.length) pendingFetch = fetchItemParts(index + 1);
        continue;
      }

      // Start the next item's extraction/download before converting this one.
      if (index + 1 < selected.length) pendingFetch = fetchItemParts(index + 1);
      playlistDetail.textContent = `Item ${index + 1} of ${selected.length} · ${fetched.item.title}`;
      const prefix = prefixFor(index);

      try {
        const result = await convertParts(fetched.info!, fetched.plan!, fetched.parts!, token, prefix);
        if (token.canceled) throw new CancelledError();
        const plan = fetched.plan!;
        const blob = new Blob([result.data as BlobPart], { type: plan.mimeType });
        const entry = { name: plan.fileName, url: URL.createObjectURL(blob) };
        playlistResultUrls.push(entry);
        // Each file gets its own Save link; the whole set is zipped once at the end.
        addPlaylistResultRow(entry);
        done.push({ name: plan.fileName, blob });
        doneIdx.add(index);
        appendLog('app', `Playlist item ${index + 1} done: ${plan.fileName}`);
      } catch (error) {
        if (token.canceled || error instanceof CancelledError) throw new CancelledError();
        const errorInfo = explainError(error, { proxyUrl: config.url });
        failed.push({ title: fetched.item.title, error: errorInfo.title });
        appendLog('app', `Playlist item ${index + 1} failed: ${errorInfo.title}`);
      }
      completed++;
      setBar(playlistBar, playlistFill, completed / selected.length, 'running');
      playlistPercent.textContent = formatPercent(completed / selected.length);
    }

    if (token.canceled) throw new CancelledError();
    lastFailedItems = selected.filter((_, idx) => !doneIdx.has(idx));
    setBar(playlistBar, playlistFill, 1, 'done');
    playlistPercent.textContent = '100%';
    playlistDetail.textContent = `Packing ${done.length} file${done.length === 1 ? '' : 's'} into .zip…`;
    await buildPlaylistZip(done, playlist?.title ?? 'playlist');
    if (token.canceled) throw new CancelledError();
    playlistDetail.textContent = `Done · ${done.length} file${done.length === 1 ? '' : 's'}${playlistZipUrl ? ' · .zip ready' : ''}${failed.length ? ` · ${failed.length} failed` : ''}`;
    renderPlaylistOutcome(done.length, failed);
    phase = 'ready';
  } catch (error) {
    if (token.canceled || error instanceof CancelledError) return;
    lastFailedItems = selected.filter((_, idx) => !doneIdx.has(idx));
    phase = 'ready';
    renderPlaylistOutcome(done.length, failed);
    showError(explainError(error, { proxyUrl: config.url, hasCookies: Boolean(cookiesText), cookiesRejected }));
  } finally {
    if (currentRun === token) {
      currentRun = null;
      setBusy(false);
    }
  }
}

// ---------------------------------------------------------------------------
// Parallel playlist download

interface PoolWorker {
  id: number;
  li: HTMLLIElement;
  title: HTMLElement;
  pct: HTMLElement;
  bar: HTMLElement;
  fill: HTMLElement;
  detail: HTMLElement;
  processed: number;
  done: number;
  failed: number;
  lastName: string;
}

function createPoolWorkerRow(id: number): PoolWorker {
  const li = document.createElement('li');
  const head = document.createElement('div');
  head.className = 'worker-head';
  const title = document.createElement('span');
  title.className = 'worker-title';
  title.textContent = `W${id}`;
  const pct = document.createElement('span');
  pct.className = 'worker-pct';
  pct.textContent = 'idle';
  head.append(title, pct);
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', `Worker ${id} progress`);
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const fill = document.createElement('span');
  bar.append(fill);
  const detail = document.createElement('p');
  detail.className = 'detail';
  detail.textContent = 'Waiting…';
  li.append(head, bar, detail);
  li.dataset.state = 'pending';
  setBar(bar, fill, null, 'pending');
  return { id, li, title, pct, bar, fill, detail, processed: 0, done: 0, failed: 0, lastName: '' };
}

function updatePoolWorker(
  worker: PoolWorker,
  patch: { title?: string; pct?: string; detail?: string; ratio?: number | null; state?: BarState },
): void {
  if (patch.title !== undefined) worker.title.textContent = patch.title;
  if (patch.pct !== undefined) worker.pct.textContent = patch.pct;
  if (patch.detail !== undefined) worker.detail.textContent = patch.detail;
  if (patch.state !== undefined) {
    worker.li.dataset.state = patch.state;
    setBar(worker.bar, worker.fill, patch.ratio ?? null, patch.state);
  }
}

/** Thrown by a pool item when YouTube asks for a bot check; retried after a cooldown. */
class PoolBotCheckError extends Error {
  constructor(readonly original: unknown) {
    super('bot check');
  }
}

/**
 * Runs a selected playlist across `poolSize` independent queue slots. With
 * the Go backend every slot drives native server jobs, so up to `maxWorkers`
 * items download, convert and finish at the same time (MP3, MP4 and M4A).
 * In browser-only Pyodide mode it is used for M4A copy playlists (each slot
 * has its own Pyodide Worker). Returns false only when the pool could not
 * even start, so the caller can fall back to the sequential pipeline.
 * `cooldownMs` is the shared bot-check cooldown (20 s for Retry failed runs);
 * `zipSuffix` is appended to the zip name (" (retry)").
 */
async function startParallelPlaylist(
  selected: PlaylistItemState[],
  poolSize: number,
  config: ProxyConfig,
  kind: Kind,
  kbps: Mp3Bitrate,
  videoTarget: string | null,
  cooldownMs = 8000,
  zipSuffix = '',
): Promise<boolean> {
  const total = selected.length;
  if (poolSize < 1 || total === 0) return false;
  const embedMetadata = metadataCheck.checked;

  clearError();
  hideCanceled();
  clearResult();
  clearPlaylistResults();
  progressCard.hidden = false;
  resetProgress();
  playlistStep.hidden = false;
  downloadStep.hidden = true;
  convertStep.hidden = true;
  workerList.hidden = false;
  const workers = Array.from({ length: poolSize }, (_, i) => createPoolWorkerRow(i + 1));
  workerList.replaceChildren(...workers.map((worker) => worker.li));
  setBar(playlistBar, playlistFill, 0, 'running');
  playlistPercent.textContent = '0%';
  playlistDetail.textContent = `0 of ${total} · ${poolSize} parallel workers`;
  progressCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const token: RunToken = { canceled: false, phase: 'download' };
  currentRun = token;
  phase = 'downloading';
  setBusy(true);

  // Worker 1 reuses the shared runtime; the others get their own instances.
  // Extras are tracked so Cancel can terminate every worker immediately.
  const extras: YtDlpRuntime[] = [];
  for (let i = 1; i < poolSize; i++) extras.push(new YtDlpRuntime((line) => appendLog('yt-dlp', line)));
  activePoolExtras = extras;
  const runtimes: YtDlpRuntime[] = [runtime, ...extras];

  const abort: { error: unknown | null } = { error: null };
  let ytdlps: YtDlp[];
  try {
    const settled = await Promise.allSettled(runtimes.map((rt) => rt.get(config, cookiesText)));
    if (token.canceled) return true;
    const failedInit = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failedInit) throw failedInit.reason;
    ytdlps = settled.map((result) => (result as PromiseFulfilledResult<YtDlp>).value);
  } catch (error) {
    for (const extra of extras) {
      try {
        extra.terminate();
      } catch {
        /* already stopped */
      }
    }
    if (activePoolExtras === extras) activePoolExtras = [];
    if (currentRun === token) currentRun = null;
    progressCard.hidden = true;
    phase = playlist ? 'ready' : 'idle';
    setBusy(false);
    if (token.canceled) return true;
    appendLog(
      'app',
      `Parallel workers could not start (${error instanceof Error ? error.message : String(error)}); using the sequential flow.`,
    );
    return false;
  }

  const done: Array<{ name: string; blob: Blob }> = [];
  const failed: Array<{ title: string; error: string }> = [];
  const doneIndices = new Set<number>();
  let nextIndex = 0;
  let completed = 0;

  // Bot-check resilience: YouTube rate-limits bursts. A transient bot check no
  // longer aborts the whole playlist; every worker cools down, the item is
  // retried a few times, and only repeated failures on several items in a row
  // stop the run. Anything already finished is still packed into the .zip.
  const backendMode = getBackendMaxWorkers() > 0;
  const BOT_COOLDOWN_MS = cooldownMs;
  const MAX_BOT_RETRIES = 3;
  const MAX_CONSECUTIVE_BOT_FAILS = 3;
  let cooldownUntil = 0;
  let consecutiveBotFails = 0;
  const waitCooldown = async (): Promise<void> => {
    while (!token.canceled && Date.now() < cooldownUntil) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(0, cooldownUntil - Date.now()))));
    }
    if (token.canceled) throw new CancelledError();
  };

  const refreshPlaylistProgress = (): void => {
    const ratio = total > 0 ? completed / total : 1;
    setBar(playlistBar, playlistFill, ratio, completed >= total ? 'done' : 'running');
    playlistPercent.textContent = formatPercent(ratio);
    playlistDetail.textContent = `${completed} of ${total} · ${done.length} ready${failed.length ? ` · ${failed.length} failed` : ''}`;
  };

  const runPoolItem = async (
    worker: PoolWorker,
    ytdlp: YtDlp,
    index: number,
  ): Promise<'done' | 'failed'> => {
    const item = selected[index]!;
    const prefix = `Item ${index + 1}/${total} · `;
    const isStopped = (): boolean => token.canceled || abort.error !== null;
    updatePoolWorker(worker, {
      title: `W${worker.id} · ${item.title}`,
      pct: '…',
      detail: `${prefix}Loading video info…`,
      ratio: null,
      state: 'running',
    });

    try {
      const info = await extractInfoWithRetry(ytdlp, item.url, {
        isCancelled: isStopped,
        useClientFallback: true,
        // The Go backend already walks its own client fallbacks; extra client
        // retries here would just multiply the wait. The pool's cooldown owns retries.
        retries: backendMode ? 1 : undefined,
        onRetry: (attempt, retries) => {
          if (isStopped()) return;
          appendLog('app', `YouTube bot check (item ${index + 1}, worker ${worker.id}); retry ${attempt}/${retries}`);
          updatePoolWorker(worker, {
            detail: `${prefix}Bot check. Retrying (${attempt} of ${retries})…`,
            ratio: null,
            state: 'running',
          });
        },
      });
      if (isStopped()) throw new CancelledError();

      let plan: DownloadPlan | null = null;
      if (kind === 'copy') {
        const source = pickAudioCopySource(info);
        if (source) plan = buildCopyAudioPlan(info, source);
      } else if (kind === 'audio') {
        const source = pickMp3Source(info);
        if (source) plan = buildMp3Plan(info, source, kbps, embedMetadata);
      } else {
        const options = pickMp4Options(info);
        const option = options[mp4IndexFor(options, videoTarget)];
        if (option) plan = buildMp4Plan(info, option);
      }
      if (!plan) throw new UserError('Format unavailable', 'No downloadable format for this video.');
      const chosenPlan = plan;

      const totalParts = chosenPlan.formatIds.length;
      const parts: BrowserFile[] = [];
      const verb =
        kind === 'copy'
          ? 'Downloading original audio'
          : kind === 'audio'
            ? `Downloading audio (MP3 ${kbps} kbps)`
            : 'Downloading video';
      for (let partIndex = 0; partIndex < totalParts; partIndex++) {
        const partLabel =
          totalParts > 1
            ? `Part ${partIndex + 1}/${totalParts}${chosenPlan.kind === 'video' ? (partIndex === 0 ? ' video' : ' audio') : ''} · `
            : '';
        updatePoolWorker(worker, {
          pct: partIndex === 0 ? '…' : `${partIndex}/${totalParts}`,
          detail: `${prefix}${partLabel}${verb}…`,
          ratio: null,
          state: 'running',
        });

        const file = await downloadFormat(ytdlp, info, chosenPlan.formatIds[partIndex]!, {
          isCancelled: isStopped,
          audioOnly: chosenPlan.copyOnly === true && chosenPlan.extractAudio === true,
          mp3Bitrate:
            chosenPlan.kind === 'audio' && !chosenPlan.copyOnly ? (chosenPlan.mp3Bitrate ?? kbps) : undefined,
          onRetry: (attempt, retries) => {
            if (isStopped()) return;
            appendLog(
              'app',
              `Download refused (403/bot check) on item ${index + 1}; retrying with a fresh extraction (${attempt}/${retries})`,
            );
            updatePoolWorker(worker, {
              detail: `${prefix}${partLabel}Retrying with a fresh extraction (${attempt}/${retries})…`,
              ratio: null,
              state: 'running',
            });
          },
          onProgress: (event) => {
            if (isStopped() || event.type !== 'download') return;
            if (event.status !== 'downloading') return;
            const { downloadedBytes, totalBytes, speed, eta } = event;
            const partRatio =
              totalBytes !== null && totalBytes > 0 && downloadedBytes !== null
                ? Math.min(1, Math.max(0, downloadedBytes / totalBytes))
                : null;
            const overall = (partIndex + (partRatio ?? 0)) / totalParts;
            const pieces = [
              `${prefix}${partLabel}Downloaded`,
              totalBytes !== null && downloadedBytes !== null
                ? `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)}`
                : downloadedBytes !== null
                  ? formatBytes(downloadedBytes)
                  : '',
              speed ? `${formatBytes(speed)}/s` : '',
              eta ? `${formatEta(eta)} left` : '',
            ].filter(Boolean);
            updatePoolWorker(worker, {
              pct: partRatio === null ? '…' : formatPercent(overall),
              detail: pieces.join(' · '),
              ratio: partRatio === null ? null : overall,
              state: 'running',
            });
          },
        });
        parts.push(file);
      }
      if (isStopped()) throw new CancelledError();

      updatePoolWorker(worker, {
        pct: '…',
        detail: `${prefix}${
          kind === 'audio' ? 'Encoding MP3' : kind === 'copy' ? 'Extracting audio' : 'Merging MP4'
        }…`,
        ratio: null,
        state: 'running',
      });
      // convertParts finishes instantly for server-ready files (.mp3/.m4a or
      // muxed MP4) and serializes real ffmpeg.wasm work on the shared converter.
      const result = await runConverterExclusive(() => convertParts(info, chosenPlan, parts, token, prefix));
      if (isStopped()) throw new CancelledError();

      const blob = new Blob([result.data as BlobPart], { type: chosenPlan.mimeType });
      const entry = { name: chosenPlan.fileName, url: URL.createObjectURL(blob) };
      playlistResultUrls.push(entry);
      // Each file gets its own Save link; the whole set is zipped once at the end.
      addPlaylistResultRow(entry);
      done.push({ name: chosenPlan.fileName, blob });
      doneIndices.add(index);
      worker.lastName = chosenPlan.fileName;
      appendLog('app', `Playlist item ${index + 1} done (worker ${worker.id}): ${chosenPlan.fileName}`);
      updatePoolWorker(worker, {
        pct: formatPercent(1),
        detail: `${prefix}${chosenPlan.fileName}`,
        ratio: 1,
        state: 'done',
      });
      return 'done';
    } catch (error) {
      if (token.canceled) throw new CancelledError();
      if (isTransientBotCheck(error)) throw new PoolBotCheckError(error);
      if (abort.error !== null || error instanceof CancelledError) throw new CancelledError();
      const errorInfo = explainError(error, { proxyUrl: config.url });
      failed.push({ title: item.title, error: errorInfo.title });
      appendLog('app', `Playlist item ${index + 1} failed: ${errorInfo.title}`);
      updatePoolWorker(worker, {
        pct: 'failed',
        detail: `${prefix}${errorInfo.title}`,
        ratio: null,
        state: 'error',
      });
      return 'failed';
    }
  };

  const runPoolWorker = async (worker: PoolWorker, ytdlp: YtDlp, rt: YtDlpRuntime): Promise<void> => {
    while (!token.canceled && abort.error === null) {
      if (Date.now() < cooldownUntil) {
        try {
          await waitCooldown();
        } catch {
          break;
        }
      }
      if (token.canceled || abort.error !== null) break;
      const index = nextIndex++;
      if (index >= total) break;
      const item = selected[index]!;
      let outcome: 'done' | 'failed' | null = null;
      let botTries = 0;
      while (outcome === null && !token.canceled && abort.error === null) {
        try {
          outcome = await runPoolItem(worker, ytdlp, index);
        } catch (error) {
          if (error instanceof PoolBotCheckError) {
            botTries++;
            if (botTries > MAX_BOT_RETRIES) {
              consecutiveBotFails++;
              appendLog(
                'app',
                `Playlist item ${index + 1}: bot check persisted after ${MAX_BOT_RETRIES} cooldown retries`,
              );
              failed.push({ title: item.title, error: 'Bot check / rate limit' });
              updatePoolWorker(worker, {
                pct: 'failed',
                detail: `Item ${index + 1}/${total} · Bot check — skipped after ${MAX_BOT_RETRIES} retries`,
                ratio: null,
                state: 'error',
              });
              outcome = 'failed';
              if (consecutiveBotFails >= MAX_CONSECUTIVE_BOT_FAILS && abort.error === null) {
                abort.error = error.original ?? error;
                appendLog(
                  'app',
                  `Bot check persisted on ${consecutiveBotFails} items in a row; stopping the remaining workers.`,
                );
                for (const other of runtimes) {
                  if (other === rt) continue;
                  try {
                    other.terminate();
                  } catch {
                    /* already stopped */
                  }
                }
              }
              break;
            }
            cooldownUntil = Math.max(cooldownUntil, Date.now() + BOT_COOLDOWN_MS);
            appendLog(
              'app',
              `Playlist item ${index + 1}: bot check; cooling down ${BOT_COOLDOWN_MS / 1000}s before retry ${botTries}/${MAX_BOT_RETRIES}`,
            );
            updatePoolWorker(worker, {
              pct: 'wait',
              detail: `Item ${index + 1}/${total} · Bot check — cooling down, retry ${botTries}/${MAX_BOT_RETRIES}…`,
              ratio: null,
              state: 'running',
            });
            try {
              await waitCooldown();
            } catch {
              break;
            }
            continue;
          }
          // Canceled or aborted elsewhere: stop this worker quietly.
          break;
        }
      }
      if (outcome === null) break;
      if (outcome === 'done') consecutiveBotFails = 0;
      worker.processed++;
      if (outcome === 'done') worker.done++;
      else worker.failed++;
      completed++;
      refreshPlaylistProgress();
    }
    if (token.canceled) return;
    const rowState = worker.li.dataset.state;
    if (abort.error !== null) {
      if (rowState !== 'done' && rowState !== 'error') {
        updatePoolWorker(worker, {
          title: `W${worker.id} · stopped`,
          pct: '—',
          detail: 'Stopped after bot check / rate limit.',
          ratio: null,
          state: 'skipped',
        });
      }
      return;
    }
    if (worker.processed === 0) {
      updatePoolWorker(worker, {
        title: `W${worker.id} · idle`,
        pct: '—',
        detail: 'No items left for this worker.',
        ratio: null,
        state: 'pending',
      });
    } else {
      updatePoolWorker(worker, {
        title: `W${worker.id} · ${worker.done}/${worker.processed} done`,
        pct: worker.failed > 0 ? `${worker.failed} failed` : '100%',
        detail: worker.lastName ? `Last: ${worker.lastName}` : '',
        ratio: 1,
        state: worker.done > 0 ? 'done' : 'error',
      });
    }
  };

  try {
    // Workers never throw: runPoolWorker catches per-item cancel/abort, so
    // allSettled always resolves once every worker has stopped.
    await Promise.allSettled(workers.map((worker, index) => runPoolWorker(worker, ytdlps[index]!, runtimes[index]!)));
    if (token.canceled) return true;

    const abortedError = abort.error;
    lastFailedItems = selected.filter((_, idx) => !doneIndices.has(idx));
    if (done.length > 0) {
      // Package whatever finished, even if a bot check stopped the rest.
      const ratio = total > 0 ? completed / total : 0;
      setBar(playlistBar, playlistFill, ratio, abortedError !== null ? 'error' : 'running');
      playlistPercent.textContent = formatPercent(ratio);
      playlistDetail.textContent = `Packing ${done.length} file${done.length === 1 ? '' : 's'} into .zip…`;
      await buildPlaylistZip(done, playlist?.title ?? 'playlist', zipSuffix);
      if (token.canceled) throw new CancelledError();
    }

    if (abortedError !== null) {
      const processedCount = done.length + failed.length;
      const skipped = Math.max(0, total - processedCount);
      const ratio = total > 0 ? processedCount / total : 0;
      setBar(playlistBar, playlistFill, ratio, 'error');
      playlistPercent.textContent = formatPercent(ratio);
      playlistDetail.textContent = `Stopped · ${done.length} ready${failed.length ? ` · ${failed.length} failed` : ''}${skipped ? ` · ${skipped} not downloaded` : ''}${playlistZipUrl ? ' · .zip ready' : ''}`;
      renderPlaylistOutcome(done.length, failed);
      phase = 'ready';
      showError(explainError(abortedError, { proxyUrl: config.url, hasCookies: Boolean(cookiesText), cookiesRejected }));
      return true;
    }

    completed = total;
    refreshPlaylistProgress();
    setBar(playlistBar, playlistFill, 1, 'done');
    playlistPercent.textContent = '100%';
    playlistDetail.textContent = `Done · ${done.length} file${done.length === 1 ? '' : 's'}${playlistZipUrl ? ' · .zip ready' : ''}${failed.length ? ` · ${failed.length} failed` : ''}`;
    renderPlaylistOutcome(done.length, failed);
    phase = 'ready';
  } catch (error) {
    if (token.canceled || error instanceof CancelledError) return true;
    phase = 'ready';
    renderPlaylistOutcome(done.length, failed);
    showError(explainError(error, { proxyUrl: config.url, hasCookies: Boolean(cookiesText), cookiesRejected }));
  } finally {
    for (const extra of extras) {
      try {
        extra.terminate();
      } catch {
        /* already stopped */
      }
    }
    if (activePoolExtras === extras) activePoolExtras = [];
    if (currentRun === token) {
      currentRun = null;
      setBusy(false);
    }
  }
  return true;
}

/**
 * Re-runs only the items that failed (or were skipped) in the last playlist
 * run, using the same mode/settings, with a longer bot-check cooldown (20 s)
 * and the currently selected worker count. Produces a separate
 * "<playlist> (retry).zip"; the first zip is untouched.
 */
async function retryFailedPlaylist(): Promise<void> {
  if (busy) return;
  const items = lastFailedItems.slice();
  const settings = lastRunSettings;
  if (items.length === 0 || !settings) return;
  const config = currentProxy();
  if (!config) return;

  const backendWorkers = getBackendMaxWorkers();
  const poolSize =
    backendWorkers > 0
      ? Math.max(1, Math.min(items.length, selectedWorkers()))
      : Math.max(1, Math.min(items.length, computePlaylistPoolSize(items.length)));

  const allDurations = items.every((item) => item.duration !== null);
  const totalDuration = items.reduce((sum, item) => sum + (item.duration ?? 0), 0);
  const estimatedBytes =
    settings.kind === 'audio' && allDurations && totalDuration > 0
      ? Math.round((settings.kbps * 1000 * totalDuration) / 8)
      : null;
  const videoLabel =
    PLAYLIST_MP4_TARGETS.find(([value]) => value === settings.videoTarget)?.[1] ?? PLAYLIST_MP4_TARGETS[0]![1];

  const confirmed = await confirmPlaylistDownload({
    count: items.length,
    kind: settings.kind,
    kbps: settings.kbps,
    videoLabel,
    totalDuration,
    allDurations,
    estimatedBytes,
    parallelWorkers: poolSize > 1 ? poolSize : undefined,
  });
  if (!confirmed || busy) return;

  clearError();
  hideCanceled();
  lastRunSettings = settings;
  appendLog('app', `Retrying ${items.length} failed item${items.length === 1 ? '' : 's'} (20 s bot-check cooldown)`);
  const ran = await startParallelPlaylist(
    items,
    poolSize,
    config,
    settings.kind,
    settings.kbps,
    settings.videoTarget,
    20000,
    ' (retry)',
  );
  if (!ran) {
    showError({
      title: 'Could not start the retry',
      detail: 'Reload the page or analyze the playlist again and try once more.',
    });
  }
}

playlistRetryFailedBtn.addEventListener('click', () => {
  void retryFailedPlaylist();
});

// ---------------------------------------------------------------------------
// Cancel

function cancelRun(): void {
  const token = currentRun;
  if (!token) return;
  token.canceled = true;
  currentRun = null;
  embedPeer = null;

  // terminate() is the only way to stop in-flight work. With the pipeline a
  // download and a conversion can run at once, so stop both workers; the
  // parallel M4A pool adds extra yt-dlp workers that must stop too.
  runtime.terminate();
  converter.terminate();
  for (const extra of activePoolExtras) {
    try {
      extra.terminate();
    } catch {
      /* already stopped */
    }
  }
  activePoolExtras = [];

  engineStatus.hidden = true;
  progressCard.hidden = true;
  canceledBox.hidden = false;
  phase = currentInfo || playlist ? 'ready' : 'idle';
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

const tabList: Array<{ tab: HTMLButtonElement; kind: Kind }> = [
  { tab: tabVideo, kind: 'video' },
  { tab: tabAudio, kind: 'audio' },
  { tab: tabCopy, kind: 'copy' },
];
for (const [tabIndex, entry] of tabList.entries()) {
  entry.tab.addEventListener('click', () => selectKind(entry.kind));
  entry.tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabList.length - 1
          : (tabIndex + (event.key === 'ArrowRight' ? 1 : tabList.length - 1)) % tabList.length;
    const target = tabList[next]!;
    if (target.tab.disabled) return;
    selectKind(target.kind);
    target.tab.focus();
  });
}

playlistList.addEventListener('change', (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.type !== 'checkbox') return;
  const index = Number(input.dataset.index);
  if (Number.isInteger(index)) updatePlaylistSelection(index, input.checked);
});
playlistAllBtn.addEventListener('click', () => setAllPlaylistItems(true));
playlistNoneBtn.addEventListener('click', () => setAllPlaylistItems(false));
playlistSaveAllBtn.addEventListener('click', () => {
  if (playlistZipUrl) {
    triggerSave(playlistZipUrl, playlistZipName);
    return;
  }
  // No .zip (e.g. canceled or zip failed): save the finished files instead.
  for (const entry of playlistResultUrls) triggerSave(entry.url, entry.name);
});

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
  proxyConfig = defaultProxyConfig();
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
