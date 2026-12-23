// Share links that analyze and download in one step. Examples:
//   https://SITE/?url=https%3A%2F%2Fyoutu.be%2FVIDEO&type=mp3&quality=max
//   https://SITE/?v=VIDEO_ID&type=mp4&quality=1080
//   https://SITE/?link=https://www.youtube.com/watch?v=VIDEO&type=mp3&quality=320
// Supported params: url | link | v (video), type = mp4 | mp3, quality:
//   mp3: 128 | 192 | 320 | max (default 192)
//   mp4: max (highest listed) | h264 (best H.264) | a height like 1080 or 720
//        (exact height, otherwise the closest one below; default is the usual H.264 pick)

// Comments in the module header mention the ?q= form; parseAutoTokens also
// accepts trailing bangs, so "?q=<url> !mp3" works as well.

import { MP3_BITRATES, type Mp3Bitrate } from './formats';
import type { Mp4Option } from './types';

export type AutoType = 'mp4' | 'mp3';

export interface AutoLink {
  video: string;
  type: AutoType;
  quality: string | null;
  /**
   * false → only analyze and let the user choose. Omitted (true) → start the
   * download right away (a !bang or explicit type/quality was given).
   */
  start?: boolean;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;

function isYouTubeHost(hostname: string): boolean {
  return (
    hostname === 'youtube.com' ||
    hostname.endsWith('.youtube.com') ||
    hostname === 'youtu.be' ||
    hostname === 'youtube-nocookie.com' ||
    hostname.endsWith('.youtube-nocookie.com')
  );
}

// Search-engine style (?q=...), used when the site itself is added as a custom
// search engine in the browser:
//   ?q=https://youtu.be/VIDEO           → MP4 (default pick)
//   ?q=!mp3 https://youtu.be/VIDEO      → MP3 320
//   ?q=!mp3 192 https://youtu.be/VIDEO  → MP3 192
//   ?q=!mp4 1080 https://youtu.be/VIDEO → MP4 1080
//   ?q=!mp4 max https://youtu.be/VIDEO  → MP4 highest listed
const Q_BANGS: Record<string, { type: AutoType; quality: string | null }> = {
  mp3: { type: 'mp3', quality: 'max' },
  audio: { type: 'mp3', quality: 'max' },
  ytmp3: { type: 'mp3', quality: 'max' },
  mp4: { type: 'mp4', quality: null },
  video: { type: 'mp4', quality: null },
  ytmp4: { type: 'mp4', quality: null },
  ytdl: { type: 'mp4', quality: null },
};

function normalizeVideoInput(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (VIDEO_ID.test(value)) return `https://www.youtube.com/watch?v=${value}`;
  if (/^https?:\/\//i.test(value)) return value;
  if (/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(value)) return `https://${value}`;
  return null;
}

/**
 * Parses a loose command: tokens may appear in any order, e.g.
 * "!mp3 192 <url>", "<url> !mp3", "!mp4 1080 <url>", or just "<url>".
 */
function parseAutoTokens(
  text: string,
  options: { requireBang?: boolean; defaultType?: AutoType } = {},
): AutoLink | null {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  let type: AutoType = options.defaultType ?? 'mp4';
  let presetQuality: string | null = null;
  let explicitQuality: string | null = null;
  let bangSeen = false;
  const rest: string[] = [];

  for (const token of tokens) {
    if (token.startsWith('!')) {
      const preset = Q_BANGS[token.slice(1).toLowerCase()];
      if (!preset) return null; // somebody else's bang
      type = preset.type;
      presetQuality = preset.quality;
      bangSeen = true;
      continue;
    }
    if (/^(max|best|h264|\d{2,4}(?:p|kbps)?)$/i.test(token)) {
      explicitQuality = token.toLowerCase();
      continue;
    }
    rest.push(token);
  }

  if (options.requireBang && !bangSeen) return null;
  const video = normalizeVideoInput(rest.join(' '));
  if (!video) return null;
  const quality = explicitQuality ?? presetQuality;
  // A plain link (no bang, no quality token) only analyzes.
  return bangSeen || explicitQuality !== null ? { video, type, quality } : { video, type, quality, start: false };
}

/**
 * Command typed or pasted into the URL field, e.g.
 * "https://youtu.be/ID !mp3" or "!mp4 1080 https://youtu.be/ID".
 * Returns null unless a known !bang is present (plain links are just analyzed).
 */
export function parseInputCommand(text: string): AutoLink | null {
  return parseAutoTokens(text, { requireBang: true });
}

/** Reads auto-start options from a page/share URL. Returns null for ordinary URLs. */
export function parseAutoLink(href: string): AutoLink | null {
  let url: URL;
  try {
    url = new URL(href, 'https://placeholder.invalid/');
  } catch {
    return null;
  }
  const params = url.searchParams;
  const hasOptions = params.has('type') || params.has('quality') || params.has('q');

  let video = (params.get('url') ?? params.get('link') ?? '').trim();
  if (video && !/^[a-z][a-z0-9+.-]*:\/\//i.test(video)) {
    // Allow ?url=VIDEO_ID and scheme-less links such as youtu.be/ID.
    video = VIDEO_ID.test(video) ? `https://www.youtube.com/watch?v=${video}` : `https://${video}`;
  }
  if (!video) {
    const id = (params.get('v') ?? '').trim();
    // A plain youtube.com/watch?v=... link is NOT an auto link; only treat it
    // as one when explicit options (type/quality) are present.
    const host = url.hostname.toLowerCase();
    if (VIDEO_ID.test(id) && (!isYouTubeHost(host) || hasOptions)) {
      video = `https://www.youtube.com/watch?v=${id}`;
    }
  }
  if (!video) {
    const q = (params.get('q') ?? '').trim();
    return q ? parseAutoTokens(q) : null;
  }

  const typeRaw = (params.get('type') ?? '').trim().toLowerCase();
  const type: AutoType = typeRaw === 'mp3' || typeRaw === 'audio' ? 'mp3' : 'mp4';
  const qualityRaw = (params.get('quality') ?? params.get('q') ?? '').trim().toLowerCase();
  const quality = qualityRaw || null;
  // Without an explicit type/quality the link only analyzes; the user picks the format.
  const explicit = params.has('type') || params.has('quality') || params.has('q');
  return explicit ? { video, type, quality } : { video, type, quality, start: false };
}

/** Maps a quality value to an MP3 bitrate. Unknown or missing values fall back to 192. */
export function mp3BitrateFor(quality: string | null): Mp3Bitrate {
  if (!quality) return 192;
  const value = quality.trim().toLowerCase().replace(/\s+/g, '');
  if (/^(max|best|highest|320|320k|320kbps)$/.test(value)) return 320;
  if (/^(192|192k|192kbps|medium|mid)$/.test(value)) return 192;
  if (/^(128|128k|128kbps|min|low|small)$/.test(value)) return 128;
  const numeric = Number(value.replace(/kbps?$/, ''));
  return (MP3_BITRATES as readonly number[]).includes(numeric) ? (numeric as Mp3Bitrate) : 192;
}

/** Picks the index of an MP4 option for a quality value. Options are sorted high → low. */
export function mp4IndexFor(options: Mp4Option[], quality: string | null): number {
  if (options.length === 0) return -1;
  const h264 = options.findIndex((option) => option.family === 'h264');
  const preferred = h264 >= 0 ? h264 : 0;
  if (!quality) return preferred;

  const value = quality.trim().toLowerCase().replace(/\s+/g, '');
  if (/^(max|best|highest|source)$/.test(value)) return 0;
  if (/^(h264|avc|avc1)$/.test(value)) return preferred;

  const match = /(\d{2,4})/.exec(value);
  if (!match) return preferred;
  const height = Number(match[1]);
  const exact = options.findIndex((option) => option.height === height);
  if (exact >= 0) return exact;
  // First option with height <= requested (closest below), since options are descending.
  const below = options.findIndex((option) => option.height <= height);
  if (below >= 0) return below;
  return options.length - 1;
}
