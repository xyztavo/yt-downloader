// Escolha de formatos a partir do dicionário de informações do yt-dlp.
// Módulo puro (sem DOM, sem yt-dlp) para poder ser testado com dados reais.
//
// Política do MP4: nunca recodificar. Por isso só entram formatos que o
// ffmpeg.wasm consegue remuxar para MP4 com "-c copy":
//   - vídeo H.264/AV1/VP9 em container mp4, baixado direto por https;
//   - áudio AAC em m4a (para juntar ao vídeo) ou vídeo progressivo MP4 que já
//     contém vídeo + áudio.
// Formatos HLS (m3u8_native) ficam de fora: não têm tamanho confiável e o
// download em pedaços é bem mais lento no navegador.
// Quando o mesmo height tem H.264 e AV1, H.264 é preferido.

import type { Mp4Option, Mp3Source, VideoCodecFamily, YtFormat, YtInfo } from './types';

const AUDIO_EXTENSIONS = new Set(['m4a', 'mp3', 'ogg', 'oga', 'opus', 'aac', 'wav', 'flac']);
const VIDEO_MP4_EXTENSIONS = new Set(['mp4']);

function hasCodec(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.toLowerCase() !== 'none';
}

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Só downloads diretos por https; exclui HLS/DASH em pedaços e storyboards. */
export function isDirectDownload(format: YtFormat): boolean {
  if (format.protocol && format.protocol !== 'https' && format.protocol !== 'http') return false;
  if (/storyboard/i.test(format.format_note ?? '')) return false;
  if ((format.ext ?? '').toLowerCase() === 'mhtml') return false;
  return true;
}

export function isVideoOnly(format: YtFormat): boolean {
  return isDirectDownload(format) && hasCodec(format.vcodec) && !hasCodec(format.acodec) && positive(format.height) !== null;
}

export function isProgressive(format: YtFormat): boolean {
  return isDirectDownload(format) && hasCodec(format.vcodec) && hasCodec(format.acodec) && positive(format.height) !== null;
}

/**
 * Faixa só de áudio. Alguns formatos do YouTube (ex.: 773) vêm com ext m4a e
 * sem os campos vcodec/acodec; nesse caso o container manda.
 */
export function isAudioOnly(format: YtFormat): boolean {
  if (!isDirectDownload(format)) return false;
  if (positive(format.height) !== null) return false;
  if (hasCodec(format.vcodec)) return false;
  if (hasCodec(format.acodec)) return true;
  return AUDIO_EXTENSIONS.has((format.ext ?? '').toLowerCase());
}

function isAacM4a(format: YtFormat): boolean {
  if (!isAudioOnly(format)) return false;
  if ((format.ext ?? '').toLowerCase() !== 'm4a') return false;
  // Sem codec declarado + container m4a é tratado como AAC.
  return !hasCodec(format.acodec) || /^mp4a/i.test(format.acodec);
}

/** Bitrate aproximado em kbps, usado só para ordenar e estimar tamanho. */
export function formatBitrateKbps(format: YtFormat): number | null {
  return positive(format.abr) ?? positive(format.tbr);
}

/** Tamanho em bytes: filesize, filesize_approx ou bitrate × duração. */
export function estimateFormatBytes(format: YtFormat, durationSeconds: number | null | undefined): number | null {
  const exact = positive(format.filesize) ?? positive(format.filesize_approx);
  if (exact) return Math.round(exact);
  const duration = positive(durationSeconds);
  const kbps = formatBitrateKbps(format);
  if (duration && kbps) return Math.round((kbps * 1000 * duration) / 8);
  return null;
}

export function videoCodecFamily(vcodec: string | null | undefined): VideoCodecFamily {
  const codec = (vcodec ?? '').toLowerCase();
  if (codec.startsWith('avc1') || codec.startsWith('h264')) return 'h264';
  if (codec.startsWith('av01') || codec.startsWith('av1')) return 'av1';
  return 'other';
}

export function videoCodecLabel(vcodec: string | null | undefined): string {
  const family = videoCodecFamily(vcodec);
  if (family === 'h264') return 'H.264';
  if (family === 'av1') return 'AV1';
  const codec = (vcodec ?? '').toLowerCase();
  if (codec.startsWith('vp09') || codec.startsWith('vp9')) return 'VP9';
  return (vcodec ?? 'outro').split('.')[0].toUpperCase();
}

export function audioCodecLabel(format: YtFormat | null | undefined): string {
  if (!format) return 'AAC';
  const codec = (format.acodec ?? '').toLowerCase();
  if (!codec || codec === 'none') {
    return (format.ext ?? '').toLowerCase() === 'm4a' ? 'AAC' : 'audio';
  }
  if (codec.startsWith('mp4a')) return 'AAC';
  if (codec.startsWith('opus')) return 'Opus';
  if (codec.startsWith('vorbis')) return 'Vorbis';
  if (codec.startsWith('ec-3')) return 'E-AC-3';
  if (codec.startsWith('ac-3')) return 'AC-3';
  if (codec.startsWith('mp3')) return 'MP3';
  return codec.split('.')[0].toUpperCase();
}

function qualityLabel(height: number, fps: number | null): string {
  const rounded = fps ? Math.round(fps) : null;
  return `${height}p${rounded && rounded >= 48 ? rounded : ''}`;
}

interface Candidate {
  video: YtFormat;
  audio: YtFormat | null;
  family: VideoCodecFamily;
  height: number;
  fps: number | null;
  kindRank: number;
  videoKbps: number;
  audioKbps: number;
  estimatedBytes: number | null;
}

function audioRank(format: YtFormat): number {
  // Desempate: AAC explícito > m4a sem codec; estéreo > multicanal.
  let score = hasCodec(format.acodec) ? 2 : 1;
  if ((format.audio_channels ?? 2) <= 2) score += 0.5;
  return score;
}

function bestAacAudio(formats: YtFormat[]): YtFormat | null {
  const candidates = formats.filter(isAacM4a);
  candidates.sort(
    (a, b) =>
      (formatBitrateKbps(b) ?? 0) - (formatBitrateKbps(a) ?? 0) ||
      audioRank(b) - audioRank(a) ||
      a.format_id.localeCompare(b.format_id),
  );
  return candidates[0] ?? null;
}

function betterCandidate(a: Candidate, b: Candidate): Candidate {
  const familyRank = (family: VideoCodecFamily) => (family === 'h264' ? 3 : family === 'av1' ? 2 : 1);
  if (familyRank(a.family) !== familyRank(b.family)) return familyRank(a.family) > familyRank(b.family) ? a : b;
  if (a.kindRank !== b.kindRank) return a.kindRank > b.kindRank ? a : b;
  if (a.videoKbps !== b.videoKbps) return a.videoKbps > b.videoKbps ? a : b;
  if (a.audioKbps !== b.audioKbps) return a.audioKbps > b.audioKbps ? a : b;
  if ((a.fps ?? 0) !== (b.fps ?? 0)) return (a.fps ?? 0) > (b.fps ?? 0) ? a : b;
  return a.video.format_id.localeCompare(b.video.format_id) <= 0 ? a : b;
}

/**
 * Lista as qualidades de MP4 disponíveis, da maior para a menor.
 * Uma opção por altura; dentro de cada altura, H.264 + AAC é preferido.
 */
export function pickMp4Options(info: Pick<YtInfo, 'formats' | 'duration'>): Mp4Option[] {
  const formats = (info.formats ?? []).filter(Boolean);
  const duration = info.duration ?? null;
  const audio = bestAacAudio(formats);
  const byHeight = new Map<number, Candidate>();

  const consider = (candidate: Candidate) => {
    const current = byHeight.get(candidate.height);
    if (!current || betterCandidate(candidate, current) === candidate) byHeight.set(candidate.height, candidate);
  };

  for (const format of formats) {
    if (!isDirectDownload(format)) continue;
    const ext = (format.ext ?? '').toLowerCase();
    if (!VIDEO_MP4_EXTENSIONS.has(ext)) continue;
    const height = positive(format.height);
    if (height === null) continue;
    const family = videoCodecFamily(format.vcodec);
    const fps = positive(format.fps);

    if (isVideoOnly(format)) {
      if (!audio) continue; // sem AAC em m4a não dá para montar MP4 sem recodificar
      const videoBytes = estimateFormatBytes(format, duration);
      const audioBytes = estimateFormatBytes(audio, duration);
      consider({
        video: format,
        audio,
        family,
        height,
        fps,
        kindRank: 2, // vídeo separado + melhor áudio disponível
        videoKbps: positive(format.tbr) ?? 0,
        audioKbps: formatBitrateKbps(audio) ?? 0,
        estimatedBytes:
          videoBytes !== null || audioBytes !== null ? (videoBytes ?? 0) + (audioBytes ?? 0) : null,
      });
    } else if (isProgressive(format)) {
      if (!/^mp4a/i.test(format.acodec ?? '')) continue; // áudio não-AAC não entra em MP4 sem recodificar
      consider({
        video: format,
        audio: null,
        family,
        height,
        fps,
        kindRank: 1,
        videoKbps: positive(format.tbr) ?? 0,
        audioKbps: 0,
        estimatedBytes: estimateFormatBytes(format, duration),
      });
    }
  }

  return [...byHeight.values()]
    .sort((a, b) => b.height - a.height || (b.fps ?? 0) - (a.fps ?? 0) || a.video.format_id.localeCompare(b.video.format_id))
    .map((candidate) => {
      const quality = qualityLabel(candidate.height, candidate.fps);
      const videoName = videoCodecLabel(candidate.video.vcodec);
      const audioName = candidate.audio ? audioCodecLabel(candidate.audio) : audioCodecLabel(candidate.video);
      return {
        height: candidate.height,
        fps: candidate.fps,
        qualityLabel: quality,
        codecLabel: `${videoName} + ${audioName}`,
        family: candidate.family,
        video: candidate.video,
        audio: candidate.audio,
        needsMux: candidate.audio !== null,
        estimatedBytes: candidate.estimatedBytes,
      };
    });
}

/**
 * Escolhe a melhor faixa de áudio para converter em MP3: maior bitrate entre
 * as faixas só de áudio; se não houver nenhuma, usa o melhor MP4 progressivo.
 */
export function pickMp3Source(info: Pick<YtInfo, 'formats' | 'duration'>): Mp3Source | null {
  const formats = (info.formats ?? []).filter(Boolean);
  const duration = info.duration ?? null;

  const audioOnly = formats.filter(isAudioOnly);
  audioOnly.sort(
    (a, b) =>
      (formatBitrateKbps(b) ?? 0) - (formatBitrateKbps(a) ?? 0) ||
      audioRank(b) - audioRank(a) ||
      a.format_id.localeCompare(b.format_id),
  );
  if (audioOnly[0]) {
    return {
      format: audioOnly[0],
      fromVideo: false,
      estimatedBytes: estimateFormatBytes(audioOnly[0], duration),
    };
  }

  // Only the audio track matters for MP3, so when no audio-only stream exists
  // (e.g. the web_embedded fallback returns muxed HLS/progressive MP4s up to
  // 1080p) prefer AAC-LC and the smallest muxed stream carrying it instead of
  // downloading the biggest video just to throw its video track away.
  const progressive = formats
    .filter((format) => isProgressive(format) && hasCodec(format.acodec))
    .sort((a, b) => {
      const aLc = /^mp4a\.40\.2/i.test(a.acodec ?? '') ? 0 : 1;
      const bLc = /^mp4a\.40\.2/i.test(b.acodec ?? '') ? 0 : 1;
      if (aLc !== bLc) return aLc - bLc;
      return (positive(a.tbr) ?? 0) - (positive(b.tbr) ?? 0) || a.format_id.localeCompare(b.format_id);
    });
  if (progressive[0]) {
    return {
      format: progressive[0],
      fromVideo: true,
      estimatedBytes: estimateFormatBytes(progressive[0], duration),
    };
  }
  return null;
}

/** Tamanho estimado do MP3 final (bitrate constante + pequena margem). */
export function estimateMp3Bytes(durationSeconds: number | null | undefined, kbps: number): number | null {
  const duration = positive(durationSeconds);
  if (!duration) return null;
  return Math.round((kbps * 1000 * duration) / 8);
}

export interface DownloadPlan {
  kind: 'video' | 'audio';
  /** Formats yt-dlp must download, in order. */
  formatIds: string[];
  /** Final file name (no path). */
  fileName: string;
  /** MIME type of the final file. */
  mimeType: string;
  /** Estimated size of the final file in bytes (or null). */
  estimatedBytes: number | null;
  /** Estimated size of everything downloaded (source), in bytes. */
  downloadBytes: number | null;
  /** true when ffmpeg has to run. */
  needsConversion: boolean;
  /** Short conversion description for the UI. */
  conversionLabel: string;
  /** MP3 only: embed ID3 tags and cover art. */
  embedMetadata?: boolean;
  /** true when the audio is copied as-is (no MP3 re-encode). */
  copyOnly?: boolean;
  /** Audio-copy fallback: the AAC track must be extracted from a progressive MP4 (-c:a copy). */
  extractAudio?: boolean;
  videoFormatId?: string;
  audioFormatId?: string;
  mp3Bitrate?: number;
}

export const MP3_BITRATES = [128, 192, 320] as const;
export type Mp3Bitrate = (typeof MP3_BITRATES)[number];

export function buildMp4Plan(info: YtInfo, option: Mp4Option): DownloadPlan {
  const formatIds = option.audio ? [option.video.format_id, option.audio.format_id] : [option.video.format_id];
  return {
    kind: 'video',
    formatIds,
    fileName: `${safeTitle(info.title, info.id)} ${option.qualityLabel}.mp4`,
    mimeType: 'video/mp4',
    estimatedBytes: option.estimatedBytes,
    downloadBytes: option.estimatedBytes,
    needsConversion: option.needsMux,
    conversionLabel: option.needsMux
      ? `Merging video and audio (${option.codecLabel}) without re-encoding`
      : 'MP4 already has video and audio; no conversion needed',
    videoFormatId: option.video.format_id,
    audioFormatId: option.audio?.format_id,
  };
}

export function buildMp3Plan(info: YtInfo, source: Mp3Source, kbps: Mp3Bitrate, embedMetadata = true): DownloadPlan {
  const outputBytes = estimateMp3Bytes(info.duration, kbps);
  return {
    kind: 'audio',
    formatIds: [source.format.format_id],
    fileName: `${safeTitle(info.title, info.id)} ${kbps}kbps.mp3`,
    mimeType: 'audio/mpeg',
    estimatedBytes: outputBytes,
    downloadBytes: source.estimatedBytes,
    needsConversion: true,
    conversionLabel: `Converting to MP3 ${kbps} kbps (stereo)`,
    embedMetadata,
    audioFormatId: source.format.format_id,
    mp3Bitrate: kbps,
  };
}

export interface AudioCopySource {
  format: YtFormat;
  /** Container/extension written to disk: "m4a" (AAC) or "webm" (Opus…). */
  ext: 'm4a' | 'webm';
  rateKbps: number | null;
  /** true when the audio has to be extracted from a progressive MP4 (-c:a copy). */
  fromVideo: boolean;
}

/**
 * Picks an audio-only stream for the "original audio" mode, which is copied
 * without any conversion (fastest). AAC in m4a is preferred for compatibility;
 * otherwise the highest-bitrate webm/ogg stream is used.
 */
export function pickAudioCopySource(info: Pick<YtInfo, 'formats' | 'duration'>): AudioCopySource | null {
  const formats = (info.formats ?? []).filter(isAudioOnly);
  const byRate = (a: YtFormat, b: YtFormat) =>
    (formatBitrateKbps(b) ?? 0) - (formatBitrateKbps(a) ?? 0) || a.format_id.localeCompare(b.format_id);

  const m4a = formats
    .filter((format) => (format.ext ?? '').toLowerCase() === 'm4a' && (!hasCodec(format.acodec) || /^mp4a/i.test(format.acodec)))
    .sort(byRate);
  if (m4a[0]) return { format: m4a[0], ext: 'm4a', rateKbps: formatBitrateKbps(m4a[0]), fromVideo: false };

  const webm = formats
    .filter((format) => ['webm', 'ogg', 'opus'].includes((format.ext ?? '').toLowerCase()))
    .sort(byRate);
  if (webm[0]) return { format: webm[0], ext: 'webm', rateKbps: formatBitrateKbps(webm[0]), fromVideo: false };

  // Fallback: take the AAC track out of a muxed MP4 (copied, not re-encoded).
  // Only the AAC track is used, so prefer AAC-LC (mp4a.40.2, 128 kbps) over
  // HE-AAC and the smallest video stream that carries it: with the web_embedded
  // fallback the only choices are muxed HLS/progressive variants (up to 1080p),
  // and picking the smallest cuts the download from ~100 MB to ~13 MB.
  const progressive = (info.formats ?? [])
    .filter(
      (format) =>
        isProgressive(format) &&
        (format.ext ?? '').toLowerCase() === 'mp4' &&
        /^mp4a/i.test(format.acodec ?? ''),
    )
    .sort((a, b) => {
      const aLc = /^mp4a\.40\.2/i.test(a.acodec ?? '') ? 0 : 1;
      const bLc = /^mp4a\.40\.2/i.test(b.acodec ?? '') ? 0 : 1;
      if (aLc !== bLc) return aLc - bLc;
      return (positive(a.tbr) ?? 0) - (positive(b.tbr) ?? 0) || a.format_id.localeCompare(b.format_id);
    });
  if (progressive[0]) {
    return { format: progressive[0], ext: 'm4a', rateKbps: null, fromVideo: true };
  }
  return null;
}

/** Copies the original audio stream as-is: no ffmpeg, no tags, no cover. */
export function buildCopyAudioPlan(info: YtInfo, source: AudioCopySource): DownloadPlan {
  const bytes = estimateFormatBytes(source.format, info.duration ?? null);
  const rate = source.rateKbps ? `${Math.round(source.rateKbps)}kbps` : '';
  const fileName = source.fromVideo
    ? `${safeTitle(info.title, info.id)} audio.m4a`
    : `${safeTitle(info.title, info.id)} ${rate || 'audio'}.${source.ext}`;
  return {
    kind: 'audio',
    formatIds: [source.format.format_id],
    fileName,
    mimeType: source.ext === 'm4a' ? 'audio/mp4' : 'audio/webm',
    estimatedBytes: bytes,
    downloadBytes: bytes,
    needsConversion: source.fromVideo,
    conversionLabel: source.fromVideo
      ? 'Extracting the original audio without re-encoding'
      : 'Original audio copied without conversion',
    copyOnly: true,
    extractAudio: source.fromVideo,
    audioFormatId: source.format.format_id,
  };
}

/** Safe file name on Windows, macOS and Linux. */
export function safeTitle(title: string | null | undefined, fallback: string): string {
  const cleaned = (title ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  const base = cleaned || `video-${fallback}`;
  return base.length > 100 ? `${base.slice(0, 99).trimEnd()}…` : base;
}
