import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import type {
  BoardAgentActionMap,
  RunnerRecordingCopyStatus,
  RunnerStoreName,
  RunnerVaultFile
} from '@shared/all/domains/electron';
import type { VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import { chunkPages } from '@shared/all/helpers/postContent';
import {
  RUNNER_DISK_FULL,
  RUNNER_NO_FFMPEG,
  RUNNER_VAULT_READ_CHUNK_BYTES,
  RUNNER_VAULT_WRITE_CHUNK_BYTES,
  recordingCopySchema,
  recordingCopyStatusSchema
} from '@shared/all/validators';

import type { StartJob } from '../activity/registry';
import { type FfmpegTools, findFfmpeg, posterFrame, type RunTool, trimRecordingFile, trimWorkspace } from './recordingTrim';
import { DISK_HEADROOM_BYTES, diskFreeBytes, type RecordingWords, type RunnerVault } from './service';

// A long recording edited where its file already is, never through the
// device (.specs/screen-recording.md → Long recordings): `recordingCopy`.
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
type Source = { store: RunnerStoreName; uploadId: string } | { url: string };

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
    // A stored file's size, name and type, and a ticket to read it; a
    // missing file or a locked Vault is refused here.
    const from =
      'store' in copy.from
        ? {
            ...((await this.options
              .store(copy.from.store)
              .handle('vaultDownload', { uploadId: copy.from.uploadId }, scope)) as BoardAgentActionMap['vaultDownload']['result']),
            source: copy.from as Source
          }
        : { ...copy.from, ticket: null, source: { url: copy.from.url } as Source };
    // A locked Vault or a Runner being encrypted refuses here.
    if ('store' in copy.to) this.options.store(copy.to.store);
    else if (!partsFit(copy.to.parts, copy.to.partBytes, from.size)) {
      throw new Error('The Factiii parts do not match the file.');
    }
    // The take, its cut and the store's copy may all be on this disk at once.
    const free = (this.options.freeBytes ?? (() => diskFreeBytes(os.tmpdir())))();
    if (free !== null && free < from.size * (copy.trim ? 3 : 2) + DISK_HEADROOM_BYTES) throw new Error(RUNNER_DISK_FULL);

    const jobId = randomUUID();
    const state: RunnerRecordingCopyStatus = { status: 'running', progress: 0, file: null, poster: null, error: null };
    this.jobs.set(jobId, state);
    const abort = new AbortController();
    const intoVault = ('store' in copy.from && copy.from.store === 'vault') || ('store' in copy.to && copy.to.store === 'vault');
    const job =
      this.options.startJob?.({
        type: 'recording',
        title: copy.trim ? 'Trimming a screen recording' : 'Moving a screen recording',
        vault: intoVault,
        stop: () => abort.abort()
      }) ?? null;
    const progress = (value: number) => {
      state.progress = value;
      job?.setProgress(value);
    };
    void this.run(copy, from, tools, scope, progress, abort.signal)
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
    from: { size: number; name: string; contentType: string; ticket: string | null; source: Source },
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
