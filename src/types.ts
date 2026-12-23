// Subset of yt-dlp's info dictionary used by the app.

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

export interface YtThumbnail {
  url?: string | null;
  width?: number | null;
  height?: number | null;
  id?: string | null;
}

export interface YtInfo {
  id: string;
  title?: string | null;
  duration?: number | null;
  thumbnail?: string | null;
  thumbnails?: YtThumbnail[] | null;
  uploader?: string | null;
  channel?: string | null;
  webpage_url?: string | null;
  extractor_key?: string | null;
  _type?: string | null;
  formats?: YtFormat[] | null;
}

export type VideoCodecFamily = 'h264' | 'av1' | 'other';

/** One MP4 quality ready to download (video-only or progressive). */
export interface Mp4Option {
  height: number;
  fps: number | null;
  /** e.g. "1080p60" */
  qualityLabel: string;
  /** e.g. "H.264 + AAC" */
  codecLabel: string;
  family: VideoCodecFamily;
  video: YtFormat;
  /** Separate audio track; null when the video already includes audio. */
  audio: YtFormat | null;
  /** true when video + audio must be merged with ffmpeg (-c copy). */
  needsMux: boolean;
  estimatedBytes: number | null;
}

/** Audio track picked as the source for MP3 conversion. */
export interface Mp3Source {
  format: YtFormat;
  /** true when the audio comes from a progressive MP4 (no audio-only track existed). */
  fromVideo: boolean;
  estimatedBytes: number | null;
}

export interface ProxyConfig {
  url: string;
  key: string;
}
