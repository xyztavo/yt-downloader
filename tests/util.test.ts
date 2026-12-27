import { describe, expect, it } from 'vitest';

import { cleanLogLine, formatBytes, formatDuration, formatEta, formatPercent, uniqueFileName } from '../src/util';

describe('formatBytes', () => {
  it('formats binary units with English decimals', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(30_767_611)).toBe('29.3 MB');
    expect(formatBytes(1_500_000_000)).toBe('1.4 GB');
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(undefined)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
  });
});

describe('formatDuration', () => {
  it('shows minutes and seconds, or hours when needed', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(5)).toBe('0:05');
    expect(formatDuration(635)).toBe('10:35');
    expect(formatDuration(3723)).toBe('1:02:03');
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(-1)).toBe('—');
  });
});

describe('formatEta / formatPercent', () => {
  it('shows a compact time left', () => {
    expect(formatEta(45)).toBe('45s');
    expect(formatEta(125)).toBe('2m 05s');
    expect(formatEta(3725)).toBe('1h 02m');
    expect(formatEta(null)).toBe('');
    expect(formatEta(Number.POSITIVE_INFINITY)).toBe('');
  });

  it('clamps percentages to 0–100%', () => {
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(0.456)).toBe('46%');
    expect(formatPercent(1.2)).toBe('100%');
    expect(formatPercent(-1)).toBe('0%');
    expect(formatPercent(null)).toBe('');
  });
});

describe('uniqueFileName', () => {
  it('keeps first names and adds a counter for duplicates', () => {
    const used = new Set<string>();
    expect(uniqueFileName('Song.mp3', used)).toBe('Song.mp3');
    expect(uniqueFileName('Song.mp3', used)).toBe('Song (2).mp3');
    expect(uniqueFileName('song.MP3', used)).toBe('song (3).MP3');
    expect(uniqueFileName('Other.mp3', used)).toBe('Other.mp3');
    expect(uniqueFileName('NoExt', used)).toBe('NoExt');
    expect(uniqueFileName('NoExt', used)).toBe('NoExt (2)');
  });
});

describe('cleanLogLine', () => {
  it('strips ANSI codes and the ERROR prefix', () => {
    expect(cleanLogLine('\u001b[0;31mERROR:\u001b[0m something ')).toBe('something');
    expect(cleanLogLine('ERROR: [youtube] failed')).toBe('[youtube] failed');
  });
});
