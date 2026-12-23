// Turns technical errors (yt-dlp, proxy, ffmpeg.wasm, browser) into short,
// clear English messages.

import { cleanLogLine } from './util';

export interface ErrorInfo {
  title: string;
  detail: string;
}

/** Validation/flow error whose message is already user-facing. */
export class UserError extends Error {
  readonly title: string;
  constructor(title: string, detail: string) {
    super(detail);
    this.name = 'UserError';
    this.title = title;
  }
}

export class CancelledError extends Error {
  constructor() {
    super('Canceled');
    this.name = 'CancelledError';
  }
}

function has(raw: string, pattern: RegExp): boolean {
  return pattern.test(raw);
}

/** Converts any error into a title + detail pair. */
export function explainError(
  error: unknown,
  context: { proxyUrl?: string; hasCookies?: boolean; cookiesRejected?: boolean } = {},
): ErrorInfo {
  if (error instanceof UserError) return { title: error.title, detail: error.message };

  const raw =
    cleanLogLine(String((error as { message?: unknown })?.message ?? error ?? '')).replace(/\s+/g, ' ').trim() ||
    'Unknown error';
  const where = context.proxyUrl ? ` (${context.proxyUrl})` : '';

  // Browser without JSPI / WebAssembly support.
  if (has(raw, /JavaScript Promise Integration|JSPI|WebAssembly\.Suspending/i)) {
    return {
      title: 'Unsupported browser',
      detail:
        'This downloader runs yt-dlp in the browser and needs JavaScript Promise Integration (JSPI). ' +
        'Use Chrome/Edge 137+, Firefox 153+ or Safari 27+ on https:// or http://localhost. ' +
        `Detail: ${raw}`,
    };
  }

  // Proxy errors (yt-dlp reports them as "CORS proxy error <status>: <body>").
  if (has(raw, /CORS proxy error 403.*access key/i) || has(raw, /proxy access key is not configured/i)) {
    return {
      title: 'Proxy rejected the access key',
      detail:
        'The key does not match ACCESS_KEY on the Worker. Check Proxy settings or VITE_PROXY_KEY in .env.local.',
    };
  }
  if (has(raw, /CORS proxy error 403.*origin not allowed/i)) {
    return {
      title: 'Proxy rejected this origin (CORS)',
      detail:
        "This page's origin is not in ALLOWED_ORIGINS on the Worker. Add the exact origin (for example " +
        `https://your-name.github.io) and deploy the proxy again. Detail: ${raw}`,
    };
  }
  if (has(raw, /CORS proxy error 403.*(target domain not allowed|only https targets|default https port|credentials)/i)) {
    return {
      title: 'Proxy blocked a non-YouTube address',
      detail:
        'Only https on YouTube and Google Video domains is allowed. ' +
        `If this is a YouTube link, it may redirect to another domain. Detail: ${raw}`,
    };
  }
  if (has(raw, /CORS proxy error 429/)) {
    return { title: 'Proxy is rate limiting requests', detail: 'Wait a minute and try again.' };
  }
  if (has(raw, /CORS proxy error 5\d\d|Upstream (fetch failed|timed out)/i)) {
    return {
      title: "Proxy couldn't reach YouTube",
      detail: `The Worker${where} got no response from the target. Try again in a moment. Detail: ${raw}`,
    };
  }
  if (has(raw, /CORS proxy error 4\d\d/)) {
    return {
      title: 'Proxy refused the request',
      detail: `Check the proxy URL${where} and the access key. Detail: ${raw}`,
    };
  }

  // CORS / network: the browser hides the real reason behind TypeError: Failed to fetch.
  if (
    has(raw, /Failed to fetch|NetworkError|Load failed|fetch failed|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|Network request failed/i)
  ) {
    return {
      title: 'CORS or proxy unreachable',
      detail:
        `The browser could not reach the proxy${where}. Check the URL and that the Worker is deployed; ` +
        "if both are fine, this page's origin is probably missing from ALLOWED_ORIGINS (blocked by CORS). " +
        `Detail: ${raw}`,
    };
  }

  // Invalid cookies.txt.
  if (has(raw, /does not look like a Netscape format cookies file|netscape cookie/i)) {
    return {
      title: 'Invalid cookies file',
      detail: 'Load a cookies.txt exported in Netscape format (for example by a "Get cookies.txt" browser extension), or clear the Cookies field.',
    };
  }

  // YouTube bot check. (Not to be confused with "Sign in to confirm your age".)
  if (has(raw, /sign in to confirm[^.]{0,25}not a bot|not a bot|bot check/i)) {
    let advice: string;
    let rejection = '';
    if (context.cookiesRejected) {
      advice =
        'YouTube rejected the loaded cookies.txt (they are expired, rotated or incomplete). Export a fresh file while ' +
        'signed in at youtube.com and load it again under Cookies.';
      rejection = ' Warning in the log: "The provided YouTube account cookies are no longer valid".';
    } else if (context.hasCookies) {
      advice =
        "YouTube still flagged the proxy's IP even with the loaded cookies. The file may be incomplete or not from a " +
        'signed-in session: export a fresh cookies.txt at youtube.com and load it again, or run the proxy on a ' +
        'residential connection.';
    } else {
      advice =
        "YouTube flagged the proxy's IP (Cloudflare Workers share datacenter IPs). Load a cookies.txt under Cookies " +
        '(optional, stays in memory), try again in a few minutes, or run the proxy on a residential connection.';
    }
    return { title: 'YouTube asked for a bot check', detail: `${advice}${rejection} Detail: ${raw}` };
  }

  // Format unavailable.
  if (
    has(raw, /Requested format is not available|format is not available|No video formats found|No formats|does not pass filter|format selection/i)
  ) {
    return {
      title: 'Format unavailable',
      detail:
        "YouTube did not offer this format (it can vary by region, age or account). " +
        `Analyze the link again and pick another quality. Detail: ${raw}`,
    };
  }

  // Restricted / removed video.
  if (
    has(raw, /Video unavailable|This video is unavailable|Private video|members-only|Join this channel|Sign in to confirm your age|age-restricted|inappropriate for some users|removed by the uploader|account associated|This video is private/i)
  ) {
    return {
      title: 'Video unavailable',
      detail:
        'The video is private, age-restricted, members-only or removed. ' +
        "This downloader does not use cookies or login; it works with public or unlisted videos you're allowed to download. " +
        `Detail: ${raw}`,
    };
  }

  // Browser memory.
  if (
    has(raw, /out of memory|RangeError|allocation|Array buffer allocation failed|Cannot enlarge memory|memory access out of bounds|RuntimeError|worker failed|OOM|memory/i)
  ) {
    return {
      title: 'Out of memory',
      detail: `The file is too large for this tab's memory. Close other tabs and try a lower quality or MP3. Detail: ${raw}`,
    };
  }

  // ffmpeg.wasm failures raised by our converter.
  if (has(raw, /^Conversion failed|ffmpeg|Conversion failed|Error while (opening|processing)|Invalid data found|moov atom not found/i)) {
    return {
      title: 'Conversion failed',
      detail: `ffmpeg.wasm could not merge or convert the files. Try another quality or MP3. Detail: ${raw}`,
    };
  }

  if (has(raw, /HTTP Error 429|Too Many Requests/i)) {
    return { title: 'YouTube is rate limiting requests', detail: 'Wait a few minutes and try again.' };
  }
  if (has(raw, /HTTP Error 403|Forbidden/i)) {
    return {
      title: 'YouTube refused access (403)',
      detail:
        'This is usually a bot check or restricted content. Try again in a few minutes; if it persists, use a proxy on a residential connection. ' +
        `Detail: ${raw}`,
    };
  }
  if (has(raw, /HTTP Error 404|404: Not Found/i)) {
    return { title: 'Not found (404)', detail: `The video or a required file no longer exists. Detail: ${raw}` };
  }
  if (has(raw, /Unsupported URL|is not a valid URL|Incomplete YouTube ID|Invalid URL|not a YouTube|Unable to extract/i)) {
    return {
      title: 'Invalid or unsupported link',
      detail: `Paste a YouTube video link (youtube.com/watch?v=..., youtu.be/... or youtube.com/shorts/...). Detail: ${raw}`,
    };
  }
  if (has(raw, /timed out|TimeoutError/i)) {
    return { title: 'Timed out', detail: 'The operation took too long to respond. Check your connection and try again.' };
  }

  return { title: 'Download failed', detail: raw };
}

/** Errors worth retrying (flagged datacenter IPs, bot check, stale 403 URLs). */
export function isTransientBotCheck(error: unknown): boolean {
  const raw = String((error as { message?: unknown })?.message ?? error ?? '');
  return /sign in to confirm[^.]{0,25}not a bot|not a bot|HTTP Error 429|Too Many Requests|HTTP Error 403|Forbidden/i.test(
    raw,
  );
}

/** Download-stage errors worth retrying with a freshly extracted URL. */
export function isRetryableDownloadError(error: unknown): boolean {
  return isTransientBotCheck(error) || /unable to download video data|HTTP Error 5\d\d/i.test(String((error as { message?: unknown })?.message ?? error ?? ''));
}
