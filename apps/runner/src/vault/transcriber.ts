import { spawn } from 'node:child_process';

import type { TranscriptSegment } from '@shared/all/domains/mediaTranscript';
import { killTree } from '@shared/all/helpers/board-agent-core/host-env';

import { findSource } from './embedderInstall';
import { transcriberPaths, type TranscriberState, transcriberState } from './transcriberInstall';

// The Vault's transcriber process (apps/runner/transcriber/transcribe.py):
// one run a file, so an idle runner holds no model in memory. It reads the
// file from this machine's disk and the model from the part's folder, and
// never reaches the network.

/** The most of one file that is heard: six hours. Past it the words are the
 *  first six hours. */
export const HEAR_MAX_SECONDS = 6 * 60 * 60;
/** A run that takes longer than this is stopped: whisper `base` on a CPU
 *  hears several times faster than the file plays. */
const HEAR_TIMEOUT_MS = 4 * 60 * 60_000;
/** transcribe.py's exit when the file's sound cannot be read. */
const UNREADABLE_EXIT = 2;

/** The file is the problem (no sound in it, not a media file): it is not
 *  tried again. Any other failure is the transcriber's, and it is. */
export class UnhearableError extends Error {}

export type Transcriber = {
  state(): TranscriberState;
  /** What is said in the file at `file`: the words (empty when nothing
   *  was) and the pieces they were heard in, timed. */
  hear(file: string): Promise<Heard>;
};

export type Heard = { text: string; cues: TranscriptSegment[] };

type Line = { text?: string; start?: number; end?: number; done?: boolean; unreadable?: string };

/** The pieces transcribe.py printed, as the words and their timed lines.
 *  A script from before timings prints no `start`: the piece then starts
 *  where the one before it ended. */
export function heardFrom(pieces: Line[]): Heard {
  const cues: TranscriptSegment[] = [];
  for (const piece of pieces) {
    if (!piece.text) continue;
    const startSec = piece.start ?? cues[cues.length - 1]?.endSec ?? 0;
    cues.push({ startSec, endSec: Math.max(startSec, piece.end ?? startSec), text: piece.text });
  }
  return { text: cues.map((cue) => cue.text).join(' '), cues };
}

/** The transcriber the Vault transcripts part installs, under `runnerDir`. */
export function vaultTranscriber(runnerDir: string): Transcriber {
  const paths = transcriberPaths(runnerDir);
  return {
    state: () => transcriberState(runnerDir),
    hear: (file) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          paths.python,
          // This runner's own script where it is found (a part installed by
          // an older runner has an older copy, which prints no timings).
          [findSource('transcribe.py', __dirname, 'transcriber') ?? paths.script, 'hear', paths.model, file, String(HEAR_MAX_SECONDS)],
          // No Hugging Face lookup: the model is on disk.
          { cwd: paths.root, env: { ...process.env, HF_HUB_OFFLINE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }
        );
        const pieces: Line[] = [];
        let pending = '';
        let done = false;
        let why = '';
        child.stdout.on('data', (chunk: Buffer) => {
          const lines = (pending + chunk.toString()).split('\n');
          pending = lines.pop() ?? '';
          for (const raw of lines) {
            let line: Line;
            try {
              line = JSON.parse(raw) as Line;
            } catch {
              continue;
            }
            if (line.text) pieces.push(line);
            if (line.done) done = true;
            if (line.unreadable) why = line.unreadable;
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          why ||= chunk.toString().trim().split('\n').pop() ?? '';
        });
        const timer = setTimeout(() => killTree(child, 'SIGKILL'), HEAR_TIMEOUT_MS);
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0 && done) resolve(heardFrom(pieces));
          else if (code === UNREADABLE_EXIT) reject(new UnhearableError(why || 'its sound could not be read'));
          else reject(new Error(`The transcriber stopped (exit ${code}): ${why}`));
        });
      })
  };
}
