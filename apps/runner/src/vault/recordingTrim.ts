import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  type ComposeClipInfo,
  composeProbeArgs,
  composeTimeoutMs,
  FFMPEG_FILTERS_ARGS,
  listsCaptionFilter,
  parseComposeProbe
} from '@shared/all/domains/recordingCompose';
import { POSTER_MAX_BYTES, POSTER_MAX_SIDE } from '@shared/all/domains/recordingStore';
import {
  parseKeyframeTimes,
  planTrim,
  type TrimRange,
  trimArgs,
  trimTimeoutMs
} from '@shared/all/domains/trimPlan';

// A screen recording kept on this runner is trimmed here, not on Factiii's
// server (.specs/screen-recording-places.md → Where a recording is stored): the same
// plan as the server's (shared/all/domains/trimPlan.ts: a stream copy from the
// keyframe at or before the start, an encode only where the keyframes are
// too sparse), run with the ffmpeg installed on this machine. A runner with
// none refuses the trimmed save before a byte is sent (RUNNER_NO_FFMPEG).

const run = promisify(execFile);

/** ffmpeg and ffprobe, from one folder. */
export type FfmpegTools = { ffmpeg: string; ffprobe: string };

/** Where Homebrew (Apple silicon, Intel) and Linux put them, after PATH: a
 *  launchd service's PATH is short. */
const KNOWN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
/** Homebrew's `ffmpeg-full` (keg-only), first when it is there: its libass
 *  draws a new video's captions, which the plain `ffmpeg` cannot. */
const FULL_DIRS = ['/opt/homebrew/opt/ffmpeg-full/bin', '/usr/local/opt/ffmpeg-full/bin'];

/** The ffmpeg this runner can use, or null when it has none. */
export function findFfmpeg(
  env: NodeJS.ProcessEnv = process.env,
  isFile: (file: string) => boolean = (file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }
): FfmpegTools | null {
  const dirs = [...FULL_DIRS, ...(env.PATH ?? '').split(path.delimiter).filter(Boolean), ...KNOWN_DIRS];
  for (const dir of dirs) {
    const ffmpeg = path.join(dir, 'ffmpeg');
    const ffprobe = path.join(dir, 'ffprobe');
    if (isFile(ffmpeg) && isFile(ffprobe)) return { ffmpeg, ffprobe };
  }
  return null;
}

// Reads packet headers only, no decoding (the server's PROBE_TIMEOUT_MS).
const PROBE_TIMEOUT_MS = 2 * 60_000;
const PROBE_MAX_BUFFER = 64 * 1024 * 1024;

/** Runs one tool and answers its stdout; the tests stand in for it. */
export type RunTool = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const runTool: RunTool = async (file, args, timeoutMs) =>
  (await run(file, args, { timeout: timeoutMs, maxBuffer: PROBE_MAX_BUFFER })).stdout;

/** Cut `trim` out of `source` into `output` (an mp4). */
export async function trimRecordingFile(
  source: string,
  output: string,
  trim: TrimRange,
  tools: FfmpegTools,
  runner: RunTool = runTool
): Promise<void> {
  const csv = await runner(
    tools.ffprobe,
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', source],
    PROBE_TIMEOUT_MS
  );
  const plan = planTrim(parseKeyframeTimes(csv), trim);
  await runner(tools.ffmpeg, trimArgs(source, output, plan), trimTimeoutMs(plan));
}

/** One clip of a new video, as ffprobe sees it (.specs/screen-recording.md
 *  → Make a video); with `sound`, a sound of its audio row, or ('image')
 *  an overlay's still picture. */
export async function probeClip(file: string, tools: FfmpegTools, runner: RunTool = runTool, sound: boolean | 'image' = false): Promise<ComposeClipInfo> {
  return parseComposeProbe(await runner(tools.ffprobe, composeProbeArgs(file), PROBE_TIMEOUT_MS), sound);
}

/** Run `composeArgs`'s encode. */
export async function composeFile(
  args: string[],
  seconds: number,
  tools: FfmpegTools,
  runner: RunTool = runTool
): Promise<void> {
  await runner(tools.ffmpeg, args, composeTimeoutMs(seconds));
}

/** Whether this ffmpeg can draw captions (libass's `subtitles` filter). */
export async function drawsCaptions(tools: FfmpegTools, runner: RunTool = runTool): Promise<boolean> {
  const filters = await runner(tools.ffmpeg, FFMPEG_FILTERS_ARGS, PROBE_TIMEOUT_MS).catch(() => '');
  return listsCaptionFilter(filters);
}

/** A private folder for one trim, removed by `done` whatever happened. The
 *  take is in the clear there while ffmpeg reads it (an honest limit for a
 *  Vault recording: seconds to minutes, mode 0700, then removed). */
export function trimWorkspace(): { source: string; output: string; poster: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factiii-recording-'));
  fs.chmodSync(dir, 0o700);
  return {
    source: path.join(dir, 'take.mp4'),
    output: path.join(dir, 'trimmed.mp4'),
    poster: path.join(dir, 'poster.jpg'),
    done: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

const POSTER_TIMEOUT_MS = 60_000;

/** One JPEG frame from the start of `source`, its longer side at most
 *  POSTER_MAX_SIDE, as the apps' poster (capturePoster): the frame a Runner
 *  Factiii post shows on Factiii. Null when it cannot be drawn or is too big. */
export async function posterFrame(
  source: string,
  output: string,
  tools: FfmpegTools,
  runner: RunTool = runTool
): Promise<{ jpeg: string; width: number; height: number } | null> {
  try {
    const side = POSTER_MAX_SIDE;
    await runner(
      tools.ffmpeg,
      [
        '-v', 'error', '-y', '-i', source, '-frames:v', '1',
        '-vf', `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`,
        '-q:v', '5', output
      ],
      POSTER_TIMEOUT_MS
    );
    const size = await runner(
      tools.ffprobe,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', output],
      POSTER_TIMEOUT_MS
    );
    const [width, height] = size.trim().split(',').map(Number);
    const jpeg = fs.readFileSync(output);
    if (!width || !height || jpeg.length === 0 || jpeg.length > POSTER_MAX_BYTES) return null;
    return { jpeg: jpeg.toString('base64'), width, height };
  } catch {
    return null;
  }
}
