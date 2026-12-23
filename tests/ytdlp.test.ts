import { afterEach, describe, expect, it, vi } from 'vitest';

import type { YtDlp } from '@project516/yt-dlp-wasm';

import type { YtInfo } from '../src/types';
import { downloadFormat } from '../src/ytdlp';

afterEach(() => {
  vi.useRealTimers();
});

const info = {
  id: 'abc123',
  title: 'Test video',
  webpage_url: 'https://www.youtube.com/watch?v=abc123',
} as YtInfo;

describe('downloadFormat', () => {
  it('retries a 403 with a fresh extraction by passing the video URL', async () => {
    vi.useFakeTimers();
    const file = { name: 'Test.webm', data: new Uint8Array([1, 2, 3]), mimeType: 'video/webm' };
    const download = vi
      .fn()
      .mockRejectedValueOnce(new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden'))
      .mockResolvedValueOnce([file]);
    const ytdlp = { download } as unknown as YtDlp;
    const onRetry = vi.fn();

    const promise = downloadFormat(ytdlp, info, '251', { isCancelled: () => false, onRetry });
    await vi.advanceTimersByTimeAsync(1500);
    await expect(promise).resolves.toBe(file);

    expect(download).toHaveBeenCalledTimes(2);
    expect(download.mock.calls[0]![0]).toBe(info);
    expect(download.mock.calls[1]![0]).toBe('https://www.youtube.com/watch?v=abc123');
    expect(onRetry).toHaveBeenCalledWith(1, 2);
  });

  it('does not retry a non-transient failure', async () => {
    const download = vi.fn().mockRejectedValue(new Error('ERROR: Requested format is not available'));
    const ytdlp = { download } as unknown as YtDlp;
    const onRetry = vi.fn();

    await expect(downloadFormat(ytdlp, info, '251', { isCancelled: () => false, onRetry })).rejects.toThrow(
      /format is not available/,
    );
    expect(download).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });
});
