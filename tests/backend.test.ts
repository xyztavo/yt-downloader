import { afterEach, describe, expect, it, vi } from 'vitest';

import { YtDlpRuntime, getBackendMaxWorkers } from '../src/ytdlp';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Go backend runtime', () => {
  it('uses /api/health, /api/extract and job events when the Go server answers', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true, engine: 'go', maxWorkers: 6, ytDlp: '2026.12.12' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/extract')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { url?: string; noplaylist?: boolean };
        expect(body.url).toBe('https://www.youtube.com/watch?v=abc123');
        expect(body.noplaylist).toBe(true);
        return new Response(JSON.stringify({ id: 'abc123', title: 'Test', formats: [] }), { status: 200 });
      }
      if (url.endsWith('/api/jobs')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { format?: string };
        expect(body.format).toBe('300');
        return new Response(JSON.stringify({ id: 'job1' }), { status: 200 });
      }
      if (url.endsWith('/api/jobs/job1/events')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify({ type: 'progress', downloadedBytes: 5, totalBytes: 10, speed: 1234, eta: 2, filename: null })}\n`,
              ),
            );
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ type: 'done', name: 'Test 720p60.mp4', mimeType: 'video/mp4', size: 3 })}\n`),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (url.endsWith('/api/jobs/job1/file')) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const runtime = new YtDlpRuntime(() => undefined);
    const ytdlp = await runtime.get({ url: 'http://go.test:8787/', key: 'k' }, '');
    const info = await ytdlp.extractInfo('https://www.youtube.com/watch?v=abc123', { noplaylist: true });
    expect(info.id).toBe('abc123');
    expect(getBackendMaxWorkers()).toBe(6);

    const progress: Array<{ status?: string; totalBytes?: number | null }> = [];
    const files = await ytdlp.download(
      { id: 'abc123', webpage_url: 'https://www.youtube.com/watch?v=abc123' } as unknown as string,
      { format: '300', noplaylist: true },
      { onProgress: (event) => progress.push(event as { status?: string; totalBytes?: number | null }) },
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: 'Test 720p60.mp4', mimeType: 'video/mp4' });
    const first = files[0]!;
    if (!('data' in first)) throw new Error('expected browser file data');
    expect(Array.from(first.data)).toEqual([1, 2, 3]);
    expect(progress[0]).toMatchObject({ status: 'downloading', totalBytes: 10 });
    expect(progress.at(-1)).toMatchObject({ status: 'finished' });
    expect(calls).toContain('POST http://go.test:8787/api/extract');
    expect(calls).toContain('POST http://go.test:8787/api/jobs');
  });
});


describe('Go backend audio-only jobs (M4A fallback)', () => {
  it('sends audioOnly and accepts a ready .m4a from the server', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/jobs')) {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: 'job-audio' }), { status: 200 });
      }
      if (url.endsWith('/api/jobs/job-audio/events')) {
        return new Response(
          `${JSON.stringify({ type: 'done', name: 'BELLAKEO audio.m4a', mimeType: 'audio/mp4', size: 4 })}\n`,
          { status: 200 },
        );
      }
      if (url.endsWith('/api/jobs/job-audio/file')) {
        return new Response(new Uint8Array([9, 8, 7, 6]), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const runtime = new YtDlpRuntime(() => undefined);
    const ytdlp = await runtime.get({ url: 'http://go.test:8787/', key: 'k' }, '');
    const files = await ytdlp.download(
      { id: 'abc123', webpage_url: 'https://www.youtube.com/watch?v=abc123' } as unknown as string,
      { format: '18', noplaylist: true, audioOnly: true } as never,
      {},
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ format: '18', audioOnly: true });
    expect(files[0]).toMatchObject({ name: 'BELLAKEO audio.m4a', mimeType: 'audio/mp4' });
  });
});


describe('Go backend server-side MP3', () => {
  it('sends mp3Bitrate and accepts a finished .mp3 from the server', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (url.endsWith('/api/jobs')) {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: 'job-mp3' }), { status: 200 });
      }
      if (url.endsWith('/api/jobs/job-mp3/events')) {
        return new Response(
          `${JSON.stringify({ type: 'done', name: 'Song [id].mp3', mimeType: 'audio/mpeg', size: 4 })}\n`,
          { status: 200 },
        );
      }
      if (url.endsWith('/api/jobs/job-mp3/file')) {
        return new Response(new Uint8Array([1, 1, 1, 1]), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const runtime = new YtDlpRuntime(() => undefined);
    const ytdlp = await runtime.get({ url: 'http://go.test:8787/', key: 'k' }, '');
    const files = await ytdlp.download(
      { id: 'abc123', webpage_url: 'https://www.youtube.com/watch?v=abc123' } as unknown as string,
      { format: '18', noplaylist: true, mp3Bitrate: 192 } as never,
      {},
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ format: '18', mp3Bitrate: 192 });
    expect(files[0]).toMatchObject({ name: 'Song [id].mp3', mimeType: 'audio/mpeg' });
  });
});
