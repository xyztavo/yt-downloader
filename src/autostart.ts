// Share links that analyze and download in one step. Examples:
//   https://SITE/?url=https%3A%2F%2Fyoutu.be%2FVIDEO&type=mp3&quality=max
//   https://SITE/?v=VIDEO_ID&type=mp4&quality=1080
//   https://SITE/?link=https://www.youtube.com/watch?v=VIDEO&type=mp3&quality=320
// Supported params: url | link | v (video), type = mp4 | mp3, quality:
//   mp3: 128 | 192 | 320 | max (default 192)
//   mp4: max (highest listed) | h264 (best H.264) | a height like 1080 or 720
//        (exact height, otherwise the closest one below; default is the usual H.264 pick)

import { MP3_BITRATES, type Mp3Bitrate } from './formats';
import type { Mp4Option } from './types';

export type AutoType = 'mp4' | 'mp3';

export interface AutoLink {
  video: string;
  type: AutoType;
  quality: string | null;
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
  if (!video) return null;

  const typeRaw = (params.get('type') ?? '').trim().toLowerCase();
  const type: AutoType = typeRaw === 'mp3' || typeRaw === 'audio' ? 'mp3' : 'mp4';
  const qualityRaw = (params.get('quality') ?? params.get('q') ?? '').trim().toLowerCase();
  return { video, type, quality: qualityRaw || null };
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
