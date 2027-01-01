import { CAPTION_FONT, captionTextEms } from './captionFont';

// Text and stickers on a made video (.specs/screen-recording.md → Make a
// video, "Text and stickers"): words in the caption font, or a built-in
// shape, drawn over the clips and the overlays for a span of the new video.
// Both are written into the captions' ASS file (`markEvents`, added by
// `captionsAss`): the words at an explicit place with the line breaks made
// here, a shape and a text's background as ASS drawings, all in the frame's
// own pixels. The editor's player draws them from the same numbers
// (`markBox`, `stickerShape`, `roundedBox`), so the preview is the saved
// frame. Pure.

export const TEXT_ALIGNS = ['left', 'center', 'right'] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];
/** Built-in shapes, drawn by us (no asset, no licence): arrows, a ring and
 *  a box to point at something, a check and a cross. */
export const STICKERS = [
  'arrow-right',
  'arrow-left',
  'arrow-up',
  'arrow-down',
  'ring',
  'box',
  'check',
  'cross'
] as const;
export type Sticker = (typeof STICKERS)[number];

/** Texts and stickers in one video. */
export const COMPOSE_MAX_MARKS = 12;
export const COMPOSE_TOO_MANY_MARKS = `A video takes at most ${COMPOSE_MAX_MARKS} texts and stickers.`;
export const RUNNER_NO_MARKS =
  'This runner cannot draw text or stickers on a video yet. Update the runner, or remove them.';
export const MARK_MAX_CHARS = 200;
export const MARK_MAX_FADE_SECONDS = 1;
/** A text's letters (ascent + descent) and a sticker's side, as a part of
 *  the frame's height. */
export const MARK_SIZE = { min: 0.02, max: 0.5, text: 0.06, sticker: 0.15 };
/** The widest a text's lines may be, as a part of the frame's width. */
export const MARK_WIDTH = 0.9;
export const MARK_COLORS = [
  '#ffffff',
  '#000000',
  '#facc15',
  '#ef4444',
  '#22c55e',
  '#3b82f6'
];

/** A text or a sticker but for when the editor keeps it: `x`, `y` (its
 *  top left corner) are parts of the frame's width and height, `size` a
 *  part of its height. With `sticker` it is that shape and `text` is
 *  ignored. */
export type ComposeMark = {
  startSec: number;
  lengthSec: number;
  x: number;
  y: number;
  size: number;
  /** `#rrggbb`. */
  color: string;
  text: string;
  sticker?: Sticker;
  /** A black edge around the letters, as a caption has. */
  outline?: boolean;
  /** A dark rounded box behind the words. */
  background?: boolean;
  align?: TextAlign;
  fadeInSec?: number;
  fadeOutSec?: number;
};

type Size = { width: number; height: number };
type Point = [number, number];

const round = (n: number) => Math.round(n * 10) / 10;

/** A text's letters go this much of their size from the box behind them,
 *  whose corners are this round. */
const PAD = 0.25;
const CORNER = 0.3;
const OUTLINE_PER_FONT = 8;
/** The box behind a text: black, this see-through (ASS alpha, 0 solid). */
const BACK = { color: '#000000', alpha: 0x66 };

/** A mark's text as the lines it is drawn in: its own line breaks kept,
 *  each broken between words where the next would pass the widest a line
 *  may be (the font's own widths). */
const linesOf = (text: string, em: number, maxWidth: number): string[] =>
  text
    .replace(/[{}\\]/g, '')
    .split('\n')
    .flatMap((row) => {
      const lines: string[] = [];
      for (const word of row.split(/\s+/).filter(Boolean)) {
        const last = lines[lines.length - 1];
        if (last && captionTextEms(`${last} ${word}`) * em <= maxWidth)
          lines[lines.length - 1] = `${last} ${word}`;
        else lines.push(word);
      }
      return lines;
    });

/**
 * A mark in a frame's own pixels: its box (`x`, `y`, `width`, `height`),
 * and for a text its lines, the font (`fontSize` is libass's, ascent +
 * descent and so a line's height; `em` the same as a CSS size; `ascent`
 * from a line's top to its baseline), its outline, and the box behind it
 * (`pad` around the words, `corner` its radius).
 */
export const markBox = (mark: ComposeMark, frame: Size) => {
  const x = Math.round(mark.x * frame.width);
  const y = Math.round(mark.y * frame.height);
  const fontSize = Math.max(2, Math.round(mark.size * frame.height));
  if (mark.sticker)
    return { x, y, width: fontSize, height: fontSize, fontSize, lines: [] };
  const { ascent, descent, unitsPerEm } = CAPTION_FONT;
  const em = (fontSize * unitsPerEm) / (ascent + descent);
  const lines = linesOf(mark.text, em, frame.width * MARK_WIDTH);
  return {
    x,
    y,
    width: Math.ceil(
      Math.max(0, ...lines.map((line) => captionTextEms(line) * em))
    ),
    height: lines.length * fontSize,
    fontSize,
    em,
    ascent: (fontSize * ascent) / (ascent + descent),
    lines,
    outline: mark.outline ? round(fontSize / OUTLINE_PER_FONT) : 0,
    pad: Math.round(fontSize * PAD),
    corner: Math.round(fontSize * CORNER)
  };
};

/** A mark's box as parts of the frame, for the editor's drag box. */
export const markParts = (mark: ComposeMark, frame: Size) => {
  const box = markBox(mark, frame);
  return {
    x: mark.x,
    y: mark.y,
    w: box.width / frame.width,
    h: box.height / frame.height
  };
};

const CIRCLE_POINTS = 48;
const circle = (radius: number, clockwise: boolean): Point[] =>
  Array.from({ length: CIRCLE_POINTS }, (_, i): Point => {
    const turn = ((clockwise ? i : -i) / CIRCLE_POINTS) * 2 * Math.PI;
    return [50 + radius * Math.cos(turn), 50 + radius * Math.sin(turn)];
  });
const ARROW: Point[] = [
  [5, 36],
  [55, 36],
  [55, 14],
  [96, 50],
  [55, 86],
  [55, 64],
  [5, 64]
];
// A quarter turn clockwise, about the middle.
const turned = (points: Point[], quarters: number): Point[] =>
  quarters === 0
    ? points
    : turned(
        points.map(([px, py]): Point => [100 - py, px]),
        quarters - 1
      );

const SHAPES: Record<Sticker, Point[][]> = {
  'arrow-right': [ARROW],
  'arrow-down': [turned(ARROW, 1)],
  'arrow-left': [turned(ARROW, 2)],
  'arrow-up': [turned(ARROW, 3)],
  ring: [circle(48, true), circle(38, false)],
  box: [
    [
      [4, 4],
      [96, 4],
      [96, 96],
      [4, 96]
    ],
    [
      [14, 14],
      [14, 86],
      [86, 86],
      [86, 14]
    ]
  ],
  check: [
    [
      [6, 54],
      [20, 40],
      [40, 60],
      [80, 14],
      [95, 27],
      [41, 90]
    ]
  ],
  cross: [
    [
      [20, 6],
      [50, 36],
      [80, 6],
      [94, 20],
      [64, 50],
      [94, 80],
      [80, 94],
      [50, 64],
      [20, 94],
      [6, 80],
      [36, 50],
      [6, 20]
    ]
  ]
};

/** A sticker as closed outlines in a square of 100: a hole is an outline
 *  drawn the other way round (the nonzero rule, in ASS and in SVG). */
export const stickerShape = (sticker: Sticker): Point[][] => SHAPES[sticker];

const ROUND_POINTS = 6;
/** A box of rounded corners as one outline. */
export const roundedBox = (
  x: number,
  y: number,
  width: number,
  height: number,
  corner: number
): Point[] => {
  const r = Math.min(corner, width / 2, height / 2);
  // Each corner's middle, and the quarter turn it starts at.
  const corners: [number, number, number][] = [
    [x + width - r, y + r, -1],
    [x + width - r, y + height - r, 0],
    [x + r, y + height - r, 1],
    [x + r, y + r, 2]
  ];
  return corners.flatMap(([cx, cy, quarter]) =>
    Array.from({ length: ROUND_POINTS + 1 }, (_, i): Point => {
      const turn = ((quarter + i / ROUND_POINTS) * Math.PI) / 2;
      return [round(cx + r * Math.cos(turn)), round(cy + r * Math.sin(turn))];
    })
  );
};

const assTime = (sec: number): string => {
  const cs = Math.max(0, Math.round(sec * 100));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(cs / 360_000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
};
// `#rrggbb` as ASS writes a colour: blue, green, red.
const assColor = (color: string) =>
  `&H${color.slice(5, 7)}${color.slice(3, 5)}${color.slice(1, 3)}&`.toUpperCase();
const drawing = (outlines: Point[][]) =>
  outlines
    .map(
      (points) =>
        `m ${points.map(([px, py]) => `${round(px)} ${round(py)}`).join(' l ')}`
    )
    .join(' ');

/**
 * The marks as ASS events for a video of this size, in order (a later one
 * over an earlier one), each for its span and never past the video's end:
 * a sticker and a text's background as a drawing in the frame's pixels, a
 * text as its lines at their place (`\an` by its alignment, `\pos` at the
 * first line's top), with its colour, outline and fades. The style named
 * `Mark` is the captions' font with no margins (`captionsAss` writes it).
 */
export const markEvents = (
  marks: ComposeMark[],
  frame: Size,
  totalSec: number
): string[] =>
  marks.flatMap((mark) => {
    const endSec = Math.min(mark.startSec + mark.lengthSec, totalSec);
    if (endSec <= mark.startSec) return [];
    const box = markBox(mark, frame);
    const ms = (sec: number) => Math.round(sec * 1000);
    const length = endSec - mark.startSec;
    const fade =
      mark.fadeInSec || mark.fadeOutSec
        ? `\\fad(${ms(Math.min(mark.fadeInSec ?? 0, length))},${ms(Math.min(mark.fadeOutSec ?? 0, length))})`
        : '';
    const event = (tags: string, text: string) =>
      `Dialogue: 0,${assTime(mark.startSec)},${assTime(endSec)},Mark,,0,0,0,,{${tags}${fade}}${text}`;
    const shape = (outlines: Point[][], color: string, alpha = 0) =>
      event(
        `\\an7\\pos(0,0)\\bord0\\shad0\\1c${assColor(color)}\\1a&H${alpha.toString(16).padStart(2, '0').toUpperCase()}&\\p1`,
        drawing(outlines)
      );
    if (mark.sticker) {
      const scale = box.width / 100;
      return [
        shape(
          stickerShape(mark.sticker).map((points) =>
            points.map(
              ([px, py]): Point => [box.x + px * scale, box.y + py * scale]
            )
          ),
          mark.color
        )
      ];
    }
    if (box.lines.length === 0) return [];
    const { pad = 0, corner = 0, outline = 0 } = box;
    const align = mark.align ?? 'left';
    const anchor = {
      left: { an: 7, x: box.x },
      center: { an: 8, x: box.x + box.width / 2 },
      right: { an: 9, x: box.x + box.width }
    }[align];
    return [
      ...(mark.background
        ? [
            shape(
              [
                roundedBox(
                  box.x - pad,
                  box.y - pad,
                  box.width + 2 * pad,
                  box.height + 2 * pad,
                  corner
                )
              ],
              BACK.color,
              BACK.alpha
            )
          ]
        : []),
      event(
        `\\an${anchor.an}\\pos(${round(anchor.x)},${box.y})\\fs${box.fontSize}\\1c${assColor(mark.color)}\\bord${outline}\\shad0`,
        box.lines.join('\\N')
      )
    ];
  });

/** The box behind a text, as the player and the file know it. */
export const MARK_BACK = { ...BACK, opacity: 1 - BACK.alpha / 0xff };
