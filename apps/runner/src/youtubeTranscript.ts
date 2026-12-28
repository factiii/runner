import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { RUNNER_NO_YT_DLP } from '@shared/all/validators/youtubeTranscript';

import { CONFIG_DIR } from './paths';

// A YouTube transcript Factiii's server asked for on its owner's behalf (a
// research source, .specs/scrapers.md → "YouTube on the runner"): fetched
// with this machine's own yt-dlp over the owner's own connection (no proxy,
// no po_token sidecar, nothing paid) and kept here only, one text file per
// video, never sent back to Factiii. A video already kept is not fetched
// again. A runner with no yt-dlp refuses (RUNNER_NO_YT_DLP) and the server
// fetches it instead, the paid public way.

const run = promisify(execFile);

/** Where the transcripts are kept: owner-only. */
export const TRANSCRIPTS_DIR = path.join(CONFIG_DIR, 'youtube-transcripts');

const YT_DLP_TIMEOUT_MS = 90_000;

/** Where Homebrew (Apple silicon, Intel), pipx and Linux put it, after PATH:
 *  a launchd service's PATH is short. */
const KNOWN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin'), '/usr/bin'];

const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The yt-dlp this runner can use, or null when it has none. */
export function findYtDlp(env: NodeJS.ProcessEnv = process.env, exists = isFile): string | null {
  const dirs = [...(env.PATH ?? '').split(path.delimiter).filter(Boolean), ...KNOWN_DIRS];
  return dirs.map((dir) => path.join(dir, 'yt-dlp')).find(exists) ?? null;
}

type Json3 = { events?: { tStartMs?: number; segs?: { utf8?: string }[] }[] };

const stamp = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  const mmss = `${Math.floor((s % 3600) / 60)}:${String(s % 60).padStart(2, '0')}`;
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mmss.padStart(5, '0')}` : mmss;
};

/** yt-dlp's json3 captions as plain lines, `m:ss text`: a caption's own
 *  line breaks become spaces, so one caption is one line. */
export function transcriptText(json3: Json3): string {
  return (json3.events ?? [])
    .map((e) => ({ at: e.tStartMs ?? 0, text: (e.segs ?? []).map((seg) => seg.utf8 ?? '').join('').replace(/\s+/g, ' ').trim() }))
    .filter((line) => line.text)
    .map((line) => `${stamp(line.at)} ${line.text}`)
    .join('\n');
}

export type YoutubeTranscriptDeps = {
  dir?: string;
  ytDlp?: () => string | null;
  run?: (bin: string, args: string[]) => Promise<unknown>;
};

/** Fetch `videoId`'s English transcript and keep it; resolves its file. */
export async function saveYoutubeTranscript(videoId: string, deps: YoutubeTranscriptDeps = {}): Promise<{ path: string }> {
  const dir = deps.dir ?? TRANSCRIPTS_DIR;
  const file = path.join(dir, `${videoId}.txt`);
  if (isFile(file)) return { path: file };
  const bin = (deps.ytDlp ?? findYtDlp)();
  if (!bin) throw new Error(RUNNER_NO_YT_DLP);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-transcript-'));
  try {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const exec = deps.run ?? ((b, args) => run(b, args, { timeout: YT_DLP_TIMEOUT_MS }));
    await exec(bin, [
      '--skip-download',
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      // English as spoken (manual en/en-US/en-GB, auto en-orig), not `en.*`:
      // that also matches YouTube's ~150 machine translations into English
      // (`de-en`) and out of it (`en-de`), one request each, and YouTube
      // answers 429 well before the end.
      'en,en-orig,en-US,en-GB',
      '--sub-format',
      'json3',
      '--no-playlist',
      '--no-progress',
      '-o',
      path.join(work, '%(id)s.%(ext)s'),
      url
    ]);
    // `<id>.<lang>.json3`; a manual English track before an auto one.
    const json3 = fs
      .readdirSync(work)
      .filter((f) => f.endsWith('.json3'))
      .sort((a, b) => Number(b.includes('.en.')) - Number(a.includes('.en.')))[0];
    if (!json3) throw new Error('No English transcript available for this video');
    const text = transcriptText(JSON.parse(fs.readFileSync(path.join(work, json3), 'utf8')) as Json3);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${url}\n\n${text}\n`, { mode: 0o600 });
    return { path: file };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
