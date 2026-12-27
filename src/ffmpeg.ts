// Conversão com ffmpeg.wasm (@ffmpeg/ffmpeg 0.13 + @ffmpeg/core 0.13, build
// single-thread: não exige SharedArrayBuffer nem cabeçalhos COOP/COEP).
//
// O núcleo do ffmpeg.wasm roda em um Worker próprio da biblioteca. Cancelar
// uma conversão significa encerrar esse Worker (terminate); a próxima
// conversão carrega o núcleo de novo (o wasm já fica em cache no navegador).

import { FFmpeg } from '@ffmpeg/ffmpeg';

import { CancelledError } from './errors';
import { assetUrl } from './ytdlp';

export interface ConversionProgress {
  /** 0..1 quando a duração é conhecida; null quando indeterminado. */
  ratio: number | null;
  timeSeconds: number | null;
}

export interface ConversionInput {
  name: string;
  data: Uint8Array;
}

export interface ConversionJob {
  inputs: ConversionInput[];
  /** Argumentos completos do ffmpeg, terminando com o nome do arquivo de saída. */
  args: string[];
  outputName: string;
  /** Duração esperada da saída, em segundos (para a barra de progresso). */
  durationSeconds: number | null;
  onProgress?: (progress: ConversionProgress) => void;
}

/** Junta um vídeo MP4 (sem áudio) e uma faixa de áudio em MP4, sem recodificar. */
export function muxArgs(videoName: string, audioName: string, outputName: string): string[] {
  return [
    '-i', videoName,
    '-i', audioName,
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c', 'copy',
    '-movflags', '+faststart',
    '-y', outputName,
  ];
}

export interface Mp3Metadata {
  title?: string;
  artist?: string;
  /** Name of the cover image input (already written to the ffmpeg FS). */
  coverName?: string;
}

/** Extracts the audio track of a video into an .m4a without re-encoding it. */
export function extractAudioArgs(inputName: string, outputName: string): string[] {
  return ['-i', inputName, '-vn', '-map', '0:a:0', '-c:a', 'copy', '-movflags', '+faststart', '-y', outputName];
}

/** Converts the audio track to stereo MP3, optionally with ID3 tags and cover art. */
export function mp3Args(inputName: string, kbps: number, outputName: string, metadata?: Mp3Metadata): string[] {
  const args = ['-i', inputName];
  if (metadata?.coverName) args.push('-i', metadata.coverName);
  args.push('-map', '0:a:0');
  if (metadata?.coverName) args.push('-map', '1:v:0');
  args.push('-ac', '2', '-c:a', 'libmp3lame', '-b:a', `${kbps}k`);
  if (metadata?.coverName) {
    args.push(
      '-c:v', 'copy',
      '-disposition:v:0', 'attached_pic',
      '-metadata:s:v:0', 'title=Album cover',
      '-metadata:s:v:0', 'comment=Cover (front)',
    );
  }
  args.push('-id3v2_version', '3');
  if (metadata?.title) args.push('-metadata', `title=${metadata.title}`);
  if (metadata?.artist) args.push('-metadata', `artist=${metadata.artist}`);
  args.push('-y', outputName);
  return args;
}

const isProgressEvent = (event: { time?: number }): event is { time: number } =>
  typeof event.time === 'number' && Number.isFinite(event.time);

// Por padrão o núcleo vem de public/ffmpeg/ (servido pelo próprio site). Se
// VITE_FFMPEG_CORE_URL for definida, ele vem de lá (útil em hospedagens com
// limite de 25 MB por arquivo, como o Cloudflare Pages).
function ffmpegCoreUrls(): { coreURL: string; wasmURL: string } {
  const configured = (import.meta.env.VITE_FFMPEG_CORE_URL ?? '').trim().replace(/\/+$/, '');
  if (configured) {
    return { coreURL: `${configured}/ffmpeg-core.js`, wasmURL: `${configured}/ffmpeg-core.wasm` };
  }
  return { coreURL: assetUrl('ffmpeg/ffmpeg-core.js'), wasmURL: assetUrl('ffmpeg/ffmpeg-core.wasm') };
}

export class FfmpegConverter {
  private ffmpeg: FFmpeg | null = null;
  private loading: Promise<FFmpeg> | null = null;
  /** Muda a cada terminate(); chamadas antigas percebem que foram canceladas. */
  private generation = 0;

  constructor(private readonly onLog: (line: string) => void) {}

  private async ensureLoaded(): Promise<FFmpeg> {
    if (this.ffmpeg) return this.ffmpeg;
    if (this.loading) return this.loading;

    const generation = this.generation;
    const ffmpeg = new FFmpeg();
    const loading = (async () => {
      await ffmpeg.load(ffmpegCoreUrls());
      if (this.generation !== generation) {
        ffmpeg.terminate();
        throw new CancelledError();
      }
      this.ffmpeg = ffmpeg;
      return ffmpeg;
    })();
    this.loading = loading;
    try {
      return await loading;
    } finally {
      if (this.loading === loading) this.loading = null;
    }
  }

  async run(job: ConversionJob): Promise<Uint8Array> {
    const ffmpeg = await this.ensureLoaded();
    const generation = this.generation;

    const onProgress = (event: { time?: number; progress?: number }) => {
      if (this.generation !== generation) return;
      // O ffmpeg.wasm informa `time` em microssegundos.
      const timeSeconds = isProgressEvent(event) ? event.time / 1_000_000 : null;
      const duration = job.durationSeconds;
      const ratio =
        timeSeconds !== null && duration && duration > 0
          ? Math.min(1, Math.max(0, timeSeconds / duration))
          : null;
      job.onProgress?.({ ratio, timeSeconds });
    };
    const onLog = (event: { message?: string }) => {
      if (this.generation !== generation) return;
      const message = String(event.message ?? '').trim();
      if (message) this.onLog(message);
    };

    ffmpeg.on('progress', onProgress);
    ffmpeg.on('log', onLog);
    try {
      // writeFile transfere o buffer para o Worker (não deixa cópia na página).
      for (const input of job.inputs) {
        await ffmpeg.writeFile(input.name, input.data);
      }
      if (this.generation !== generation) throw new CancelledError();

      const code = await ffmpeg.exec(job.args);
      if (this.generation !== generation) throw new CancelledError();
      if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);

      const output = await ffmpeg.readFile(job.outputName);
      if (typeof output === 'string') throw new Error('ffmpeg returned text instead of bytes');
      job.onProgress?.({ ratio: 1, timeSeconds: job.durationSeconds });
      return output;
    } finally {
      ffmpeg.off('progress', onProgress);
      ffmpeg.off('log', onLog);
      // Libera o MEMFS (os dados de entrada e a saída não são mais necessários).
      if (this.ffmpeg === ffmpeg) {
        for (const name of [...job.inputs.map((input) => input.name), job.outputName]) {
          try {
            await ffmpeg.deleteFile(name);
          } catch {
            /* arquivo pode não existir se o comando falhou */
          }
        }
      }
    }
  }

  /** Encerra o Worker do ffmpeg imediatamente (cancela a conversão em andamento). */
  terminate(): void {
    this.generation++;
    const ffmpeg = this.ffmpeg;
    this.ffmpeg = null;
    this.loading = null;
    if (ffmpeg) {
      try {
        ffmpeg.terminate();
      } catch {
        /* já encerrado */
      }
    }
  }
}
