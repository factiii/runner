import { CAPTION_FONT, captionTextEms } from './captionFont';
import { MAX_CUE_CHARS, type TranscriptSegment } from './mediaTranscript';
import {
  type ComposeOverlay,
  overlayFilters,
  type OverlayInput
} from './recordingOverlays';
import { type ComposeMark, markEvents } from './recordingText';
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
/** A split makes two clips, so it counts. */
export const COMPOSE_TOO_MANY = `A new video can have at most ${COMPOSE_MAX_CLIPS} clips. Remove one first.`;
/** A clip's loudness: 1 is as recorded, 0 silent, 2 twice as loud. */
export const COMPOSE_MAX_VOLUME = 2;
/** A runner from before a clip's sound could be set would drop the setting. */
export const RUNNER_NO_CLIP_SOUND =
  "This runner cannot change a clip's sound yet. Update the runner, or make the video on Factiii.";
/** The runner's ffmpeg draws no text (Homebrew's `ffmpeg` has no libass). */
export const RUNNER_NO_CAPTIONS =
  "This runner's ffmpeg cannot draw captions. On a Mac: brew install ffmpeg-full";

/** Factiii's server image has libass; a dev machine's Homebrew `ffmpeg` has
 *  none (`ffmpeg-full` does). */
export const SERVER_NO_CAPTIONS =
  "Factiii's server cannot draw captions right now. Turn Captions off, or make the video on Runner.";

/** A runner from before Fill would lay the video out as Fit. */
export const RUNNER_NO_FILL =
  'This runner cannot fill the tall frame yet. Update the runner, pick Fit, or make the video on Factiii.';

/** The runner's line when a video of a picked shape is asked of a runner
 *  that would lay it out as it always did. */
export const RUNNER_NO_SHAPE =
  'Your runner is too old to make a video of this shape. Update it, or pick Tall.';

/** What plays between a clip and the next (.specs/screen-recording.md →
 *  Make a video, "Transitions"): none is a cut. Each is one of ffmpeg's
 *  `xfade` transitions (`XFADE`). */
export const TRANSITIONS = [
  'fade',
  'fadeblack',
  'fadewhite',
  'slideleft',
  'slideright',
  'wipeleft',
  'wiperight',
  'zoom'
] as const;
export type TransitionType = (typeof TRANSITIONS)[number];
export type ClipTransition = { type: TransitionType; durationSec: number };
export const TRANSITION_SECONDS = { min: 0.2, max: 2, initial: 0.5 };
const XFADE: Record<TransitionType, string> = {
  fade: 'fade',
  fadeblack: 'fadeblack',
  fadewhite: 'fadewhite',
  slideleft: 'slideleft',
  slideright: 'slideright',
  wipeleft: 'wipeleft',
  wiperight: 'wiperight',
  zoom: 'zoomin'
};
/** A runner from before transitions would join the clips with cuts. */
export const RUNNER_NO_TRANSITIONS =
  'This runner cannot make transitions yet. Update the runner, set them to None, or make the video on Factiii.';

/** The sound laid under the clips (.specs/screen-recording.md → Make a
 *  video, "The audio row"): where it starts in the new video, the part of
 *  its file that plays (all of it when absent), its loudness and fades. */
export type ComposeAudio = {
  startSec: number;
  trim?: TrimRange | null;
  muted?: boolean;
  volume?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
};
export const COMPOSE_MAX_AUDIO = 10;
export const COMPOSE_MAX_FADE_SECONDS = 3;
export const COMPOSE_TOO_MANY_AUDIO = `A new video can have at most ${COMPOSE_MAX_AUDIO} sounds on its audio row. Remove one first.`;
/** A runner from before the audio row would make the video without it. */
export const RUNNER_NO_AUDIO =
  'This runner cannot add sound to a video yet. Update the runner, or remove the audio row.';
export const AUDIO_NO_SOUND = 'A file on the audio row has no sound.';
export const OVERLAY_NO_PICTURE = 'An overlay has no picture.';

const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

/**
 * Where each clip starts in the new video. A transition overlaps a clip
 * with the next, so the video is shorter by it; it is never longer than half
 * of either neighbour (`overlaps[i]` is the real length of clip i's
 * transition into clip i + 1, 0 for a cut). The server, the runner and the
 * editor's timeline all lay the clips out with this.
 */
export const composeTimeline = (
  lengths: number[],
  transitions: (ClipTransition | null | undefined)[] = []
): { starts: number[]; overlaps: number[]; totalSec: number } => {
  const overlaps = lengths.slice(0, -1).map((length, i) => {
    const asked = transitions[i]?.durationSec ?? 0;
    return ms(Math.max(0, Math.min(asked, length / 2, lengths[i + 1] / 2)));
  });
  const starts: number[] = [];
  let at = 0;
  lengths.forEach((length, i) => {
    starts.push(ms(at));
    at += length - (overlaps[i] ?? 0);
  });
  return { starts, overlaps, totalSec: ms(at) };
};

/**
 * When each clip's captions may show in the new video: its own span, less
 * half of the transition on either side. During a transition the outgoing
 * clip's lines show up to its midpoint and the incoming clip's after it, so
 * two clips' lines are never drawn at once (the saved file and the editor's
 * player both cut their cues with this).
 */
export const captionWindows = (
  lengths: number[],
  transitions: (ClipTransition | null | undefined)[] = []
): TrimRange[] => {
  const { starts, overlaps } = composeTimeline(lengths, transitions);
  return lengths.map((length, i) => ({
    startSec: ms(starts[i] + (overlaps[i - 1] ?? 0) / 2),
    endSec: ms(starts[i] + length - (overlaps[i] ?? 0) / 2)
  }));
};

/** Cues cut to a window: one that crosses an edge ends (or starts) there,
 *  one wholly outside is dropped. */
export const cuesWithin = <T extends { startSec: number; endSec: number }>(
  cues: T[],
  window: TrimRange
): T[] =>
  cues
    .map((cue) => ({
      ...cue,
      startSec: Math.max(cue.startSec, window.startSec),
      endSec: Math.min(cue.endSec, window.endSec)
    }))
    .filter((cue) => cue.endSec > cue.startSec);

/** Spans joined where they touch or overlap, in order: when ANY sound of
 *  the audio rows plays (the clips' sound is turned down once then, however
 *  many are stacked). */
export const joinSpans = (spans: TrimRange[]): TrimRange[] =>
  [...spans]
    .sort((a, b) => a.startSec - b.startSec)
    .reduce<TrimRange[]>((joined, span) => {
      const last = joined[joined.length - 1];
      if (last && span.startSec <= last.endSec)
        last.endSec = Math.max(last.endSec, span.endSec);
      else joined.push({ ...span });
      return joined;
    }, []);

/** After the mix, so stacked sounds do not clip: ffmpeg's `alimiter` just
 *  under full scale, its automatic level off (levels stay what was set). */
const LIMITER = 'alimiter=limit=0.95:level=disabled';

/** The part of an audio row's sound that is heard: from its start to its
 *  cut's end or the video's, whichever is first; null when none of it is
 *  (muted, silent, or it starts past the end). `fromSec` is where in its
 *  own file that part begins. */
export const audioSpan = (
  item: ComposeAudio,
  fileSec: number,
  totalSec: number
): { startSec: number; endSec: number; fromSec: number } | null => {
  if (item.muted || item.volume === 0) return null;
  const fromSec = Math.min(item.trim?.startSec ?? 0, fileSec);
  const length = Math.min(item.trim?.endSec ?? fileSec, fileSec) - fromSec;
  const endSec = Math.min(item.startSec + length, totalSec);
  return endSec - item.startSec > 0
    ? { startSec: ms(item.startSec), endSec: ms(endSec), fromSec: ms(fromSec) }
    : null;
};

/** The new video's shape, a ratio of whole numbers: 16:9, 9:16, 1:1, or any
 *  other the person types (`shapeAllowed`). */
export type ComposeShape = { w: number; h: number };
export const SHAPE_PRESETS = {
  wide: { w: 16, h: 9 },
  tall: { w: 9, h: 16 },
  square: { w: 1, h: 1 }
} satisfies Record<string, ComposeShape>;
export const SHAPE_MAX_PART = 99;
/** No wider than 4:1, no taller than 1:4. */
export const SHAPE_MAX_RATIO = 4;
export const SHAPE_OUT_OF_RANGE = `A shape is two whole numbers from 1 to ${SHAPE_MAX_PART}, between 1:${SHAPE_MAX_RATIO} and ${SHAPE_MAX_RATIO}:1.`;

const part = (n: number) =>
  Number.isInteger(n) && n >= 1 && n <= SHAPE_MAX_PART;
export const shapeAllowed = ({ w, h }: ComposeShape): boolean =>
  part(w) && part(h) && w / h <= SHAPE_MAX_RATIO && h / w <= SHAPE_MAX_RATIO;
export const sameShape = (a: ComposeShape, b: ComposeShape): boolean =>
  a.w * b.h === b.w * a.h;

const LONG_SIDE = 1920;
const SHORT_SIDE = 1080;
const MIN_SIDE = 270;

/** The size of a video of this shape: as big as fits 1920 on its longer
 *  side and 1080 on its shorter (16:9 is 1920×1080, 9:16 1080×1920, 1:1
 *  1080×1080, 1:4 480×1920), each side even, as H.264 needs. A ratio past
 *  the allowed range is drawn at the range's end. */
export const shapeSize = ({
  w,
  h
}: ComposeShape): { width: number; height: number } => {
  const ratio = Math.min(SHAPE_MAX_RATIO, Math.max(1 / SHAPE_MAX_RATIO, w / h));
  const wide = ratio >= 1;
  const long = Math.min(LONG_SIDE, SHORT_SIDE * (wide ? ratio : 1 / ratio));
  const short = Math.max(MIN_SIDE, long / (wide ? ratio : 1 / ratio));
  const side = (n: number) => Math.round(n / 2) * 2;
  return wide
    ? { width: side(long), height: side(short) }
    : { width: side(short), height: side(long) };
};

/** How a video uses its frame, whatever its shape (the name is from when
 *  only a vertical one had the choice): `fit` shows the whole clip over
 *  a blurred copy of itself; `fill` zooms it to fill the frame, cropping what
 *  does not fit. */
export const VERTICAL_MODES = ['fit', 'fill'] as const;
export type VerticalMode = (typeof VERTICAL_MODES)[number];

/** Fit's backdrop: the clip shrunk by `shrink`, box-blurred by `blur` px,
 *  then stretched over the frame. The editor's preview draws the same. */
export const VERTICAL_BACKDROP = { shrink: 4, blur: 8 };

/**
 * Fill: the part of a clip the frame keeps, as fractions of the clip's
 * own picture. The clip is zoomed until it covers the frame, so one axis is
 * kept whole and the other cropped; `crop` (0 to 1, 0.5 the middle) is where
 * the kept part sits along the cropped axis. The plan's crop and the
 * editor's box are both this.
 */
export const fillBox = (
  source: { width: number; height: number },
  frame: { width: number; height: number },
  crop = 0.5
): { left: number; top: number; width: number; height: number } => {
  const wider = source.width / source.height / (frame.width / frame.height);
  return wider >= 1
    ? { left: (1 - 1 / wider) * crop, top: 0, width: 1 / wider, height: 1 }
    : { left: 0, top: (1 - wider) * crop, width: 1, height: wider };
};

/** `ffmpeg` with these lists its filters. */
export const FFMPEG_FILTERS_ARGS = ['-hide_banner', '-filters'];
/** Whether an ffmpeg that listed `filters` can draw captions (libass's
 *  `subtitles` filter). Asked by the runner and the server before an encode,
 *  so the person is told instead of the encode failing. */
export const listsCaptionFilter = (filters: string): boolean =>
  /\ssubtitles\s/.test(filters);

const MAX_SIDE = 1920;
const FPS = 30;
/** Two pictures' width over height this close are one shape. */
export const SAME_SHAPE = 0.01;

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

export const parseComposeProbe = (
  json: string,
  // true: a sound of the audio row; 'image': an overlay's still picture.
  sound: boolean | 'image' = false
): ComposeClipInfo => {
  const parsed = JSON.parse(json) as {
    streams?: { codec_type?: string; width?: number; height?: number }[];
    format?: { duration?: string };
  };
  const video = parsed.streams?.find((s) => s.codec_type === 'video');
  const durationSec = Number(parsed.format?.duration);
  // An overlay's image: a picture and no length.
  if (sound === 'image') {
    if (!video?.width || !video.height) throw new Error(OVERLAY_NO_PICTURE);
    return {
      durationSec: 0,
      width: video.width,
      height: video.height,
      hasAudio: false
    };
  }
  // The audio row's file: a sound, with a picture or without.
  if (sound) {
    if (
      !(durationSec > 0) ||
      !parsed.streams?.some((s) => s.codec_type === 'audio')
    )
      throw new Error(AUDIO_NO_SOUND);
    return { durationSec, width: 0, height: 0, hasAudio: true };
  }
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

/** The shape a request asks for: its `shape`; from an app from before
 *  shapes, tall when `vertical`, else none (the first clip's own). */
export const askedShape = (
  vertical: boolean,
  shape?: ComposeShape
): ComposeShape | null => shape ?? (vertical ? SHAPE_PRESETS.tall : null);

/** The new video's size: its shape's (`shapeSize`); with none, the first
 *  clip's shape, its longer side
 *  at most 1920. Every clip is fitted into it. */
export const composeSize = (
  first: ComposeClipInfo,
  vertical: boolean,
  shape?: ComposeShape
): { width: number; height: number } => {
  const asked = askedShape(vertical, shape);
  if (asked) return shapeSize(asked);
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
const LONGEST_WORD = new RegExp(`.{1,${MAX_CUE_CHARS}}`, 'gu');

/** A timed piece's words, its time shared out evenly (whisper times a
 *  phrase, the phone's recognizer a word). */
const wordsOf = (segment: TranscriptSegment): Word[] => {
  // A run of letters with no space (a language written without them) longer
  // than a line may be is several words, so a line is never refused
  // (`captionSegmentsSchema`).
  const words = segment.text
    .trim()
    .split(/\s+/)
    .flatMap((word) => word.match(LONGEST_WORD) ?? []);
  const step = (segment.endSec - segment.startSec) / Math.max(1, words.length);
  return words.map((text, i) => ({
    text,
    startSec: segment.startSec + step * i,
    endSec: segment.startSec + step * (i + 1)
  }));
};

/** Short lines from words: a new one after a pause, a sentence's end, or
 *  MAX_CUE_WORDS words or MAX_CUE_SECONDS, or when the next word would
 *  make it longer than MAX_CUE_CHARS. */
const cuesOf = (words: Word[]): CaptionCue[] => {
  const cues: CaptionCue[] = [];
  let line: Word[] = [];
  // The line's letters with the spaces between its words and after it.
  const letters = () => line.reduce((sum, w) => sum + w.text.length + 1, 0);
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
        letters() + word.text.length > MAX_CUE_CHARS ||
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

/** A whole video's caption lines, on its own timeline, cut the one way
 *  (`cuesOf`) whatever is later trimmed from it: the editor lists these, a
 *  person edits them, and they are sent as they are (`captionLines`). */
export const sourceLines = (segments: TranscriptSegment[]): CaptionCue[] =>
  cuesOf(segments.flatMap(wordsOf));

/**
 * The captions of the joined video. Each clip's words are on its own file's
 * timeline: only those inside its trim are kept, moved to where the clip
 * starts in the new video (`composeTimeline`: earlier by the transitions
 * before it). With `lines` the segments are caption lines
 * already (`sourceLines`, edited or not): each is drawn as sent, never cut
 * into words again, where its middle is inside the trim.
 */
export const captionCues = (
  clips: {
    info: ComposeClipInfo;
    trim: TrimRange | null;
    segments: TranscriptSegment[] | null;
    transition?: ClipTransition | null;
  }[],
  lines = false
): CaptionCue[] => {
  // Where each clip starts: a transition into it brings it earlier.
  const lengths = clips.map(({ info, trim }) => clipSeconds(info, trim));
  const transitions = clips.map((clip) => clip.transition);
  const { starts } = composeTimeline(lengths, transitions);
  // During a transition only one clip's lines show: see captionWindows.
  const windows = captionWindows(lengths, transitions);
  return clips.flatMap(({ info, trim, segments }, i) => {
    const offset = starts[i];
    const start = trim?.startSec ?? 0;
    const length = clipSeconds(info, trim);
    if (lines) {
      const cues = (segments ?? [])
        .filter((line) => {
          const middle = (line.startSec + line.endSec) / 2;
          return line.text.trim() && middle >= start && middle < start + length;
        })
        .map((line) => ({
          text: line.text.trim(),
          startSec: Math.max(0, line.startSec - start) + offset,
          endSec: Math.min(line.endSec - start, length) + offset
        }));
      return cuesWithin(cues, windows[i]);
    }
    const words = (segments ?? [])
      .flatMap(wordsOf)
      .filter((w) => w.startSec >= start && w.endSec <= start + length + 0.25)
      .map((w) => ({
        ...w,
        startSec: w.startSec - start + offset,
        endSec: Math.min(w.endSec - start, length) + offset
      }));
    return cuesWithin(cuesOf(words), windows[i]);
  });
};

/** The caption's sizes are in lines of a canvas this many tall, whatever
 *  the video's size (what libass draws an SRT on, kept as the unit). */
export const CAPTION_CANVAS_LINES = 288;
const CAPTION = {
  // The font on a wide frame, and as a share of a narrow frame's width
  // (in lines of its height: 18 × width / height).
  fontSize: 16,
  fontPerWidth: 18,
  minFontSize: 5,
  fontPerOutline: 8,
  // From the bottom: low on a wide or square frame; on a 9:16 one (and
  // taller) above the apps' own buttons.
  marginV: 18,
  tallMarginV: 60
};
const TALL_RATIO = 16 / 9;

/** The caption's font size, its distance from the bottom and its outline,
 *  in canvas lines, for a frame of this shape (none: a wide one's). The font
 *  is a wide frame's unless the frame is too narrow for it, then a share of
 *  the width (9:16 comes to 10, 1:4 to 5), and libass wraps the line. The
 *  editor's preview draws its words by the same. */
export const captionLook = (shape: ComposeShape | null) => {
  const { w, h } = shape ?? SHAPE_PRESETS.wide;
  const tall = Math.min(1, Math.max(0, (h / w - 1) / (TALL_RATIO - 1)));
  const fontSize = Math.max(
    CAPTION.minFontSize,
    Math.min(CAPTION.fontSize, Math.round((CAPTION.fontPerWidth * w) / h))
  );
  return {
    fontSize,
    marginV: Math.round(
      CAPTION.marginV + (CAPTION.tallMarginV - CAPTION.marginV) * tall
    ),
    // An eighth of the letters: a narrow frame's small words keep a thin edge.
    outline: fontSize / CAPTION.fontPerOutline
  };
};

/** The widest a caption line may be, as a share of the frame's width. */
const CAPTION_MAX_WIDTH = 0.9;

/** A caption in a frame's own pixels: what the saved video's ASS style says
 *  and what the editor's preview draws, one set of numbers. `fontSize` is
 *  libass's (ascent + descent, so also the line's height), `em` the same
 *  font as a CSS size. */
export const captionBox = (size: { width: number; height: number }) => {
  const look = captionLook({ w: size.width, h: size.height });
  const px = (lines: number) => (lines / CAPTION_CANVAS_LINES) * size.height;
  const fontSize = Math.round(px(look.fontSize));
  const { ascent, descent, unitsPerEm } = CAPTION_FONT;
  return {
    fontSize,
    em: (fontSize * unitsPerEm) / (ascent + descent),
    /** From the frame's bottom to the last line's bottom. */
    marginV: Math.round(px(look.marginV)),
    /** From a line's bottom up to its baseline. */
    descent: (fontSize * descent) / (ascent + descent),
    outline: Math.round(px(look.outline) * 10) / 10,
    maxWidth: size.width * CAPTION_MAX_WIDTH
  };
};

/** A caption's text as the lines it is drawn in: broken between words where
 *  the next would pass the frame's width (the font's own widths,
 *  captionFont.ts), and a word wider than that on its own between its
 *  letters. The breaks are sent to the renderer, which never wraps, so the
 *  preview and the saved video break alike. */
export const captionLines = (
  text: string,
  size: { width: number; height: number }
): string[] => {
  const { em, maxWidth } = captionBox(size);
  const fits = (line: string) => captionTextEms(line) * em <= maxWidth;
  // A word as the pieces that fit a line: itself, unless it is too wide.
  const pieces = (word: string) => {
    const cut = [''];
    for (const letter of word) {
      const piece = cut[cut.length - 1];
      if (!piece || fits(piece + letter)) cut[cut.length - 1] = piece + letter;
      else cut.push(letter);
    }
    return cut;
  };
  const lines: string[] = [];
  for (const word of text.split(/\s+/).filter(Boolean).flatMap(pieces)) {
    const last = lines[lines.length - 1];
    if (last && fits(`${last} ${word}`))
      lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
};

const assTime = (sec: number): string => {
  const cs = Math.max(0, Math.round(sec * 100));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(cs / 360_000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
};

/** The captions as an ASS file for a video of this size: white bold words
 *  with a black outline, centred low in the picture (above the apps' own
 *  buttons on a tall one), in the frame's own pixels, each line broken
 *  here (`captionLines`; WrapStyle 2: the renderer breaks nothing). */
export const captionsAss = (
  cues: CaptionCue[],
  size: { width: number; height: number },
  // Text and stickers (recordingText.ts), drawn under the captions, and
  // the video's length, which ends them.
  marks: ComposeMark[] = [],
  totalSec = Infinity
): string => {
  const box = captionBox(size);
  // No override tags from a person's text.
  const plain = (line: string) => line.replace(/[{}\\]/g, '');
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${size.width}`,
    `PlayResY: ${size.height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${CAPTION_FONT.family},${box.fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,${box.outline},0,2,0,0,${box.marginV},1`,
    // Text and stickers: the same font, placed by each event.
    `Style: Mark,${CAPTION_FONT.family},${box.fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...markEvents(marks, size, totalSec),
    // A layer up: a caption is over any text or sticker.
    ...cues.map(
      (cue) =>
        `Dialogue: 1,${assTime(cue.startSec)},${assTime(cue.endSec)},Default,,0,0,0,,${captionLines(plain(cue.text), size).join('\\N')}`
    ),
    ''
  ].join('\n');
};

/** Every sound as 48 kHz stereo. A one-channel sound is kept as it is and
 *  then put whole on both sides (`pan`: a channel the sound has not is left
 *  out, so two channels pass unchanged), as ffmpeg's own mono to stereo is
 *  3 dB quieter; more than two are mixed down to two as before. */
const AUDIO_FORMAT =
  'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono|stereo,' +
  'pan=stereo|FL=FL+FC|FR=FR+FC';

/** A path inside a filtergraph's quoted option. */
const filterPath = (file: string) =>
  file.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:');

/**
 * One ffmpeg run: every clip cut, fitted into the output size (vertical:
 * over a blurred copy of itself, or with `fill` zoomed to cover the frame
 * and cropped at each clip's `crop`; otherwise with black bars), at 30 fps with
 * a keyframe every second (so a later trim can stream-copy), joined, the
 * captions drawn from `captionsFile` (`captionsAss`, in the font of
 * `fontsDir` where the machine has no DejaVu Sans of its own). A clip with no sound, or a muted one, gets
 * silence, as the join needs one audio stream per clip; `volume` (1 when
 * absent) scales a clip's own sound. A clip's `transition` blends it into
 * the next (`xfade`, the sound cross-faded), and `audio` is mixed under the
 * clips' sound.
 */
export const composeArgs = ({
  inputs,
  output,
  vertical,
  shape,
  fill,
  captionsFile,
  fontsDir,
  audio = [],
  duck = 1,
  overlays = []
}: {
  inputs: {
    file: string;
    info: ComposeClipInfo;
    trim: TrimRange | null;
    muted?: boolean;
    volume?: number;
    /** Fill only: where the kept part sits (`fillBox`); the middle if absent. */
    crop?: number;
    /** What plays between this clip and the next; a cut when absent. */
    transition?: ClipTransition | null;
  }[];
  /** The audio row: each sound's file, how long it runs, and where it goes. */
  audio?: (ComposeAudio & { file: string; durationSec: number })[];
  /** The clips' own loudness while a sound of the audio row plays (1 when
   *  absent: as it is). */
  duck?: number;
  /** The overlay layer (recordingOverlays.ts): each overlay's file and what
   *  ffprobe says of it; `image`, a still picture. A video overlay's sound
   *  is mixed as the audio rows' are. */
  overlays?: (ComposeOverlay & {
    file: string;
    info: ComposeClipInfo;
    image?: boolean;
  })[];
  output: string;
  /** From an app from before shapes: tall, or (false) the first clip's own
   *  shape with black around a clip of another. */
  vertical: boolean;
  /** The new video's shape; every clip is fitted into it, or fills it. */
  shape?: ComposeShape;
  /** A video of an asked shape zoomed to fill its frame, not fitted inside. */
  fill?: boolean;
  captionsFile: string | null;
  /** The folder holding the caption font's file (captionFont.ts). */
  fontsDir?: string;
}): string[] => {
  const asked = askedShape(vertical, shape);
  const { width: W, height: H } = composeSize(inputs[0].info, vertical, shape);
  const { shrink, blur } = VERTICAL_BACKDROP;
  // The backdrop's small copy, each side even.
  const small = `${even(W / shrink)}:${even(H / shrink)}`;
  const lengths = inputs.map(({ info, trim }) => clipSeconds(info, trim));
  const timeline = composeTimeline(
    lengths,
    inputs.map((input) => input.transition)
  );
  // With a transition every clip is made exactly its length, picture and
  // sound, on one timebase: `xfade` is placed by time.
  const blended = timeline.overlaps.some((overlap) => overlap > 0);
  const filters = inputs.map(({ info, trim, muted, volume = 1, crop }, i) => {
    const exact = ms(lengths[i]);
    const cut = trim
      ? `trim=start=${trim.startSec}:end=${trim.endSec},setpts=PTS-STARTPTS,`
      : '';
    const from = `[${i}:v]${cut}fps=${FPS},`;
    const done = `setsar=1,format=yuv420p${blended ? `,tpad=stop_mode=clone:stop_duration=1,trim=duration=${exact},settb=AVTB` : ''}[v${i}]`;
    const layout = () => {
      if (!asked)
        return (
          `${from}scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
          `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,${done}`
        );
      // A clip of the frame's own shape fills it either way.
      if (Math.abs(info.width / info.height - W / H) < SAME_SHAPE)
        return `${from}scale=${W}:${H},${done}`;
      if (fill) {
        // Zoomed to cover the frame, then the part `fillBox` keeps.
        const kept = fillBox(info, { width: W, height: H }, crop);
        const x = Math.round((kept.left / kept.width) * W);
        const y = Math.round((kept.top / kept.height) * H);
        return (
          `${from}scale=${W}:${H}:force_original_aspect_ratio=increase,` +
          `crop=${W}:${H}:${x}:${y},${done}`
        );
      }
      return (
        `${from}split=2[b${i}][f${i}];` +
        `[b${i}]scale=${small}:force_original_aspect_ratio=increase,crop=${small},boxblur=${blur}:2,scale=${W}:${H}[bb${i}];` +
        `[f${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff${i}];` +
        `[bb${i}][ff${i}]overlay=(W-w)/2:(H-h)/2,${done}`
      );
    };
    const video = layout();
    const format = `${AUDIO_FORMAT}${blended ? `,apad=whole_dur=${exact},atrim=0:${exact}` : ''}`;
    const gain = volume === 1 ? '' : `volume=${volume},`;
    const audio =
      info.hasAudio && !muted && volume > 0
        ? `[${i}:a]${trim ? `atrim=start=${trim.startSec}:end=${trim.endSec},asetpts=PTS-STARTPTS,` : ''}${gain}${format}[a${i}]`
        : `anullsrc=r=48000:cl=stereo,atrim=0:${clipSeconds(info, trim)},${format}[a${i}]`;
    return `${video};${audio}`;
  });
  const pairs = inputs.map((_, i) => `[v${i}][a${i}]`).join('');
  // Cuts only: one concat. With a transition: clip by clip, a cut a concat
  // of two and a transition an `xfade` with the sound cross-faded over the
  // same span.
  const joinBlended = () => {
    const last = inputs.length - 1;
    return inputs
      .slice(1)
      .map((_, n) => {
        const i = n + 1;
        const [v, a] = n === 0 ? ['v0', 'a0'] : [`x${n}`, `y${n}`];
        const [vo, ao] = i === last ? ['vc', 'ac'] : [`x${i}`, `y${i}`];
        const overlap = timeline.overlaps[n];
        const type = inputs[n].transition?.type;
        return overlap > 0 && type
          ? `[${v}][v${i}]xfade=transition=${XFADE[type]}:duration=${overlap}:offset=${timeline.starts[i]}[${vo}];` +
              `[${a}][a${i}]acrossfade=d=${overlap}:c1=tri:c2=tri[${ao}]`
          : `[${v}][v${i}]concat=n=2:v=1:a=0,settb=AVTB[${vo}];` +
              `[${a}][a${i}]concat=n=2:v=0:a=1[${ao}]`;
      })
      .join(';');
  };
  const join = blended
    ? joinBlended()
    : `${pairs}concat=n=${inputs.length}:v=1:a=1[vc][ac]`;
  // The audio row: each sound cut, set to its loudness and fades, delayed to
  // its place and mixed under the clips' own sound at the levels set
  // (`normalize=0`), which is turned down while any plays (`duck`, once
  // however many are stacked: `joinSpans`). Sounds may overlap (the editor's
  // audio rows), so a limiter ends the mix. The video's length stays the
  // clips': `duration=first`.
  const placed: OverlayInput[] = overlays.map((overlay, j) => ({
    ...overlay,
    input: inputs.length + audio.length + j,
    image: !!overlay.image,
    source: overlay.info,
    hasAudio: overlay.info.hasAudio,
    durationSec: overlay.info.durationSec
  }));
  const heard = [
    ...audio.map((item, j) => ({ item, input: inputs.length + j })),
    // A video overlay's own sound, for the part of it that shows.
    ...placed
      .filter((overlay) => overlay.hasAudio)
      .map((item) => ({ item, input: item.input }))
  ].flatMap(({ item, input }, j) => {
    const span = audioSpan(item, item.durationSec, timeline.totalSec);
    return span ? [{ item, span, input, j }] : [];
  });
  const mix = () => {
    if (heard.length === 0) return '';
    const ducked =
      duck < 1
        ? `[ac]${joinSpans(heard.map(({ span }) => span))
            .map(
              (span) =>
                `volume=${duck}:enable='between(t,${span.startSec},${span.endSec})'`
            )
            .join(',')}[ad];`
        : '';
    const sounds = heard.map(({ item, span, input, j }) => {
      const length = ms(span.endSec - span.startSec);
      const fadeIn = Math.min(item.fadeInSec ?? 0, length);
      const fadeOut = Math.min(item.fadeOutSec ?? 0, length);
      return (
        `[${input}:a]atrim=start=${span.fromSec}:end=${ms(span.fromSec + length)},asetpts=PTS-STARTPTS,` +
        (item.volume !== undefined && item.volume !== 1
          ? `volume=${item.volume},`
          : '') +
        (fadeIn > 0 ? `afade=t=in:st=0:d=${fadeIn},` : '') +
        (fadeOut > 0
          ? `afade=t=out:st=${ms(length - fadeOut)}:d=${fadeOut},`
          : '') +
        `${AUDIO_FORMAT},adelay=${Math.round(span.startSec * 1000)}:all=1[m${j}]`
      );
    });
    return `;${ducked}${sounds.join(';')};[${duck < 1 ? 'ad' : 'ac'}]${heard.map(({ j }) => `[m${j}]`).join('')}amix=inputs=${heard.length + 1}:normalize=0:duration=first:dropout_transition=0,${LIMITER}[ao]`;
  };
  // Over the joined clips, under the captions.
  const over = overlayFilters(
    placed,
    { width: W, height: H },
    FPS,
    timeline.totalSec,
    'vc'
  );
  const captions = captionsFile
    ? `;[${over.out}]subtitles=filename='${filterPath(captionsFile)}'${fontsDir ? `:fontsdir='${filterPath(fontsDir)}'` : ''}[vo]`
    : '';
  return [
    '-v',
    'error',
    '-y',
    ...[...inputs, ...audio].flatMap(({ file }) => ['-i', file]),
    // An image is one picture shown for as long as the video runs.
    ...overlays.flatMap(({ file, image }) =>
      image
        ? [
            '-loop',
            '1',
            '-framerate',
            String(FPS),
            '-t',
            String(timeline.totalSec),
            '-i',
            file
          ]
        : ['-i', file]
    ),
    '-filter_complex',
    `${filters.join(';')};${join}${over.filters && `;${over.filters}`}${captions}${mix()}`,
    '-map',
    captionsFile ? '[vo]' : `[${over.out}]`,
    '-map',
    heard.length ? '[ao]' : '[ac]',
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
