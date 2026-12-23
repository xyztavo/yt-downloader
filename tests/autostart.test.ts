import { describe, expect, it } from 'vitest';

import { mp3BitrateFor, mp4IndexFor, parseAutoLink, parseInputCommand } from '../src/autostart';
import type { Mp4Option } from '../src/types';

const mp4 = (height: number, family: Mp4Option['family']): Mp4Option => ({
  height,
  fps: 60,
  qualityLabel: `${height}p60`,
  codecLabel: family === 'h264' ? 'H.264 + AAC' : 'AV1 + AAC',
  family,
  video: { format_id: String(height) },
  audio: null,
  needsMux: true,
  estimatedBytes: null,
});

const OPTIONS = [mp4(2160, 'av1'), mp4(1440, 'av1'), mp4(1080, 'h264'), mp4(720, 'h264'), mp4(480, 'h264'), mp4(144, 'h264')];

describe('parseAutoLink', () => {
  it('reads url + type + quality from a share link', () => {
    expect(
      parseAutoLink('https://site.example/?url=https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw&type=mp3&quality=max'),
    ).toEqual({ video: 'https://youtu.be/jNQXAC9IVRw', type: 'mp3', quality: 'max' });
    expect(
      parseAutoLink('https://site.example/?link=https://www.youtube.com/watch?v=jNQXAC9IVRw&type=mp4&quality=1080'),
    ).toEqual({ video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', type: 'mp4', quality: '1080' });
  });

  it('accepts unduck-style URLs where only slashes stay unencoded', () => {
    expect(
      parseAutoLink('https://site.example/?url=https%3A//youtu.be/jNQXAC9IVRw&type=mp3&quality=max'),
    ).toEqual({ video: 'https://youtu.be/jNQXAC9IVRw', type: 'mp3', quality: 'max' });
  });

  it('accepts v=VIDEO_ID on the app URL and explicit options on a YouTube URL', () => {
    expect(parseAutoLink('https://site.example/?v=jNQXAC9IVRw&type=audio&quality=320')).toEqual({
      video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      type: 'mp3',
      quality: '320',
    });
    expect(parseAutoLink('https://www.youtube.com/watch?v=jNQXAC9IVRw&type=mp3')).toMatchObject({
      video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      type: 'mp3',
    });
  });

  it('accepts a bare video id or a bare URL in url=', () => {
    expect(parseAutoLink('?url=jNQXAC9IVRw&type=mp3')?.video).toBe('https://www.youtube.com/watch?v=jNQXAC9IVRw');
    expect(parseAutoLink('?url=youtu.be/jNQXAC9IVRw&type=mp3')?.video).toBe('https://youtu.be/jNQXAC9IVRw');
  });

  it('treats a bare ?url= as analyze-only and defaults to mp4', () => {
    expect(parseAutoLink('https://site.example/?url=https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp4',
      quality: null,
      start: false,
    });
    expect(parseAutoLink('https://site.example/?v=jNQXAC9IVRw')).toEqual({
      video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      type: 'mp4',
      quality: null,
      start: false,
    });
    expect(parseAutoLink('?url=jNQXAC9IVRw&type=banana&quality=')).toEqual({
      video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      type: 'mp4',
      quality: null,
    });
  });

  it('returns null for plain YouTube links and unrelated URLs', () => {
    expect(parseAutoLink('https://www.youtube.com/watch?v=jNQXAC9IVRw')).toBeNull();
    expect(parseAutoLink('https://youtu.be/jNQXAC9IVRw')).toBeNull();
    expect(parseAutoLink('https://www.youtube.com/shorts/jNQXAC9IVRw')).toBeNull();
    expect(parseAutoLink('https://site.example/')).toBeNull();
    expect(parseAutoLink('')).toBeNull();
    expect(parseAutoLink('?v=bad id')).toBeNull();
  });
});

describe('q= (custom search engine) links', () => {
  it('only analyzes a plain q= link (defaults to MP4, no auto-download)', () => {
    expect(parseAutoLink('https://site.example/?q=https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp4',
      quality: null,
      start: false,
    });
  });

  it('supports !mp3 / !mp4 bangs with max quality', () => {
    expect(parseAutoLink('https://site.example/?q=!mp3+https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp3',
      quality: 'max',
    });
    expect(parseAutoLink('?q=!ytmp4+https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DjNQXAC9IVRw')).toEqual({
      video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      type: 'mp4',
      quality: null,
    });
  });

  it('accepts a trailing bang in the q= value too', () => {
    expect(parseAutoLink('?q=https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw+!mp3')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp3',
      quality: 'max',
    });
  });

  it('accepts an optional quality token before the link', () => {
    expect(parseAutoLink('?q=!mp3+192+https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp3',
      quality: '192',
    });
    expect(parseAutoLink('?q=!mp4+1080+https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp4',
      quality: '1080',
    });
    expect(parseAutoLink('?q=!mp3+320+jNQXAC9IVRw')).toEqual({
      video: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
      type: 'mp3',
      quality: '320',
    });
  });

  it('ignores unknown bangs and queries without a video link', () => {
    expect(parseAutoLink('?q=!g+https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw')).toBeNull();
    expect(parseAutoLink('?q=some+random+search')).toBeNull();
    expect(parseAutoLink('?q=!mp3')).toBeNull();
    expect(parseAutoLink('?q=')).toBeNull();
  });
});

describe('parseInputCommand (bang typed/pasted with the link)', () => {
  it('accepts a trailing !mp3 after a full watch URL with extra params', () => {
    expect(
      parseInputCommand('https://www.youtube.com/watch?v=Pv79OmdQtgQ&list=RDPv79OmdQtgQ&start_radio=1 !mp3'),
    ).toEqual({
      video: 'https://www.youtube.com/watch?v=Pv79OmdQtgQ&list=RDPv79OmdQtgQ&start_radio=1',
      type: 'mp3',
      quality: 'max',
    });
  });

  it('accepts the bang and an optional quality token in any order', () => {
    expect(parseInputCommand('!mp4 1080 https://youtu.be/jNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp4',
      quality: '1080',
    });
    expect(parseInputCommand('!mp3 192 https://youtu.be/jNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp3',
      quality: '192',
    });
    expect(parseInputCommand('https://youtu.be/jNQXAC9IVRw 720 !mp4')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp4',
      quality: '720',
    });
    expect(parseInputCommand('!mp3 https://youtu.be/jNQXAC9IVRw')).toEqual({
      video: 'https://youtu.be/jNQXAC9IVRw',
      type: 'mp3',
      quality: 'max',
    });
  });

  it('returns null for plain links and unknown bangs', () => {
    expect(parseInputCommand('https://youtu.be/jNQXAC9IVRw')).toBeNull();
    expect(parseInputCommand('https://youtu.be/jNQXAC9IVRw !g')).toBeNull();
    expect(parseInputCommand('!mp3')).toBeNull();
    expect(parseInputCommand('')).toBeNull();
  });
});

describe('mp3BitrateFor', () => {
  it('maps max/best and explicit bitrates', () => {
    expect(mp3BitrateFor(null)).toBe(192);
    expect(mp3BitrateFor('max')).toBe(320);
    expect(mp3BitrateFor('BEST')).toBe(320);
    expect(mp3BitrateFor('320')).toBe(320);
    expect(mp3BitrateFor('192kbps')).toBe(192);
    expect(mp3BitrateFor('128k')).toBe(128);
    expect(mp3BitrateFor('low')).toBe(128);
    expect(mp3BitrateFor('256')).toBe(192);
    expect(mp3BitrateFor('nonsense')).toBe(192);
  });
});

describe('mp4IndexFor', () => {
  it('maps max to the highest option and no quality to the default H.264 pick', () => {
    expect(mp4IndexFor(OPTIONS, null)).toBe(2); // 1080 H.264
    expect(mp4IndexFor(OPTIONS, 'max')).toBe(0); // 2160 AV1
    expect(mp4IndexFor(OPTIONS, 'best')).toBe(0);
    expect(mp4IndexFor(OPTIONS, 'h264')).toBe(2);
  });

  it('maps an exact height or the closest height below it', () => {
    expect(mp4IndexFor(OPTIONS, '1440')).toBe(1);
    expect(mp4IndexFor(OPTIONS, '1080p60')).toBe(2);
    expect(mp4IndexFor(OPTIONS, '900')).toBe(3); // 720
    expect(mp4IndexFor(OPTIONS, '480p')).toBe(4);
    expect(mp4IndexFor(OPTIONS, '100')).toBe(5); // smallest available
    expect(mp4IndexFor(OPTIONS, 'weird')).toBe(2);
  });

  it('handles a list without H.264 and empty lists', () => {
    expect(mp4IndexFor([mp4(1440, 'av1'), mp4(1080, 'av1')], null)).toBe(0);
    expect(mp4IndexFor([], 'max')).toBe(-1);
  });
});
