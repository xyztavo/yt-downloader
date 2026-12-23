// Thumbnail lookup for MP3 cover art. YouTube's image hosts send
// `Access-Control-Allow-Origin: *`, so the page can fetch covers directly
// (youtube.com/img.youtube.com hosts would go through the proxy in yt-dlp, but
// the image CDNs do not need it).

import type { YtInfo } from './types';

export interface CoverImage {
  name: string;
  data: Uint8Array;
}

const IMAGE_EXT = /\.(jpe?g|png)$/i;
const COVER_HOSTS = /(^|\.)(ytimg\.com|youtube\.com|ggpht\.com)$/i;
const MAX_COVER_BYTES = 2_000_000;

function usable(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      COVER_HOSTS.test(parsed.hostname.toLowerCase().replace(/\.$/, '')) &&
      IMAGE_EXT.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Cover candidates from info.thumbnails: jpg/png only (ID3 APIC friendly),
 * YouTube image hosts only, largest first. Falls back to info.thumbnail.
 */
export function coverCandidates(info: Pick<YtInfo, 'thumbnails' | 'thumbnail'>): string[] {
  const seen = new Set<string>();
  const scored: Array<{ url: string; width: number }> = [];

  for (const thumb of info.thumbnails ?? []) {
    const url = typeof thumb?.url === 'string' ? thumb.url : '';
    if (!url || seen.has(url) || !usable(url)) continue;
    seen.add(url);
    scored.push({ url, width: typeof thumb.width === 'number' ? thumb.width : 0 });
  }
  if (typeof info.thumbnail === 'string' && !seen.has(info.thumbnail) && usable(info.thumbnail)) {
    scored.push({ url: info.thumbnail, width: 0 });
  }

  return scored.sort((a, b) => b.width - a.width).map((item) => item.url);
}

/** Fetches the first usable cover, or null when none is available. */
export async function fetchCover(info: Pick<YtInfo, 'thumbnails' | 'thumbnail'>, timeoutMs = 15_000): Promise<CoverImage | null> {
  for (const url of coverCandidates(info)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      if (!response.ok) continue;
      const type = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!type.startsWith('image/')) continue;
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.byteLength < 100 || data.byteLength > MAX_COVER_BYTES) continue;
      return { name: type.includes('png') ? 'cover.png' : 'cover.jpg', data };
    } catch {
      /* try the next candidate */
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
