import type { TranscriptSegment } from './mediaTranscript';
import type { TrimRange } from './trimPlan';

// A new video made from earlier recordings (.specs/screen-recording.md →
// Make a video): the clips in order, each cut to its trim, optionally laid
// out vertical 9:16 for TikTok, Reels and Shorts, with captions burned in
// from the words heard on the device. One ffmpeg run, on Factiii's server
// (helpers/composeUpload.ts) or on the owner's runner
// (apps/runner/src/vault/recordingJobs.ts). Pure, so the tests cover it.

export const COMPOSE_MAX_CLIPS = 10;
/** The clips' kept time, in all. An encode costs CPU on the API box. */
export const COMPOSE_MAX_SECONDS = 10 * 60;
export const COMPOSE_TOO_LONG = `A new video can be at most ${COMPOSE_MAX_SECONDS / 60} minutes long. Trim the clips first.`;
/** The runner's ffmpeg draws no text (Homebrew's `ffmpeg` has no libass). */
export const RUNNER_NO_CAPTIONS =
  "This runner's ffmpeg cannot draw captions. On a Mac: brew install ffmpeg-full";

const VERTICAL = { width: 1080, height: 1920 };
const MAX_SIDE = 1920;
const FPS = 30;

/** What ffprobe says of one clip (`composeProbeArgs`). */
export type ComposeClipInfo = {
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
};

export type CaptionCue = { startSec: number; endSec: number; text: string };

/** ffprobe's JSON for one clip: its streams and length. */
export const composeProbeArgs = (file: string): string[] => [
  '-v',
  'error',
  '-show_entries',
  'stream=codec_type,width,height:format=duration',
  '-of',
  'json',
  file
];

export const parseComposeProbe = (json: string): ComposeClipInfo => {
  const parsed = JSON.parse(json) as {
    streams?: { codec_type?: string; width?: number; height?: number }[];
    format?: { duration?: string };
  };
  const video = parsed.streams?.find((s) => s.codec_type === 'video');
  const durationSec = Number(parsed.format?.duration);
  if (!video?.width || !video.height || !(durationSec > 0))
    throw new Error('A clip has no picture.');
  return {
    durationSec,
    width: video.width,
    height: video.height,
    hasAudio: !!parsed.streams?.some((s) => s.codec_type === 'audio')
  };
};

/** How long a clip runs once cut. */
export const clipSeconds = (
  info: ComposeClipInfo,
  trim: TrimRange | null
): number =>
  trim
    ? Math.max(0, Math.min(trim.endSec, info.durationSec) - trim.startSec)
    : info.durationSec;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Vertical is 1080×1920; otherwise the first clip's shape, its longer side
 *  at most 1920. Every clip is fitted into it. */
export const composeSize = (
  first: ComposeClipInfo,
  vertical: boolean
): { width: number; height: number } => {
  if (vertical) return VERTICAL;
  const scale = Math.min(1, MAX_SIDE / Math.max(first.width, first.height));
  return {
    width: even(first.width * scale),
    height: even(first.height * scale)
  };
};

const MAX_CUE_WORDS = 6;
const MAX_CUE_SECONDS = 2.5;
const MAX_GAP_SECONDS = 0.6;

type Word = { startSec: number; endSec: number; text: string };

/** A timed piece's words, its time shared out evenly (whisper times a
 *  phrase, the phone's recognizer a word). */
const wordsOf = (segment: TranscriptSegment): Word[] => {
  const words = segment.text.trim().split(/\s+/).filter(Boolean);
  const step = (segment.endSec - segment.startSec) / Math.max(1, words.length);
  return words.map((text, i) => ({
    text,
    startSec: segment.startSec + step * i,
    endSec: segment.startSec + step * (i + 1)
  }));
};

/** Short lines from words: a new one after a pause, a sentence's end, or
 *  MAX_CUE_WORDS words or MAX_CUE_SECONDS. */
const cuesOf = (words: Word[]): CaptionCue[] => {
  const cues: CaptionCue[] = [];
  let line: Word[] = [];
  const flush = () => {
    if (line.length === 0) return;
    cues.push({
      startSec: line[0].startSec,
      endSec: line[line.length - 1].endSec,
      text: line.map((w) => w.text).join(' ')
    });
    line = [];
  };
  for (const word of words) {
    const last = line[line.length - 1];
    if (
      last &&
      (line.length >= MAX_CUE_WORDS ||
        word.endSec - line[0].startSec > MAX_CUE_SECONDS ||
        word.startSec - last.endSec > MAX_GAP_SECONDS ||
        /[.?!]$/.test(last.text))
    )
      flush();
    line.push(word);
  }
  flush();
  return cues;
};

/**
 * The captions of the joined video. Each clip's words are on its own file's
 * timeline: only those inside its trim are kept, moved to where the clip
 * starts in the new video.
 */
export const captionCues = (
  clips: {
    info: ComposeClipInfo;
    trim: TrimRange | null;
    segments: TranscriptSegment[] | null;
  }[]
): CaptionCue[] => {
  let offset = 0;
  return clips.flatMap(({ info, trim, segments }) => {
    const start = trim?.startSec ?? 0;
    const length = clipSeconds(info, trim);
    const words = (segments ?? [])
      .flatMap(wordsOf)
      .filter((w) => w.startSec >= start && w.endSec <= start + length + 0.25)
      .map((w) => ({
        ...w,
        startSec: w.startSec - start + offset,
        endSec: Math.min(w.endSec - start, length) + offset
      }));
    offset += length;
    return cuesOf(words);
  });
};

const srtTime = (sec: number): string => {
  const ms = Math.max(0, Math.round(sec * 1000));
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
};

export const captionsSrt = (cues: CaptionCue[]): string =>
  cues
    .map(
      (cue, i) =>
        `${i + 1}\n${srtTime(cue.startSec)} --> ${srtTime(cue.endSec)}\n${cue.text}\n`
    )
    .join('\n');

// White bold words with a black outline, low in the picture but above the
// apps' own buttons on a vertical video. Sizes are on libass's 288-line canvas.
const captionStyle = (vertical: boolean) =>
  [
    'Bold=1',
    'PrimaryColour=&H00FFFFFF',
    'OutlineColour=&H00000000',
    'BorderStyle=1',
    'Outline=2',
    'Shadow=0',
    'Alignment=2',
    vertical ? 'FontSize=10' : 'FontSize=16',
    vertical ? 'MarginV=60' : 'MarginV=18'
  ].join(',');

/** A path inside a filtergraph's quoted option. */
const filterPath = (file: string) =>
  file.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:');

/**
 * One ffmpeg run: every clip cut, fitted into the output size (vertical:
 * over a blurred copy of itself; otherwise with black bars), at 30 fps with
 * a keyframe every second (so a later trim can stream-copy), joined, the
 * captions drawn from `srtFile`. A clip with no sound gets silence, as the
 * join needs one audio stream per clip.
 */
export const composeArgs = ({
  inputs,
  output,
  vertical,
  srtFile
}: {
  inputs: { file: string; info: ComposeClipInfo; trim: TrimRange | null }[];
  output: string;
  vertical: boolean;
  srtFile: string | null;
}): string[] => {
  const { width: W, height: H } = composeSize(inputs[0].info, vertical);
  const filters = inputs.map(({ info, trim }, i) => {
    const cut = trim
      ? `trim=start=${trim.startSec}:end=${trim.endSec},setpts=PTS-STARTPTS,`
      : '';
    const video = vertical
      ? `[${i}:v]${cut}fps=${FPS},split=2[b${i}][f${i}];` +
        `[b${i}]scale=${W / 4}:${H / 4}:force_original_aspect_ratio=increase,crop=${W / 4}:${H / 4},boxblur=8:2,scale=${W}:${H}[bb${i}];` +
        `[f${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff${i}];` +
        `[bb${i}][ff${i}]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[v${i}]`
      : `[${i}:v]${cut}fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${i}]`;
    const format =
      'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
    const audio = info.hasAudio
      ? `[${i}:a]${trim ? `atrim=start=${trim.startSec}:end=${trim.endSec},asetpts=PTS-STARTPTS,` : ''}${format}[a${i}]`
      : `anullsrc=r=48000:cl=stereo,atrim=0:${clipSeconds(info, trim)},${format}[a${i}]`;
    return `${video};${audio}`;
  });
  const pairs = inputs.map((_, i) => `[v${i}][a${i}]`).join('');
  const join = `${pairs}concat=n=${inputs.length}:v=1:a=1[vc][ac]`;
  const captions = srtFile
    ? `;[vc]subtitles=filename='${filterPath(srtFile)}':force_style='${captionStyle(vertical)}'[vo]`
    : '';
  return [
    '-v',
    'error',
    '-y',
    ...inputs.flatMap(({ file }) => ['-i', file]),
    '-filter_complex',
    `${filters.join(';')};${join}${captions}`,
    '-map',
    srtFile ? '[vo]' : '[vc]',
    '-map',
    '[ac]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-g',
    String(FPS),
    '-keyint_min',
    String(FPS),
    '-sc_threshold',
    '0',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    output
  ];
};

/** An encode of the whole length, with room for a slow box. */
export const composeTimeoutMs = (seconds: number): number =>
  Math.ceil((5 * 60 + seconds * 6) * 1000);
