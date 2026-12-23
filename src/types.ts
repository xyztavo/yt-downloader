// Tipos do subconjunto do dicionário de informações do yt-dlp que usamos.

export interface YtFormat {
  format_id: string;
  ext?: string | null;
  vcodec?: string | null;
  acodec?: string | null;
  height?: number | null;
  width?: number | null;
  fps?: number | null;
  tbr?: number | null;
  abr?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  protocol?: string | null;
  format_note?: string | null;
  audio_channels?: number | null;
  dynamic_range?: string | null;
  resolution?: string | null;
}

export interface YtInfo {
  id: string;
  title?: string | null;
  duration?: number | null;
  thumbnail?: string | null;
  uploader?: string | null;
  channel?: string | null;
  webpage_url?: string | null;
  extractor_key?: string | null;
  _type?: string | null;
  formats?: YtFormat[] | null;
}

export type VideoCodecFamily = 'h264' | 'av1' | 'other';

/** Uma qualidade de vídeo MP4 pronta para baixar (vídeo sozinho ou já com áudio). */
export interface Mp4Option {
  height: number;
  fps: number | null;
  /** Ex.: "1080p60" */
  qualityLabel: string;
  /** Ex.: "H.264 + AAC" */
  codecLabel: string;
  family: VideoCodecFamily;
  video: YtFormat;
  /** Faixa de áudio separada; null quando o vídeo já vem com áudio (progressivo). */
  audio: YtFormat | null;
  /** true quando é preciso juntar vídeo + áudio com ffmpeg (-c copy). */
  needsMux: boolean;
  estimatedBytes: number | null;
}

/** Faixa de áudio escolhida como fonte para converter em MP3. */
export interface Mp3Source {
  format: YtFormat;
  /** true quando o áudio foi extraído de um MP4 progressivo (não havia faixa só de áudio). */
  fromVideo: boolean;
  estimatedBytes: number | null;
}

export interface ProxyConfig {
  url: string;
  key: string;
}
