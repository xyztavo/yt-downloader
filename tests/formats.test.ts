import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildCopyAudioPlan,
  buildMp3Plan,
  buildMp4Plan,
  estimateFormatBytes,
  estimateMp3Bytes,
  isAudioOnly,
  pickAudioCopySource,
  pickMp3Source,
  pickMp4Options,
  safeTitle,
  videoCodecLabel,
} from '../src/formats';
import type { YtFormat, YtInfo } from '../src/types';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/info-big-buck-bunny.json', import.meta.url), 'utf8'),
) as YtInfo;

const format = (overrides: Partial<YtFormat> & { format_id: string }): YtFormat => ({
  ext: 'mp4',
  protocol: 'https',
  vcodec: 'none',
  acodec: 'none',
  ...overrides,
});

const AV1_1080: YtFormat = format({
  format_id: 'av1-1080',
  vcodec: 'av01.0.09M.08',
  height: 1080,
  fps: 60,
  tbr: 1700,
  filesize: 100_000_000,
});
const H264_1080: YtFormat = format({
  format_id: 'h264-1080',
  vcodec: 'avc1.64002A',
  height: 1080,
  fps: 60,
  tbr: 3500,
  filesize: 200_000_000,
});
const H264_720: YtFormat = format({
  format_id: 'h264-720',
  vcodec: 'avc1.4D4020',
  height: 720,
  fps: 60,
  tbr: 2000,
  filesize: 120_000_000,
});
const AAC_128: YtFormat = format({
  format_id: 'aac-128',
  ext: 'm4a',
  acodec: 'mp4a.40.2',
  abr: 129,
  tbr: 129,
  filesize: 10_000_000,
  audio_channels: 2,
});
const AAC_UNKNOWN_CODEC: YtFormat = format({
  format_id: '773',
  ext: 'm4a',
  vcodec: undefined,
  acodec: undefined,
  tbr: 336,
  filesize: 26_000_000,
});
const OPUS_160: YtFormat = format({
  format_id: 'opus-160',
  ext: 'webm',
  acodec: 'opus',
  abr: 160,
  tbr: 160,
  filesize: 12_000_000,
  audio_channels: 2,
});
const PROGRESSIVE_360: YtFormat = format({
  format_id: '18',
  vcodec: 'avc1.42001E',
  acodec: 'mp4a.40.2',
  height: 360,
  fps: 30,
  tbr: 379,
  filesize_approx: 30_000_000,
});
const progressiveWebm: YtFormat = format({
  format_id: '43',
  ext: 'webm',
  vcodec: 'vp8',
  acodec: 'vorbis',
  height: 360,
  fps: 30,
  tbr: 500,
  filesize: 15_000_000,
});

const infoWith = (formats: YtFormat[], extra: Partial<YtInfo> = {}): YtInfo => ({
  id: 'abc123',
  title: 'Vídeo de teste',
  duration: 600,
  formats,
  ...extra,
});

describe('pickMp4Options com dados reais do YouTube', () => {
  const options = pickMp4Options(fixture);

  it('lista uma opção por altura, da maior para a menor', () => {
    expect(options.map((option) => option.height)).toEqual([2160, 1440, 1080, 720, 480, 360, 240, 144]);
    expect(new Set(options.map((option) => option.height)).size).toBe(options.length);
  });

  it('prefere H.264 + AAC até 1080p e AV1 + AAC acima disso', () => {
    const byHeight = new Map(options.map((option) => [option.height, option]));
    expect(byHeight.get(1080)).toMatchObject({
      qualityLabel: '1080p60',
      codecLabel: 'H.264 + AAC',
      family: 'h264',
      needsMux: true,
    });
    expect(byHeight.get(1080)!.video.format_id).toBe('299');
    expect(byHeight.get(1080)!.audio!.format_id).toBe('258');
    expect(byHeight.get(720)).toMatchObject({ qualityLabel: '720p60', codecLabel: 'H.264 + AAC' });
    expect(byHeight.get(720)!.video.format_id).toBe('298');
    expect(byHeight.get(1440)).toMatchObject({ codecLabel: 'AV1 + AAC', family: 'av1' });
    expect(byHeight.get(1440)!.video.format_id).toBe('400');
    expect(byHeight.get(2160)).toMatchObject({ codecLabel: 'AV1 + AAC', family: 'av1' });
    expect(byHeight.get(2160)!.video.format_id).toBe('401');
    expect(byHeight.get(360)!.codecLabel).toBe('H.264 + AAC');
  });

  it('nunca escolhe formatos HLS (m3u8_native)', () => {
    for (const option of options) {
      expect(option.video.protocol).toBe('https');
      expect(option.video.format_note).not.toBe('storyboard');
      if (option.audio) expect(option.audio.protocol).toBe('https');
    }
    const videos = options.map((option) => option.video.format_id);
    for (const hlsId of ['312', '617', '623', '628', '608', '311', '229', '230', '231']) {
      expect(videos).not.toContain(hlsId);
    }
  });

  it('prefere vídeo separado (melhor bitrate) ao MP4 progressivo na mesma altura', () => {
    const option360 = options.find((option) => option.height === 360)!;
    expect(option360.video.format_id).toBe('134');
    expect(option360.audio!.format_id).toBe('258');
    expect(option360.needsMux).toBe(true);
  });

  it('estima o tamanho somando vídeo + áudio', () => {
    const option1080 = options.find((option) => option.height === 1080)!;
    expect(option1080.estimatedBytes).toBe(282_209_171 + 30_767_611);
    expect(option1080.audio!.filesize).toBe(30_767_611);
  });

  it('gera nomes e planos coerentes', () => {
    const option720 = options.find((option) => option.height === 720)!;
    const plan = buildMp4Plan(fixture, option720);
    expect(plan.kind).toBe('video');
    expect(plan.formatIds).toEqual(['298', '258']);
    expect(plan.mimeType).toBe('video/mp4');
    expect(plan.needsConversion).toBe(true);
    expect(plan.conversionLabel).toMatch(/without re-encoding/);
    expect(plan.fileName).toBe('Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film 720p60.mp4');
    expect(plan.fileName.length).toBeLessThanOrEqual(180);
  });
});

describe('pickMp3Source', () => {
  it('escolhe a faixa de áudio de maior bitrate', () => {
    const source = pickMp3Source(fixture);
    expect(source?.format.format_id).toBe('258');
    expect(source?.fromVideo).toBe(false);
    expect(source?.estimatedBytes).toBe(30_767_611);

    const plan = buildMp3Plan(fixture, source!, 192);
    expect(plan.formatIds).toEqual(['258']);
    expect(plan.mimeType).toBe('audio/mpeg');
    expect(plan.fileName).toBe('Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film 192kbps.mp3');
    expect(plan.embedMetadata).toBe(true);
    expect(plan.needsConversion).toBe(true);
    expect(plan.estimatedBytes).toBe(estimateMp3Bytes(fixture.duration, 192));
    expect(plan.estimatedBytes).toBe(635 * 192_000 / 8);
  });
});

describe('original audio (copy, no conversion)', () => {
  it('prefers the best AAC m4a and builds a copy-only plan', () => {
    const source = pickAudioCopySource(fixture);
    expect(source?.format.format_id).toBe('258');
    expect(source?.ext).toBe('m4a');
    expect(source?.rateKbps).toBeCloseTo(387.853, 2);
    const plan = buildCopyAudioPlan(fixture, source!);
    expect(plan).toMatchObject({
      kind: 'audio',
      formatIds: ['258'],
      mimeType: 'audio/mp4',
      needsConversion: false,
      copyOnly: true,
    });
    expect(plan.fileName).toBe(
      'Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film 388kbps.m4a',
    );
    expect(plan.estimatedBytes).toBe(30_767_611);
  });

  it('prefers AAC m4a over a higher-bitrate Opus track', () => {
    const source = pickAudioCopySource(infoWith([OPUS_160, AAC_128]));
    expect(source?.format.format_id).toBe('aac-128');
    expect(source?.ext).toBe('m4a');
  });

  it('falls back to webm/opus when there is no m4a audio-only stream', () => {
    const source = pickAudioCopySource(infoWith([OPUS_160, H264_1080]));
    expect(source?.format.format_id).toBe('opus-160');
    expect(source?.ext).toBe('webm');
    expect(source?.fromVideo).toBe(false);
    const plan = buildCopyAudioPlan(infoWith([OPUS_160]), source!);
    expect(plan.mimeType).toBe('audio/webm');
    expect(plan.fileName).toBe('Vídeo de teste 160kbps.webm');
    expect(plan.copyOnly).toBe(true);
    expect(plan.extractAudio).toBe(false);
  });

  it('picks the smallest AAC-LC muxed stream when only muxed formats exist', () => {
    // Mirrors the web_embedded fallback: HLS/progressive muxed variants from
    // 144p to 1080p; only the AAC track is used, so skip HE-AAC and big videos.
    const lowHeAac: YtFormat = format({
      format_id: '91',
      vcodec: 'avc1.4D400C',
      acodec: 'mp4a.40.5',
      height: 144,
      tbr: 136,
    });
    const hls1080: YtFormat = format({
      format_id: '96',
      vcodec: 'avc1.640028',
      acodec: 'mp4a.40.2',
      height: 1080,
      tbr: 3403,
    });
    const progressive360: YtFormat = format({
      format_id: '18',
      vcodec: 'avc1.42001E',
      acodec: 'mp4a.40.2',
      height: 360,
      tbr: 445,
      filesize: 13_044_295,
    });
    const source = pickAudioCopySource(infoWith([hls1080, lowHeAac, progressive360, H264_720]));
    expect(source).toMatchObject({ format: { format_id: '18' }, ext: 'm4a', fromVideo: true });
    const plan = buildCopyAudioPlan(infoWith([progressive360]), source!);
    expect(plan.extractAudio).toBe(true);
    expect(plan.needsConversion).toBe(true);
  });

  it('MP3 fallback picks the smallest AAC-LC muxed stream instead of the biggest video', () => {
    const heAac144: YtFormat = format({
      format_id: '91',
      vcodec: 'avc1.4D400C',
      acodec: 'mp4a.40.5',
      height: 144,
      tbr: 136,
    });
    const hls1080: YtFormat = format({
      format_id: '96',
      vcodec: 'avc1.640028',
      acodec: 'mp4a.40.2',
      height: 1080,
      tbr: 3403,
    });
    const progressive360: YtFormat = format({
      format_id: '18',
      vcodec: 'avc1.42001E',
      acodec: 'mp4a.40.2',
      height: 360,
      tbr: 445,
      filesize: 13_044_295,
    });
    const source = pickMp3Source(infoWith([hls1080, heAac144, progressive360]));
    expect(source).toMatchObject({ format: { format_id: '18' }, fromVideo: true });
  });

  it('falls back to extracting AAC from a progressive MP4 when no audio-only stream exists', () => {
    const info = infoWith([PROGRESSIVE_360, H264_720]);
    const source = pickAudioCopySource(info);
    expect(source).toMatchObject({ format: { format_id: '18' }, ext: 'm4a', fromVideo: true });
    const plan = buildCopyAudioPlan(info, source!);
    expect(plan).toMatchObject({
      kind: 'audio',
      formatIds: ['18'],
      mimeType: 'audio/mp4',
      copyOnly: true,
      extractAudio: true,
      needsConversion: true,
    });
    expect(plan.fileName).toBe('Vídeo de teste audio.m4a');
    expect(pickAudioCopySource(infoWith([]))).toBeNull();
    expect(pickAudioCopySource(infoWith([H264_720]))).toBeNull();
  });
});

describe('MP4 sem recodificação', () => {
  it('usa o MP4 progressivo quando não há faixa de vídeo separada', () => {
    const options = pickMp4Options(infoWith([PROGRESSIVE_360]));
    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      height: 360,
      qualityLabel: '360p',
      codecLabel: 'H.264 + AAC',
      needsMux: false,
      audio: null,
      estimatedBytes: 30_000_000,
    });
    const plan = buildMp4Plan(infoWith([PROGRESSIVE_360]), options[0]);
    expect(plan.formatIds).toEqual(['18']);
    expect(plan.needsConversion).toBe(false);
    expect(plan.conversionLabel).toMatch(/no conversion/i);
  });

  it('não oferece MP4 quando só existe áudio não-AAC para juntar', () => {
    const info = infoWith([H264_1080, OPUS_160]);
    expect(pickMp4Options(info)).toEqual([]);
  });

  it('ignora MP4 progressivo com áudio não-AAC e WebM progressivo', () => {
    const badProgressive = format({
      format_id: 'prog-opus',
      vcodec: 'avc1.4D401E',
      acodec: 'opus',
      height: 480,
      fps: 30,
      tbr: 900,
    });
    expect(pickMp4Options(infoWith([badProgressive, progressiveWebm]))).toEqual([]);
  });

  it('prefere H.264 a AV1 na mesma altura, mesmo com bitrate menor', () => {
    const options = pickMp4Options(infoWith([AV1_1080, H264_1080, AAC_128]));
    expect(options).toHaveLength(1);
    expect(options[0].family).toBe('h264');
    expect(options[0].video.format_id).toBe('h264-1080');
  });

  it('usa AV1 quando não há H.264 na altura', () => {
    const options = pickMp4Options(infoWith([AV1_1080, H264_720, AAC_128]));
    expect(options.map((option) => [option.height, option.family])).toEqual([
      [1080, 'av1'],
      [720, 'h264'],
    ]);
  });

  it('aceita m4a sem codec declarado (formato 773) como áudio AAC', () => {
    const info = infoWith([H264_720, AAC_UNKNOWN_CODEC]);
    const [option] = pickMp4Options(info);
    expect(option.audio?.format_id).toBe('773');
    expect(option.codecLabel).toBe('H.264 + AAC');
    expect(pickMp3Source(info)?.format.format_id).toBe('773');
  });

  it('desempata pela melhor faixa de áudio e pelo fps', () => {
    const aacHigh: YtFormat = format({
      format_id: 'aac-high',
      ext: 'm4a',
      acodec: 'mp4a.40.2',
      abr: 256,
      tbr: 256,
      filesize: 20_000_000,
      audio_channels: 2,
    });
    const h264_1080_30: YtFormat = format({
      format_id: 'h264-1080-30',
      vcodec: 'avc1.640028',
      height: 1080,
      fps: 30,
      tbr: 3000,
      filesize: 180_000_000,
    });
    const options = pickMp4Options(infoWith([H264_1080, h264_1080_30, AAC_128, aacHigh]));
    expect(options[0].video.format_id).toBe('h264-1080'); // 60 fps vence
    expect(options[0].audio?.format_id).toBe('aac-high');
    expect(options[0].estimatedBytes).toBe(220_000_000);
  });
});

describe('seleção de áudio e utilitários', () => {
  it('reconhece faixas só de áudio', () => {
    expect(isAudioOnly(AAC_128)).toBe(true);
    expect(isAudioOnly(AAC_UNKNOWN_CODEC)).toBe(true);
    expect(isAudioOnly(OPUS_160)).toBe(true);
    expect(isAudioOnly(H264_1080)).toBe(false);
    expect(isAudioOnly(PROGRESSIVE_360)).toBe(false);
    expect(isAudioOnly(format({ format_id: 'hls-audio', acodec: 'mp4a.40.2', protocol: 'm3u8_native' }))).toBe(false);
    expect(isAudioOnly(format({ format_id: 'sb', ext: 'mhtml', format_note: 'storyboard', height: 180 }))).toBe(false);
  });

  it('usa o MP4 progressivo como fonte de MP3 quando não há faixa só de áudio', () => {
    const source = pickMp3Source(infoWith([PROGRESSIVE_360]));
    expect(source).toMatchObject({ fromVideo: true, estimatedBytes: 30_000_000 });
    expect(source?.format.format_id).toBe('18');
  });

  it('prefere a maior taxa entre faixas só de áudio, inclusive não-AAC', () => {
    const ac3: YtFormat = format({ format_id: 'ac3', ext: 'm4a', acodec: 'ac-3', abr: 384, tbr: 384, filesize: 28_000_000 });
    expect(pickMp3Source(infoWith([AAC_128, OPUS_160, ac3]))?.format.format_id).toBe('ac3');
  });

  it('retorna null quando não há nenhum formato aproveitável', () => {
    expect(pickMp3Source(infoWith([]))).toBeNull();
    expect(pickMp4Options(infoWith([]))).toEqual([]);
    expect(pickMp4Options({ duration: 10 })).toEqual([]);
  });

  it('estima bytes por filesize, filesize_approx ou bitrate × duração', () => {
    expect(estimateFormatBytes(AAC_128, 600)).toBe(10_000_000);
    expect(estimateFormatBytes(PROGRESSIVE_360, 600)).toBe(30_000_000);
    expect(estimateFormatBytes(format({ format_id: 'x', tbr: 1000 }), 60)).toBe(7_500_000);
    expect(estimateFormatBytes(format({ format_id: 'x' }), 60)).toBeNull();
    expect(estimateFormatBytes(format({ format_id: 'x', tbr: 1000 }), null)).toBeNull();
    expect(estimateMp3Bytes(635, 320)).toBe(25_400_000);
    expect(estimateMp3Bytes(null, 128)).toBeNull();
  });

  it('rotula codecs de vídeo', () => {
    expect(videoCodecLabel('avc1.64002A')).toBe('H.264');
    expect(videoCodecLabel('av01.0.13M.08')).toBe('AV1');
    expect(videoCodecLabel('vp09.00.13.08')).toBe('VP9');
    expect(videoCodecLabel('vp8')).toBe('VP8');
  });

  it('gera nomes de arquivo seguros', () => {
    expect(safeTitle('Meu: vídeo/legal? * "sim" <não> | fim. ', 'id1')).toBe('Meu vídeo legal sim não fim');
    expect(safeTitle('   ', 'id1')).toBe('video-id1');
    expect(safeTitle(null, 'id1')).toBe('video-id1');
    expect(safeTitle('a'.repeat(200), 'id1')).toHaveLength(100);
    expect(safeTitle('Controle\u0000\u001fquebrado', 'id1')).toBe('Controle quebrado');
    const plan = buildMp4Plan(infoWith([PROGRESSIVE_360], { title: 'Título: com / barras?', id: 'xyz' }), pickMp4Options(infoWith([PROGRESSIVE_360]))[0]);
    expect(plan.fileName).toBe('Título com barras 360p.mp4');
  });
});
