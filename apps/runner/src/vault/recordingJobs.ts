import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  BoardAgentActionMap,
  RunnerRecordingCopyStatus,
  RunnerStoreName,
  RunnerVaultFile
} from '@shared/all/domains/electron';
import type { VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import { CAPTION_FONT } from '@shared/all/domains/captionFont';
import type { TranscriptSegment } from '@shared/all/domains/mediaTranscript';
import {
  COMPOSE_MAX_SECONDS,
  COMPOSE_TOO_LONG,
  captionCues,
  captionsAss,
  clipSeconds,
  type ClipTransition,
  composeArgs,
  composeSize,
  composeTimeline,
  RUNNER_NO_CAPTIONS
} from '@shared/all/domains/recordingCompose';
import type { TrimRange } from '@shared/all/domains/trimPlan';
import { chunkPages } from '@shared/all/helpers/postContent';
import {
  RUNNER_DISK_FULL,
  RUNNER_NO_FFMPEG,
  RUNNER_VAULT_READ_CHUNK_BYTES,
  RUNNER_VAULT_WRITE_CHUNK_BYTES,
  recordingComposeSchema,
  recordingCopySchema,
  recordingCopyStatusSchema
} from '@shared/all/validators';

import type { StartJob } from '../activity/registry';
import {
  composeFile,
  drawsCaptions,
  type FfmpegTools,
  findFfmpeg,
  posterFrame,
  probeClip,
  type RunTool,
  trimRecordingFile,
  trimWorkspace
} from './recordingTrim';
import { findSource } from './embedderInstall';
import { DISK_HEADROOM_BYTES, diskFreeBytes, type RecordingWords, type RunnerVault } from './service';

// A long recording edited where its file already is, never through the
// device (.specs/screen-recording-places.md → Long recordings): `recordingCopy`.
// One pipeline for every path: the take is read onto this machine (from one
// of its stores, a range at a time, or from a signed Factiii URL), cut with
// ffmpeg if a trim is asked (trimPlan.ts, the server's own plan), then
// written into a store as a new file (through the same actions an app uses)
// or sent to Factiii in its presigned multipart parts. The old copy stays:
// the app deletes it once the new one is saved where it belongs (a draft's
// post), or `deleteSource` does here when the new file is stored. A step
// that fails leaves everything as it was; the work folder always goes.
//
// The call answers at once with a job id; the app follows it with
// `recordingCopyStatus`. Jobs live in memory: a runner restarted since
// answers `failed`, and the draft is as it was.

/** How long a finished job's status is kept for the app to read. */
const KEEP_FINISHED_MS = 60 * 60_000;
/** Attempts per Factiii part before the job fails. */
const PART_ATTEMPTS = 3;
const PART_RETRY_MS = 2_000;
export const COPY_GONE = 'This runner has restarted since. Try again.';

type Copy = ReturnType<typeof recordingCopySchema.parse>;
type Compose = ReturnType<typeof recordingComposeSchema.parse>;
type Source = { store: RunnerStoreName; uploadId: string } | { url: string };
type Opened = { size: number; name: string; contentType: string; ticket: string | null; source: Source };
/** The folder of the caption font this runner ships (fonts/), so captions
 *  are the letters Factiii's server draws; undefined if it is missing, and
 *  libass picks a font of the machine's. */
const captionFontsDir = (): string | undefined => {
  const font = findSource(CAPTION_FONT.file, __dirname, 'fonts');
  return font ? path.dirname(font) : undefined;
};

type ComposeClip = Opened & { trim: TrimRange | null; captions: TranscriptSegment[] | null; muted?: boolean; volume?: number; crop?: number; transition?: ClipTransition };

export type RecordingJobsOptions = {
  /** A store, opened (made, for the owner's first file in Runner).
   *  Asked again for every range, which keeps the Vault from its idle lock
   *  through a long job. */
  store: (name: RunnerStoreName) => RunnerVault;
  startJob?: StartJob;
  ffmpeg?: () => FfmpegTools | null;
  runTool?: RunTool;
  fetch?: typeof fetch;
  /** Bytes free where the work folder is (the system temp folder). */
  freeBytes?: () => number | null;
  /** For the tests: the wait before a Factiii part is sent again. */
  partRetryMs?: number;
};

export class RecordingJobs {
  private readonly jobs = new Map<string, RunnerRecordingCopyStatus>();

  constructor(private readonly options: RecordingJobsOptions) {}

  /** Check what can be checked before a byte moves, then start. */
  async start(payload: unknown, scope: VouchedScope): Promise<BoardAgentActionMap['recordingCopy']['result']> {
    if (scope.role !== 'owner') throw new Error('Only the owner of this runner edits its recordings.');
    const copy = recordingCopySchema.parse(payload);
    const tools = (this.options.ffmpeg ?? findFfmpeg)();
    if (copy.trim && !tools) throw new Error(RUNNER_NO_FFMPEG);
    const from = await this.opened(copy.from, scope);
    // A locked Vault or a Runner being encrypted refuses here.
    if ('store' in copy.to) this.options.store(copy.to.store);
    else if (!partsFit(copy.to.parts, copy.to.partBytes, from.size)) {
      throw new Error('The Factiii parts do not match the file.');
    }
    // The take, its cut and the store's copy may all be on this disk at once.
    this.checkDisk(from.size * (copy.trim ? 3 : 2));
    const intoVault = ('store' in copy.from && copy.from.store === 'vault') || ('store' in copy.to && copy.to.store === 'vault');
    return this.track(copy.trim ? 'Trimming a screen recording' : 'Moving a screen recording', intoVault, (progress, signal) =>
      this.run(copy, from, tools, scope, progress, signal)
    );
  }

  /** A new video from earlier recordings (.specs/screen-recording.md → Make
   *  a video): every clip read here, joined in one ffmpeg run, written into
   *  a store as a new file. The clips stay as they are. */
  async compose(payload: unknown, scope: VouchedScope): Promise<BoardAgentActionMap['recordingCompose']['result']> {
    if (scope.role !== 'owner') throw new Error('Only the owner of this runner edits its recordings.');
    const compose = recordingComposeSchema.parse(payload);
    const tools = (this.options.ffmpeg ?? findFfmpeg)();
    if (!tools) throw new Error(RUNNER_NO_FFMPEG);
    // Text and stickers are drawn as captions are.
    if ((compose.captions || compose.marks?.length) && !(await drawsCaptions(tools, this.options.runTool))) throw new Error(RUNNER_NO_CAPTIONS);
    const clips: ComposeClip[] = [];
    for (const clip of compose.clips) clips.push({ ...(await this.opened(clip.from, scope)), trim: clip.trim ?? null, captions: clip.captions ?? null, muted: clip.muted, volume: clip.volume, crop: clip.crop, transition: clip.transition });
    // The audio row's files, read as the clips are.
    const sounds: Opened[] = [];
    for (const sound of compose.audio ?? []) sounds.push(await this.opened(sound.from, scope));
    // The overlays' files too; they are read after the sounds.
    for (const overlay of compose.overlays ?? []) sounds.push(await this.opened(overlay.from, scope));
    this.options.store(compose.to.store);
    const bytes = [...clips, ...sounds].reduce((sum, clip) => sum + clip.size, 0);
    this.checkDisk(bytes * 3);
    const vault = compose.to.store === 'vault' || [...compose.clips, ...(compose.audio ?? []), ...(compose.overlays ?? [])].some((clip) => 'store' in clip.from && clip.from.store === 'vault');
    return this.track('Making a video from recordings', vault, (progress, signal) =>
      this.runCompose(compose, clips, sounds, bytes, tools, scope, progress, signal)
    );
  }

  /** A stored file's size, name and type, and a ticket to read it (a
   *  missing file or a locked Vault is refused here), or a Factiii URL's. */
  private async opened(from: Copy['from'], scope: VouchedScope): Promise<Opened> {
    if ('store' in from) {
      const found = (await this.options
        .store(from.store)
        .handle('vaultDownload', { uploadId: from.uploadId }, scope)) as BoardAgentActionMap['vaultDownload']['result'];
      return { ...found, source: from };
    }
    return { ...from, ticket: null, source: { url: from.url } };
  }

  private checkDisk(bytes: number): void {
    const free = (this.options.freeBytes ?? (() => diskFreeBytes(os.tmpdir())))();
    if (free !== null && free < bytes + DISK_HEADROOM_BYTES) throw new Error(RUNNER_DISK_FULL);
  }

  /** Run `work` as a job: its status for `recordingCopyStatus`, its line in
   *  Activity (stoppable there). */
  private track(
    title: string,
    vault: boolean,
    work: (progress: (value: number) => void, signal: AbortSignal) => Promise<Pick<RunnerRecordingCopyStatus, 'file' | 'poster'>>
  ): { jobId: string } {
    const jobId = randomUUID();
    const state: RunnerRecordingCopyStatus = { status: 'running', progress: 0, file: null, poster: null, error: null };
    this.jobs.set(jobId, state);
    const abort = new AbortController();
    const job = this.options.startJob?.({ type: 'recording', title, vault, stop: () => abort.abort() }) ?? null;
    const progress = (value: number) => {
      state.progress = value;
      job?.setProgress(value);
    };
    void work(progress, abort.signal)
      .then((done) => {
        Object.assign(state, done, { status: 'done', progress: 1 });
        job?.end('done');
      })
      .catch((err: unknown) => {
        const error = abort.signal.aborted ? 'Stopped from Activity.' : err instanceof Error ? err.message : String(err);
        Object.assign(state, { status: 'failed', error });
        job?.end('failed', error);
      })
      .finally(() => {
        setTimeout(() => this.jobs.delete(jobId), KEEP_FINISHED_MS).unref?.();
      });
    return { jobId };
  }

  status(payload: unknown): RunnerRecordingCopyStatus {
    const { jobId } = recordingCopyStatusSchema.parse(payload);
    return (
      this.jobs.get(jobId) ?? { status: 'failed', progress: 0, file: null, poster: null, error: COPY_GONE }
    );
  }

  private async run(
    copy: Copy,
    from: Opened,
    tools: FfmpegTools | null,
    scope: VouchedScope,
    progress: (value: number) => void,
    signal: AbortSignal
  ): Promise<Pick<RunnerRecordingCopyStatus, 'file' | 'poster'>> {
    const work = trimWorkspace();
    try {
      const reading = (done: number) => progress((done / from.size) * 0.5);
      if ('url' in from.source) await this.download(from.source.url, work.source, from.size, reading, signal);
      else await this.readStored(from.source.store, from.ticket!, work.source, from.size, scope, reading, signal);
      let take = work.source;
      if (copy.trim && tools) {
        await trimRecordingFile(work.source, work.output, copy.trim, tools, this.options.runTool);
        take = work.output;
      }
      const size = fs.statSync(take).size;
      const writing = (done: number) => progress(0.5 + (done / size) * 0.5);
      if (!('store' in copy.to)) {
        await this.sendParts(take, copy.to.parts, copy.to.partBytes, writing, signal);
        return { file: null, poster: null };
      }
      const target = copy.to.store;
      const words: RecordingWords = copy.transcript
        ? chunkPages([{ text: copy.transcript }])
        : 'store' in from.source
          ? await this.options.store(from.source.store).recordingWords(from.source.uploadId)
          : [];
      const file = await this.writeStored(target, take, size, from.name, from.contentType, scope, writing, signal);
      await this.options.store(target).addRecordingWords(file.id, words);
      if (copy.deleteSource && 'store' in from.source) {
        await this.options.store(from.source.store).handle('vaultDelete', { uploadIds: [from.source.uploadId] }, scope);
      }
      // Runner's post shows a frame on Factiii; the Vault sends nothing.
      const poster = target === 'runner' && tools ? await posterFrame(take, work.poster, tools, this.options.runTool) : null;
      return { file, poster };
    } finally {
      work.done();
    }
  }

  private async runCompose(
    compose: Compose,
    clips: ComposeClip[],
    sounds: Opened[],
    bytes: number,
    tools: FfmpegTools,
    scope: VouchedScope,
    progress: (value: number) => void,
    signal: AbortSignal
  ): Promise<Pick<RunnerRecordingCopyStatus, 'file' | 'poster'>> {
    const work = trimWorkspace();
    try {
      // Reading is the first 40%, the encode the next 30%, the store the rest.
      const inputs = [];
      let read = 0;
      for (const [i, clip] of clips.entries()) {
        const file = path.join(path.dirname(work.source), `clip-${i}.mp4`);
        const reading = (done: number) => progress(((read + done) / bytes) * 0.4);
        if ('url' in clip.source) await this.download(clip.source.url, file, clip.size, reading, signal);
        else await this.readStored(clip.source.store, clip.ticket!, file, clip.size, scope, reading, signal);
        read += clip.size;
        inputs.push({ file, info: await probeClip(file, tools, this.options.runTool), trim: clip.trim, muted: clip.muted, volume: clip.volume, crop: clip.crop, transition: clip.transition });
      }
      const audio = [];
      const overlays = [];
      const mixed = compose.audio?.length ?? 0;
      for (const [i, sound] of sounds.entries()) {
        const file = path.join(path.dirname(work.source), `sound-${i}.mp4`);
        const reading = (done: number) => progress(((read + done) / bytes) * 0.4);
        if ('url' in sound.source) await this.download(sound.source.url, file, sound.size, reading, signal);
        else await this.readStored(sound.source.store, sound.ticket!, file, sound.size, scope, reading, signal);
        read += sound.size;
        // Past the audio row's files: an overlay, a video or a still image.
        if (i >= mixed) {
          const { from: _from, ...placed } = compose.overlays![i - mixed];
          overlays.push({ ...placed, file, info: await probeClip(file, tools, this.options.runTool, placed.image ? 'image' : false) });
          continue;
        }
        const { from: _from, ...placed } = compose.audio![i];
        audio.push({ ...placed, file, durationSec: (await probeClip(file, tools, this.options.runTool, true)).durationSec });
      }
      // The clips' kept time, less what their transitions overlap.
      const seconds = composeTimeline(inputs.map((input) => clipSeconds(input.info, input.trim)), inputs.map((input) => input.transition)).totalSec;
      if (seconds > COMPOSE_MAX_SECONDS) throw new Error(COMPOSE_TOO_LONG);
      const cues = compose.captions ? captionCues(inputs.map((input, i) => ({ ...input, segments: clips[i].captions })), compose.captionLines) : [];
      const marks = compose.marks ?? [];
      const captionsFile = cues.length || marks.length ? path.join(path.dirname(work.source), 'captions.ass') : null;
      if (captionsFile) fs.writeFileSync(captionsFile, captionsAss(cues, composeSize(inputs[0].info, compose.vertical, compose.shape), marks, seconds), { mode: 0o600 });
      signal.throwIfAborted();
      await composeFile(composeArgs({ inputs, output: work.output, vertical: compose.vertical, shape: compose.shape, fill: compose.verticalMode === 'fill', captionsFile, fontsDir: captionFontsDir(), audio, duck: compose.duck, overlays }), seconds, tools, this.options.runTool);
      progress(0.7);
      const size = fs.statSync(work.output).size;
      const target = compose.to.store;
      const file = await this.writeStored(target, work.output, size, compose.name, 'video/mp4', scope, (done) => progress(0.7 + (done / size) * 0.3), signal);
      const words = compose.transcript ?? cues.map((cue) => cue.text).join(' ');
      await this.options.store(target).addRecordingWords(file.id, words ? chunkPages([{ text: words }]) : []);
      const poster = target === 'runner' ? await posterFrame(work.output, work.poster, tools, this.options.runTool) : null;
      return { file, poster };
    } finally {
      work.done();
    }
  }

  private async download(
    url: string,
    file: string,
    size: number,
    onBytes: (done: number) => void,
    signal: AbortSignal
  ): Promise<void> {
    const res = await (this.options.fetch ?? fetch)(url, { signal });
    if (!res.ok || !res.body) throw new Error(`Factiii did not send the recording (${res.status}).`);
    const fd = fs.openSync(file, 'w', 0o600);
    let got = 0;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        fs.writeSync(fd, chunk);
        got += chunk.length;
        onBytes(Math.min(got, size));
      }
    } finally {
      fs.closeSync(fd);
    }
    if (got !== size) throw new Error('The recording did not arrive whole from Factiii.');
  }

  private async readStored(
    store: RunnerStoreName,
    ticket: string,
    file: string,
    size: number,
    scope: VouchedScope,
    onBytes: (done: number) => void,
    signal: AbortSignal
  ): Promise<void> {
    const fd = fs.openSync(file, 'w', 0o600);
    try {
      for (let offset = 0; offset < size; offset += RUNNER_VAULT_READ_CHUNK_BYTES) {
        signal.throwIfAborted();
        const length = Math.min(RUNNER_VAULT_READ_CHUNK_BYTES, size - offset);
        const { content } = (await this.options.store(store).handle('vaultRead', { ticket, offset, length }, scope)) as BoardAgentActionMap['vaultRead']['result'];
        fs.writeSync(fd, Buffer.from(content, 'base64'));
        onBytes(offset + length);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  private async writeStored(
    store: RunnerStoreName,
    file: string,
    size: number,
    name: string,
    contentType: string,
    scope: VouchedScope,
    onBytes: (done: number) => void,
    signal: AbortSignal
  ): Promise<RunnerVaultFile> {
    const { ticket } = (await this.options.store(store).handle('vaultUploadStart', { name, size, contentType }, scope)) as BoardAgentActionMap['vaultUploadStart']['result'];
    const fd = fs.openSync(file, 'r');
    try {
      const chunk = Buffer.alloc(RUNNER_VAULT_WRITE_CHUNK_BYTES);
      for (let offset = 0; ; offset += RUNNER_VAULT_WRITE_CHUNK_BYTES) {
        signal.throwIfAborted();
        const read = fs.readSync(fd, chunk, 0, chunk.length, offset);
        const last = offset + read >= size;
        const { file: stored } = (await this.options.store(store).handle(
          'vaultWrite',
          { ticket, offset, content: chunk.subarray(0, read).toString('base64'), last },
          scope
        )) as BoardAgentActionMap['vaultWrite']['result'];
        onBytes(offset + read);
        if (last) {
          if (!stored) throw new Error('The copy did not land.');
          return stored;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  private async sendParts(
    file: string,
    parts: { partNumber: number; url: string }[],
    partBytes: number,
    onBytes: (done: number) => void,
    signal: AbortSignal
  ): Promise<void> {
    const fetcher = this.options.fetch ?? fetch;
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      for (const part of [...parts].sort((a, b) => a.partNumber - b.partNumber)) {
        const offset = (part.partNumber - 1) * partBytes;
        const body = Buffer.alloc(Math.min(partBytes, size - offset));
        fs.readSync(fd, body, 0, body.length, offset);
        for (let attempt = 1; ; attempt++) {
          signal.throwIfAborted();
          const res = await fetcher(part.url, { method: 'PUT', body, signal }).catch((err: unknown) => {
            if (signal.aborted) throw err;
            return null;
          });
          if (res?.ok) break;
          if (attempt >= PART_ATTEMPTS) throw new Error(`Factiii did not take part ${part.partNumber} of the recording.`);
          await new Promise((resolve) => setTimeout(resolve, (this.options.partRetryMs ?? PART_RETRY_MS) * attempt));
        }
        onBytes(offset + body.length);
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

/** Parts numbered 1..n, the file ending inside the last one (every part but
 *  the last is a full part, R2's rule). */
function partsFit(parts: { partNumber: number }[], partBytes: number, size: number): boolean {
  const numbers = parts.map((part) => part.partNumber).sort((a, b) => a - b);
  if (numbers.some((n, i) => n !== i + 1)) return false;
  return (numbers.length - 1) * partBytes < size && size <= numbers.length * partBytes;
}
