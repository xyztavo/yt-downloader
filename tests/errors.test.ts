import { describe, expect, it } from 'vitest';

import { UserError, explainError, isRetryableDownloadError, isTransientBotCheck } from '../src/errors';

describe('explainError', () => {
  it('passes through validation errors', () => {
    expect(explainError(new UserError('Title X', 'Detail Y'))).toEqual({ title: 'Title X', detail: 'Detail Y' });
  });

  it('explains a browser without JSPI', () => {
    const info = explainError(
      new Error('yt-dlp-wasm needs JavaScript Promise Integration (JSPI). Use Chrome 137 or later, Firefox 153 or later, Safari 27 or later, or Node.js 25 or later.'),
    );
    expect(info.title).toBe('Unsupported browser');
    expect(info.detail).toMatch(/Chrome\/Edge 137\+/);
  });

  it('explains a rejected access key', () => {
    expect(explainError(new Error('CORS proxy error 403: Invalid access key')).title).toBe('Proxy rejected the access key');
    expect(explainError(new Error('ERROR: CORS proxy error 403: Proxy access key is not configured')).title).toBe(
      'Proxy rejected the access key',
    );
  });

  it('explains a disallowed origin and blocked targets', () => {
    expect(explainError(new Error('CORS proxy error 403: Origin not allowed')).title).toBe('Proxy rejected this origin (CORS)');
    for (const body of [
      'Target domain not allowed',
      'Only https targets are allowed',
      'Only the default HTTPS port is allowed',
      'Credentials in target URL are not allowed',
    ]) {
      expect(explainError(new Error(`CORS proxy error 403: ${body}`)).title).toBe('Proxy blocked a non-YouTube address');
    }
  });

  it('explains a network/CORS failure and mentions the proxy URL', () => {
    const info = explainError(new TypeError('Failed to fetch'), { proxyUrl: 'https://my-proxy.workers.dev/' });
    expect(info.title).toBe('CORS or proxy unreachable');
    expect(info.detail).toContain('https://my-proxy.workers.dev/');
    expect(info.detail).toMatch(/ALLOWED_ORIGINS/);
    expect(explainError(new Error('TypeError: Load failed')).title).toBe('CORS or proxy unreachable');
  });

  it('explains a proxy 5xx error', () => {
    const info = explainError(new Error('CORS proxy error 502: Upstream fetch failed: network down'));
    expect(info.title).toBe("Proxy couldn't reach YouTube");
    expect(info.detail).toContain('Upstream fetch failed');
  });

  it('explains the YouTube bot check and rate limits', () => {
    const bot = explainError(
      new Error('ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.'),
    );
    expect(bot.title).toBe('YouTube asked for a bot check');
    expect(bot.detail).toMatch(/IP/);
    expect(explainError(new Error('Sign in to confirm you are not a bot')).title).toBe('YouTube asked for a bot check');
    expect(explainError(new Error('HTTP Error 429: Too Many Requests')).title).toBe('YouTube is rate limiting requests');
  });

  it('explains an unavailable format', () => {
    const info = explainError(new Error('ERROR: [youtube] abc: Requested format is not available. Use --list-formats'));
    expect(info.title).toBe('Format unavailable');
    expect(info.detail).toMatch(/Analyze/);
  });

  it('explains a private or unavailable video', () => {
    for (const message of [
      "ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video",
      'ERROR: [youtube] abc: Video unavailable',
      'ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.',
      'ERROR: [youtube] abc: Join this channel to get access to members-only content',
    ]) {
      expect(explainError(new Error(message)).title).toBe('Video unavailable');
    }
  });

  it('explains out-of-memory errors', () => {
    for (const message of [
      'RangeError: Array buffer allocation failed',
      'RuntimeError: memory access out of bounds',
      'Aborted(OOM)',
      'Error: The yt-dlp worker failed: out of memory',
    ]) {
      expect(explainError(new Error(message)).title).toBe('Out of memory');
    }
  });

  it('explains ffmpeg conversion failures', () => {
    const info = explainError(new Error('Conversion failed: ffmpeg exited with code 1'));
    expect(info.title).toBe('Conversion failed');
    expect(explainError(new Error('Conversion failed!')).title).toBe('Conversion failed');
  });

  it('explains invalid links and timeouts', () => {
    expect(explainError(new Error('ERROR: Unsupported URL: https://example.com/x')).title).toBe('Invalid or unsupported link');
    expect(explainError(new Error('The operation timed out')).title).toBe('Timed out');
  });

  it('falls back to a generic message', () => {
    expect(explainError(new Error('something odd happened'))).toEqual({
      title: 'Download failed',
      detail: 'something odd happened',
    });
    expect(explainError('text error').title).toBe('Download failed');
  });

  it('strips ANSI codes and normalizes whitespace in the detail', () => {
    const info = explainError(new Error('\u001b[0;31mERROR:\u001b[0m   [youtube]   something\nbroke  '));
    expect(info.detail).toBe('[youtube] something broke');
  });
});

describe('isTransientBotCheck', () => {
  it('recognizes errors worth retrying', () => {
    expect(isTransientBotCheck(new Error('Sign in to confirm you’re not a bot'))).toBe(true);
    expect(isTransientBotCheck(new Error('HTTP Error 429: Too Many Requests'))).toBe(true);
    expect(isTransientBotCheck(new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden'))).toBe(true);
    expect(isTransientBotCheck(new Error('Video unavailable'))).toBe(false);
  });
});

describe('isRetryableDownloadError', () => {
  it('recognizes 403 and bot-check download failures', () => {
    expect(isRetryableDownloadError(new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden'))).toBe(true);
    expect(isRetryableDownloadError(new Error('HTTP Error 503: Service Unavailable'))).toBe(true);
    expect(isRetryableDownloadError(new Error('Requested format is not available'))).toBe(false);
  });
});

describe('explainError with cookies', () => {
  const bot = new Error('ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.');

  it('mentions the cookies file when cookies were loaded', () => {
    const info = explainError(bot, { hasCookies: true });
    expect(info.title).toBe('YouTube asked for a bot check');
    expect(info.detail).toMatch(/even with the loaded cookies/);
    expect(info.detail).not.toMatch(/Warning in the log/);
  });

  it('calls out rejected cookies when yt-dlp logged that they are no longer valid', () => {
    const info = explainError(bot, { hasCookies: true, cookiesRejected: true });
    expect(info.detail).toMatch(/rejected the loaded cookies/);
    expect(info.detail).toMatch(/no longer valid/);
  });

  it('asks for cookies when none were loaded', () => {
    const info = explainError(bot, {});
    expect(info.detail).toMatch(/Load a cookies\.txt under Cookies/);
  });
});
