import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { RunnerRecordingCopyStatus, RunnerStoreName, RunnerVaultFile } from '@shared/all/domains/electron';
import { RUNNER_NO_CAPTIONS } from '@shared/all/domains/recordingCompose';
import { RUNNER_NO_FFMPEG } from '@shared/all/validators';
import { FsObjectStore } from '@shared/vault-core/objectStore';

import { JobRegistry } from '../activity/registry';
import { openVaultDb, type VaultDb } from './db';
import { COPY_GONE, RecordingJobs, type RecordingJobsOptions } from './recordingJobs';
import type { RunTool } from './recordingTrim';
import { RunnerVault } from './service';

// A long recording edited where its file is (.specs/screen-recording-places.md →
// Long recordings): `recordingCopy` cuts a stored file into a new one, pulls
// a Factiii file into a store, sends a stored one to Factiii in parts, and moves
// one between the Vault and Runner. The old copy stays unless asked,
// a failed step stores nothing, and the job shows in Activity with its
// progress. ffmpeg and Factiii are fakes.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const MEMBER = { role: 'member' as const, spaceSlugs: [], userId: '2', name: 'Member', vault: true };
const ENGINE = path.resolve(__dirname, '../..');
const TOOLS = { ffmpeg: '/bin/ffmpeg', ffprobe: '/bin/ffprobe' };
const MIB = 1024 * 1024;

const dbs: VaultDb[] = [];
const stores = {} as Record<RunnerStoreName, RunnerVault>;
const jobs = new JobRegistry({ history: null });

/** ffprobe answers keyframes every second (and a 640x360 frame); ffmpeg
 *  writes "CUT" as the cut and "JPEG" as the poster. */
const fakeTools: RunTool = async (file, args) => {
  if (file === TOOLS.ffprobe) return args.includes('stream=width,height') ? '640,360\n' : '0.0,K_\n1.0,K_\n2.0,K_\n';
  // Asked for its filters: none that draw captions.
  if (args.includes('-filters')) return '';
  const output = args[args.length - 1]!;
  fs.writeFileSync(output, output.endsWith('.jpg') ? 'JPEG' : 'CUT');
  return '';
};

const jobsWith = (options: Partial<RecordingJobsOptions> = {}) =>
  new RecordingJobs({
    store: (name) => stores[name],
    startJob: (input) => jobs.start(input),
    ffmpeg: () => TOOLS,
    runTool: fakeTools,
    freeBytes: () => null,
    partRetryMs: 1,
    ...options
  });

async function save(store: RunnerStoreName, bytes: Buffer, transcript?: string): Promise<RunnerVaultFile> {
  const vault = stores[store];
  const { ticket } = (await vault.handle(
    'vaultUploadStart',
    { name: 'screen-recording.mp4', size: bytes.length, contentType: 'video/mp4', ...(transcript && { recording: { transcript } }) },
    OWNER
  )) as { ticket: string };
  let file: RunnerVaultFile | null = null;
  const chunk = 384 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const end = Math.min(bytes.length, offset + chunk);
    ({ file } = (await vault.handle(
      'vaultWrite',
      { ticket, offset, content: bytes.subarray(offset, end).toString('base64'), last: end === bytes.length },
      OWNER
    )) as { file: RunnerVaultFile | null });
  }
  return file!;
}

async function finished(recordings: RecordingJobs, jobId: string): Promise<RunnerRecordingCopyStatus> {
  for (;;) {
    const status = recordings.status({ jobId });
    if (status.status !== 'running') return status;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const ids = async (store: RunnerStoreName) =>
  ((await stores[store].handle('vaultFiles', {}, OWNER)) as { files: RunnerVaultFile[] }).files.map((f) => f.id);

const bytesOf = async (store: RunnerStoreName, uploadId: string): Promise<string> => {
  const head = (await stores[store].handle('vaultDownload', { uploadId }, OWNER)) as { ticket: string; size: number };
  const { content } = (await stores[store].handle('vaultRead', { ticket: head.ticket, offset: 0, length: head.size }, OWNER)) as {
    content: string;
  };
  return Buffer.from(content, 'base64').toString();
};

const wordsOf = (store: RunnerStoreName, uploadId: string) =>
  stores[store].recordingWords(uploadId).then((rows) => rows.map((row) => row.text));

/** A fetch that serves `body` for a GET and keeps every PUT. */
function fakeCloud(body: Buffer, failPart?: number) {
  const puts: { url: string; size: number }[] = [];
  const fetcher = (async (url: string, init?: { method?: string; body?: Buffer }) => {
    if (init?.method === 'PUT') {
      if (url.endsWith(`/${failPart}`)) return new Response(null, { status: 500 });
      puts.push({ url, size: init.body!.length });
      return new Response(null, { status: 200 });
    }
    return new Response(new Uint8Array(body), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetcher, puts };
}

before(async () => {
  for (const name of ['vault', 'runner'] as const) {
    const db = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
    dbs.push(db);
    stores[name] = new RunnerVault(
      db,
      new FsObjectStore(fs.mkdtempSync(path.join(os.tmpdir(), `runner-long-${name}-`))),
      '1',
      () => undefined,
      null,
      null,
      null,
      { storeName: name }
    );
  }
});
after(async () => {
  for (const db of dbs) await db.close();
});

describe('a long recording edited on the runner', () => {
  it('cuts a stored file into a new one with its words and a poster, and keeps the old one', async () => {
    const old = await save('runner', Buffer.from('THE WHOLE TAKE'), 'what was said');
    const recordings = jobsWith();
    const { jobId } = await recordings.start(
      { from: { store: 'runner', uploadId: old.id }, to: { store: 'runner' }, trim: { startSec: 1.5, endSec: 2.5 } },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.equal(done.progress, 1);
    assert.equal(await bytesOf('runner', done.file!.id), 'CUT');
    assert.deepEqual(await wordsOf('runner', done.file!.id), ['what was said']);
    assert.deepEqual(done.poster, { jpeg: Buffer.from('JPEG').toString('base64'), width: 640, height: 360 });
    assert.ok((await ids('runner')).includes(old.id));
    const job = jobs.recent().find((j) => j.title === 'Trimming a screen recording');
    assert.equal(job?.status, 'done');
  });

  it('deletes the old file when asked, once the new one is stored', async () => {
    const old = await save('vault', Buffer.from('VAULT TAKE'));
    const recordings = jobsWith();
    const { jobId } = await recordings.start(
      { from: { store: 'vault', uploadId: old.id }, to: { store: 'vault' }, trim: { startSec: 1, endSec: 2 }, deleteSource: true },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    const left = await ids('vault');
    assert.ok(!left.includes(old.id));
    assert.ok(left.includes(done.file!.id));
    // The Vault sends nothing to Factiii: no poster.
    assert.equal(done.poster, null);
    assert.equal(jobs.recent()[0]?.vault, true);
  });

  it('moves a file between the Vault and Runner with its words', async () => {
    const old = await save('vault', Buffer.from('MOVE ME'), 'moving words');
    const recordings = jobsWith();
    const { jobId } = await recordings.start(
      { from: { store: 'vault', uploadId: old.id }, to: { store: 'runner' }, deleteSource: true },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.equal(await bytesOf('runner', done.file!.id), 'MOVE ME');
    assert.deepEqual(await wordsOf('runner', done.file!.id), ['moving words']);
    assert.ok(!(await ids('vault')).includes(old.id));
  });

  it('pulls a Factiii file from its signed URL into a store, cut', async () => {
    const take = Buffer.from('CLOUD TAKE BYTES');
    const recordings = jobsWith({ fetch: fakeCloud(take).fetcher });
    const { jobId } = await recordings.start(
      {
        from: { url: 'https://r2.example.com/take.mp4', size: take.length, name: 'screen-recording.mp4', contentType: 'video/mp4' },
        to: { store: 'runner' },
        trim: { startSec: 1, endSec: 2 },
        transcript: 'kept words'
      },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.equal(await bytesOf('runner', done.file!.id), 'CUT');
    assert.deepEqual(await wordsOf('runner', done.file!.id), ['kept words']);
  });

  it('stores nothing when the Factiii file does not arrive whole', async () => {
    const before = await ids('vault');
    const recordings = jobsWith({ fetch: fakeCloud(Buffer.from('SHORT')).fetcher });
    const { jobId } = await recordings.start(
      { from: { url: 'https://r2.example.com/take.mp4', size: 99, name: 'take.mp4', contentType: 'video/mp4' }, to: { store: 'vault' } },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'failed');
    assert.match(done.error ?? '', /did not arrive whole/);
    assert.deepEqual(await ids('vault'), before);
  });

  it('sends a stored file to Factiii in its parts, every part but the last whole', async () => {
    const take = Buffer.alloc(11 * MIB, 7);
    const old = await save('runner', take);
    const cloud = fakeCloud(take);
    const recordings = jobsWith({ fetch: cloud.fetcher });
    const parts = [1, 2, 3].map((partNumber) => ({ partNumber, url: `https://r2.example.com/part/${partNumber}` }));
    const { jobId } = await recordings.start(
      { from: { store: 'runner', uploadId: old.id }, to: { parts, partBytes: 5 * MIB } },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(
      cloud.puts.map((put) => put.size),
      [5 * MIB, 5 * MIB, MIB]
    );
    // The runner file stays until the app has saved the Factiii draft.
    assert.ok((await ids('runner')).includes(old.id));
  });

  it('fails when Factiii keeps refusing a part', async () => {
    const take = Buffer.from('PART TAKE');
    const old = await save('runner', take);
    const recordings = jobsWith({ fetch: fakeCloud(take, 1).fetcher });
    const { jobId } = await recordings.start(
      { from: { store: 'runner', uploadId: old.id }, to: { parts: [{ partNumber: 1, url: 'https://r2.example.com/part/1' }], partBytes: 5 * MIB } },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'failed');
    assert.match(done.error ?? '', /part 1/);
  });

  it('refuses before a byte moves: a member, a trim with no ffmpeg, parts that do not fit, a trim sent to Factiii', async () => {
    const old = await save('runner', Buffer.from('X'.repeat(10)));
    const from = { store: 'runner' as const, uploadId: old.id };
    await assert.rejects(jobsWith().start({ from, to: { store: 'runner' } }, MEMBER), /owner/);
    await assert.rejects(
      jobsWith({ ffmpeg: () => null }).start({ from, to: { store: 'runner' }, trim: { startSec: 1, endSec: 2 } }, OWNER),
      (err: Error) => err.message === RUNNER_NO_FFMPEG
    );
    const parts = [{ partNumber: 2, url: 'https://r2.example.com/part/2' }];
    await assert.rejects(jobsWith().start({ from, to: { parts, partBytes: 5 * MIB } }, OWNER), /parts do not match/);
    await assert.rejects(
      jobsWith().start(
        { from, to: { parts: [{ partNumber: 1, url: 'https://r2.example.com/1' }], partBytes: 5 * MIB }, trim: { startSec: 1, endSec: 2 } },
        OWNER
      ),
      /cut there/
    );
  });

  it('makes a new video from two clips, captioned, and keeps the clips', async () => {
    const first = await save('runner', Buffer.from('ONE'));
    const second = await save('runner', Buffer.from('TWO'));
    const asked: string[][] = [];
    const tools: RunTool = async (file, args) => {
      asked.push(args);
      if (args.includes('-filters')) return ' ... subtitles         V->V       Render text subtitles\n';
      if (args.includes('json'))
        return JSON.stringify({ streams: [{ codec_type: 'video', width: 1280, height: 720 }], format: { duration: '4' } });
      return fakeTools(file, args, 0);
    };
    const recordings = jobsWith({ runTool: tools });
    const { jobId } = await recordings.compose(
      {
        clips: [
          { from: { store: 'runner', uploadId: first.id }, trim: { startSec: 1, endSec: 3 } },
          { from: { store: 'runner', uploadId: second.id }, captions: [{ startSec: 0, endSec: 1, text: 'hello there' }] }
        ],
        to: { store: 'runner' },
        name: 'new-video.mp4',
        vertical: true,
        captions: true
      },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.equal(await bytesOf('runner', done.file!.id), 'CUT');
    assert.deepEqual(await wordsOf('runner', done.file!.id), ['hello there']);
    assert.ok(done.poster);
    const encode = asked.find((args) => args.includes('-filter_complex'))!;
    assert.match(encode.join(' '), /trim=start=1:end=3.*subtitles=/);
    assert.equal(await bytesOf('runner', first.id), 'ONE');
    assert.equal(await bytesOf('runner', second.id), 'TWO');
  });

  it('makes a video with a transition and a sound under it, each file read as a clip is', async () => {
    const first = await save('runner', Buffer.from('ONE'));
    const music = await save('runner', Buffer.from('SONG'));
    const asked: string[][] = [];
    const tools: RunTool = async (file, args) => {
      asked.push(args);
      if (args.includes('json'))
        return JSON.stringify({
          streams: [{ codec_type: 'video', width: 1280, height: 720 }, { codec_type: 'audio' }],
          format: { duration: '4' }
        });
      return fakeTools(file, args, 0);
    };
    const recordings = jobsWith({ runTool: tools });
    const { jobId } = await recordings.compose(
      {
        clips: [
          { from: { store: 'runner', uploadId: first.id }, transition: { type: 'fade', durationSec: 1 } },
          { from: { store: 'runner', uploadId: first.id } }
        ],
        audio: [{ from: { store: 'runner', uploadId: music.id }, startSec: 1, volume: 0.5, fadeOutSec: 2 }],
        duck: 0.5,
        to: { store: 'runner' },
        name: 'with-music.mp4',
        vertical: false,
        captions: false
      },
      OWNER
    );
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    const encode = asked.find((args) => args.includes('-filter_complex'))!;
    assert.equal(encode.filter((arg) => arg === '-i').length, 3);
    const filters = encode[encode.indexOf('-filter_complex') + 1];
    assert.match(filters, /xfade=transition=fade:duration=1:offset=3\[vc\]/);
    // 4 + 4 − 1 = 7 s of video: the 4 s sound from 1 s ends at 5.
    assert.ok(filters.includes("[ac]volume=0.5:enable='between(t,1,5)'[ad]"), filters);
    assert.ok(filters.includes('[2:a]atrim=start=0:end=4,asetpts=PTS-STARTPTS,volume=0.5,afade=t=out:st=2:d=2,'), filters);
    assert.equal(await bytesOf('runner', music.id), 'SONG');
    await assert.rejects(
      recordings.compose(
        {
          clips: [{ from: { store: 'runner', uploadId: first.id }, transition: { type: 'spin', durationSec: 1 } }],
          to: { store: 'runner' },
          name: 'x.mp4',
          vertical: false,
          captions: false
        },
        OWNER
      )
    );
  });

  it('makes a video with overlays: a video and an image read as a clip is, drawn in their boxes, the video’s sound mixed in', async () => {
    const first = await save('runner', Buffer.from('ONE'));
    const camera = await save('runner', Buffer.from('CAM'));
    const picture = await save('runner', Buffer.from('PIC'));
    const asked: string[][] = [];
    const tools: RunTool = async (file, args) => {
      asked.push(args);
      if (args.includes('json'))
        return JSON.stringify({
          streams: [{ codec_type: 'video', width: 1280, height: 720 }, { codec_type: 'audio' }],
          // The third file probed is the image: it has no length.
          format: asked.filter((a) => a.includes('json')).length === 3 ? {} : { duration: '4' }
        });
      return fakeTools(file, args, 0);
    };
    const recordings = jobsWith({ runTool: tools });
    const compose = {
      clips: [{ from: { store: 'runner', uploadId: first.id } }],
      overlays: [
        { from: { store: 'runner', uploadId: camera.id }, startSec: 1, x: 0.05, y: 0.6, w: 0.25, shape: 'circle', border: true },
        { from: { store: 'runner', uploadId: picture.id }, image: true, startSec: 0, lengthSec: 2, x: 0.5, y: 0, w: 0.5 }
      ],
      to: { store: 'runner' },
      name: 'with-overlays.mp4',
      vertical: false,
      captions: false
    };
    const { jobId } = await recordings.compose(compose, OWNER);
    const done = await finished(recordings, jobId);
    assert.equal(done.status, 'done', done.error ?? '');
    const encode = asked.find((args) => args.includes('-filter_complex'))!;
    assert.equal(encode.filter((arg) => arg === '-i').length, 3);
    assert.ok(encode.join(' ').includes('-loop 1 -framerate 30 -t 4 -i'), encode.join(' '));
    const filters = encode[encode.indexOf('-filter_complex') + 1];
    assert.ok(filters.includes("crop='min(iw\\,ih)':'min(iw\\,ih)',scale=320:320,"), filters);
    assert.ok(filters.includes("[o0r0][p0]overlay=x=64:y=432:eof_action=pass:enable='between(t,1,4)'[o0p0]"), filters);
    assert.ok(filters.includes("[o0p0][p1]overlay=x=640:y=0:eof_action=pass:enable='between(t,0,2)'[o1p1]"), filters);
    assert.ok(filters.includes('[1:a]atrim=start=0:end=3,'), filters);
    assert.equal(encode[encode.indexOf('-map') + 1], '[o1p1]');
    assert.equal(await bytesOf('runner', camera.id), 'CAM');
    // A box outside the frame, a shape that is not one, too many.
    const bad = (overlay: object) =>
      assert.rejects(recordings.compose({ ...compose, overlays: [{ ...compose.overlays[0], ...overlay }] }, OWNER));
    await bad({ x: 1.2 });
    await bad({ w: 0.01 });
    await bad({ shape: 'star' });
    await bad({ fadeInSec: 2 });
    await assert.rejects(recordings.compose({ ...compose, overlays: Array.from({ length: 7 }, () => compose.overlays[0]) }, OWNER));
  });

  it('refuses captions an ffmpeg cannot draw', async () => {
    const file = await save('runner', Buffer.from('ONE'));
    const compose = {
      clips: [{ from: { store: 'runner', uploadId: file.id } }],
      to: { store: 'runner' },
      name: 'new-video.mp4',
      vertical: false,
      captions: true
    };
    await assert.rejects(jobsWith().compose(compose, OWNER), (err: Error) => err.message === RUNNER_NO_CAPTIONS);
    await assert.rejects(jobsWith().compose(compose, MEMBER), /owner/);
    // Text and stickers are drawn the same way; a bad one is not a request.
    const mark = { startSec: 0, lengthSec: 2, x: 0.1, y: 0.1, size: 0.06, color: '#ffffff', text: 'Hello' };
    const marked = (marks: object[]) => jobsWith().compose({ ...compose, captions: false, marks }, OWNER);
    await assert.rejects(marked([mark]), (err: Error) => err.message === RUNNER_NO_CAPTIONS);
    await assert.rejects(marked([{ ...mark, sticker: 'star' }]), (err: Error) => err.message !== RUNNER_NO_CAPTIONS);
    await assert.rejects(marked(Array.from({ length: 13 }, () => mark)), (err: Error) => err.message !== RUNNER_NO_CAPTIONS);
  });

  it('answers a job it does not know (a restart since) as failed', () => {
    assert.equal(jobsWith().status({ jobId: '00000000-0000-4000-8000-000000000000' }).error, COPY_GONE);
  });
});
