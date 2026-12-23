import { describe, expect, it } from 'vitest';

import { coverCandidates } from '../src/cover';

describe('coverCandidates', () => {
  it('lists the largest jpg/png thumbnails on YouTube image hosts first', () => {
    expect(
      coverCandidates({
        thumbnails: [
          { url: 'https://i.ytimg.com/vi/x/hqdefault.jpg', width: 480 },
          { url: 'https://i.ytimg.com/vi_webp/x/maxresdefault.webp', width: 1280 },
          { url: 'https://i.ytimg.com/vi/x/maxresdefault.jpg', width: 1280 },
          { url: 'https://i.ytimg.com/vi/x/sddefault.jpg', width: 640 },
        ],
      }),
    ).toEqual([
      'https://i.ytimg.com/vi/x/maxresdefault.jpg',
      'https://i.ytimg.com/vi/x/sddefault.jpg',
      'https://i.ytimg.com/vi/x/hqdefault.jpg',
    ]);
  });

  it('rejects other hosts, http, webp and non-image files', () => {
    expect(
      coverCandidates({
        thumbnails: [
          { url: 'https://evil.example/cover.jpg', width: 9999 },
          { url: 'http://i.ytimg.com/vi/x/hqdefault.jpg', width: 900 },
          { url: 'https://i.ytimg.com/vi/x/cover.webp', width: 800 },
          { url: 'https://i.ytimg.com/vi/x/hqdefault.jpg?sqp=abc', width: 480 },
        ],
      }),
    ).toEqual(['https://i.ytimg.com/vi/x/hqdefault.jpg?sqp=abc']);
  });

  it('falls back to info.thumbnail, dedupes, and handles empty input', () => {
    expect(
      coverCandidates({
        thumbnail: 'https://i.ytimg.com/vi/x/hqdefault.jpg',
        thumbnails: [
          { url: 'https://i.ytimg.com/vi/x/hqdefault.jpg', width: 480 },
          { url: 'https://img.youtube.com/vi/x/hqdefault.jpg', width: 480 },
        ],
      }),
    ).toEqual([
      'https://i.ytimg.com/vi/x/hqdefault.jpg',
      'https://img.youtube.com/vi/x/hqdefault.jpg',
    ]);
    expect(coverCandidates({ thumbnail: 'https://i.ytimg.com/vi_webp/x/hqdefault.webp' })).toEqual([]);
    expect(coverCandidates({})).toEqual([]);
  });
});
