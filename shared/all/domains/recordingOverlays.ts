import type { TrimRange } from './trimPlan';

// The overlay layer of a made video (.specs/screen-recording.md → Make a
// video, "Overlays"): a video or an image drawn over the clips for a span of
// the new video, in a box given as fractions of the frame, so one overlay
// reads the same on every shape. Pure: the editor's player places its
// elements with `overlayBox`, and the server and the runner draw the same
// box with ffmpeg (`overlayFilters`, called by `composeArgs`).

export const OVERLAY_SHAPES = ['rect', 'rounded', 'circle'] as const;
export type OverlayShape = (typeof OVERLAY_SHAPES)[number];

/** Overlays in one video (three rows in the editor). */
export const COMPOSE_MAX_OVERLAYS = 6;
export const COMPOSE_TOO_MANY_OVERLAYS = `A video takes at most ${COMPOSE_MAX_OVERLAYS} overlays.`;
export const RUNNER_NO_OVERLAYS =
  'This runner cannot draw overlays on a video yet. Update the runner, or remove the overlays.';
export const OVERLAY_MAX_FADE_SECONDS = 1;
/** An overlay's width, as a part of the frame's. */
export const OVERLAY_WIDTH = { min: 0.05, max: 1, initial: 0.3 };
/** How long an image stays until its end is dragged. */
export const OVERLAY_IMAGE_SECONDS = 3;
/** A rounded overlay's corner, as a part of its shorter side. */
const ROUND = 0.12;
/** The border's width, as a part of the frame's shorter side. */
const BORDER = 0.006;

/** An overlay but for where its file is. `x`, `y` (its top left corner) and
 *  `w` are parts of the frame's width and height; its height follows its
 *  file's shape (a circle is the middle square of its file). `trim` is a
 *  video's kept part on its own file; an image shows for `lengthSec`. Later
 *  in the list is drawn on top. */
export type ComposeOverlay = {
  startSec: number;
  trim?: TrimRange | null;
  lengthSec?: number;
  x: number;
  y: number;
  w: number;
  shape?: OverlayShape;
  /** 0 to 1; 1 when absent. */
  opacity?: number;
  /** A thin white line around it. */
  border?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
  /** A video's own sound: on, at 1, when absent. */
  muted?: boolean;
  volume?: number;
};

type Size = { width: number; height: number };

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** An overlay's box in the frame's pixels (sides even, as the encoder
 *  wants), with its corner's radius and its border's width. */
export const overlayBox = (
  overlay: Pick<ComposeOverlay, 'x' | 'y' | 'w' | 'shape' | 'border'>,
  source: Size,
  frame: Size
) => {
  const width = even(overlay.w * frame.width);
  const height =
    overlay.shape === 'circle'
      ? width
      : even((width * source.height) / source.width);
  const radius = {
    rect: 0,
    rounded: Math.round(Math.min(width, height) * ROUND),
    circle: width / 2
  }[overlay.shape ?? 'rect'];
  return {
    x: Math.round(overlay.x * frame.width),
    y: Math.round(overlay.y * frame.height),
    width,
    height,
    radius,
    border: overlay.border
      ? even(Math.min(frame.width, frame.height) * BORDER)
      : 0
  };
};

/** The widest an overlay may be so it stays inside the frame below and to
 *  the right of its corner, and its corner moved so it does (the editor's
 *  drag and resize end here). */
export const overlayInside = <T extends Pick<ComposeOverlay, 'x' | 'y' | 'w'>>(
  overlay: T,
  // Height over width, of the overlay as drawn and of the frame.
  ratio: number,
  frame: Size
): T => {
  // Its height as a part of the frame's, for a width of 1.
  const tall = (ratio * frame.width) / frame.height;
  // No narrowest here: a resize has its own (editorOverlay.ts), and a
  // sticker smaller than that must keep its size when it is only moved.
  const w = Math.min(OVERLAY_WIDTH.max, 1 / tall, overlay.w);
  const fit = (value: number, size: number) =>
    ms(Math.min(1 - size, Math.max(0, value)));
  return {
    ...overlay,
    w: ms(w),
    x: fit(overlay.x, w),
    y: fit(overlay.y, w * tall)
  };
};

/** When an overlay shows in the new video and where that part begins in its
 *  own file; null when none of it does. `fileSec` is a video's length (an
 *  image has none: it shows for `lengthSec`). */
export const overlaySpan = (
  overlay: Pick<ComposeOverlay, 'startSec' | 'trim' | 'lengthSec'>,
  fileSec: number | null,
  totalSec: number
): { startSec: number; endSec: number; fromSec: number } | null => {
  const fromSec =
    fileSec === null ? 0 : Math.min(overlay.trim?.startSec ?? 0, fileSec);
  const length =
    fileSec === null
      ? (overlay.lengthSec ?? OVERLAY_IMAGE_SECONDS)
      : Math.min(overlay.trim?.endSec ?? fileSec, fileSec) - fromSec;
  const endSec = Math.min(overlay.startSec + length, totalSec);
  return endSec - overlay.startSec > 0
    ? {
        startSec: ms(overlay.startSec),
        endSec: ms(endSec),
        fromSec: ms(fromSec)
      }
    : null;
};

/** An overlay with its file: which ffmpeg input it is, whether that is a
 *  still image, its picture's size and (a video) its length and whether it
 *  has sound. */
export type OverlayInput = ComposeOverlay & {
  input: number;
  image: boolean;
  source: Size;
  durationSec: number;
  hasAudio: boolean;
};

// A shape's alpha, drawn once (one frame, repeated by `alphamerge`): 255
// inside a rectangle of rounded corners, a soft pixel at its edge. A circle
// is the same with the radius half the side.
const mask = (width: number, height: number, radius: number, name: string) =>
  `color=c=black:s=${width}x${height}:r=1,trim=end_frame=1,format=gray,` +
  `geq=lum='255*clip(${radius}-hypot(max(abs(X-${width / 2}+0.5)-${width / 2 - radius}\\,0)\\,max(abs(Y-${height / 2}+0.5)-${height / 2 - radius}\\,0))+0.5\\,0\\,1)'[${name}]`;

/**
 * The overlays drawn on the joined clips (`from`), in order, each for its
 * span only. A video overlay is cut to its part and moved to its start, an
 * image is one looped input; each is scaled to its box (a circle from the
 * middle square of its file), given its shape by an alpha mask drawn once,
 * its opacity and fades on the alpha, and laid on with `overlay`. A border
 * is the same shape in white, a little larger, under it. Returns the
 * filters and the label of the result; '' and `from` with nothing to draw.
 */
export const overlayFilters = (
  overlays: OverlayInput[],
  frame: Size,
  fps: number,
  totalSec: number,
  from: string
): { filters: string; out: string } => {
  let out = from;
  const filters: string[] = [];
  overlays.forEach((overlay, i) => {
    const span = overlaySpan(
      overlay,
      overlay.image ? null : overlay.durationSec,
      totalSec
    );
    if (!span) return;
    const box = overlayBox(overlay, overlay.source, frame);
    const length = ms(span.endSec - span.startSec);
    const fadeIn = Math.min(overlay.fadeInSec ?? 0, length);
    const fadeOut = Math.min(overlay.fadeOutSec ?? 0, length);
    const opacity = overlay.opacity ?? 1;
    // What every layer of this overlay ends with: its opacity and fades on
    // the alpha, then its place in time.
    const timed =
      (opacity < 1 ? `,colorchannelmixer=aa=${opacity}` : '') +
      (fadeIn > 0 ? `,fade=t=in:st=0:d=${fadeIn}:alpha=1` : '') +
      (fadeOut > 0
        ? `,fade=t=out:st=${ms(length - fadeOut)}:d=${fadeOut}:alpha=1`
        : '') +
      `,setpts=PTS+${span.startSec}/TB`;
    const lay = (layer: string, x: number, y: number) => {
      const next = `o${i}${layer}`;
      filters.push(
        `[${out}][${layer}]overlay=x=${x}:y=${y}:eof_action=pass:enable='between(t,${span.startSec},${span.endSec})'[${next}]`
      );
      out = next;
    };
    if (box.border) {
      const { border } = box;
      const [w, h] = [box.width + 2 * border, box.height + 2 * border];
      const round = box.radius ? box.radius + border : 0;
      filters.push(
        `color=c=white:s=${w}x${h}:r=${fps}:d=${length},format=yuva420p[r${i}a]`,
        mask(w, h, round, `r${i}m`),
        `[r${i}a][r${i}m]alphamerge${timed}[r${i}]`
      );
      lay(`r${i}`, box.x - border, box.y - border);
    }
    const cut = overlay.image
      ? ''
      : `trim=start=${span.fromSec}:end=${ms(span.fromSec + length)},setpts=PTS-STARTPTS,`;
    const square =
      overlay.shape === 'circle' ? `crop='min(iw\\,ih)':'min(iw\\,ih)',` : '';
    const sized = `[${overlay.input}:v]${cut}fps=${fps},${square}scale=${box.width}:${box.height},setsar=1,format=yuva420p`;
    if (box.radius) {
      filters.push(
        `${sized}[p${i}a]`,
        mask(box.width, box.height, box.radius, `p${i}m`),
        `[p${i}a][p${i}m]alphamerge${timed}[p${i}]`
      );
    } else filters.push(`${sized}${timed}[p${i}]`);
    lay(`p${i}`, box.x, box.y);
  });
  return { filters: filters.join(';'), out };
};
