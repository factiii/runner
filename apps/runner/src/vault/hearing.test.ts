import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { BoardAgentActionMap, RunnerVaultFile } from '@shared/all/domains/electron';
import type { TranscriptSegment } from '@shared/all/domains/mediaTranscript';
import { FsObjectStore } from '@shared/vault-core/objectStore';

import { openVaultDb, type VaultDb } from './db';
import type { Embedder } from './embedder';
import { VaultHearing } from './hearing';
import { VaultIngest } from './ingest';
import { RunnerVault } from './service';
import { heardFrom, type Transcriber, UnhearableError } from './transcriber';

// The store's own hearing with the model faked: which files are heard, that
// each is heard once, and that the words land where a device's do.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const ENGINE = path.resolve(__dirname, '../..');
const VECTOR = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
const embedder: Embedder = {
  state: () => 'ready',
  embed: async () => VECTOR,
  read: async () => [],
  stop: () => {}
};

let db: VaultDb;
let vault: RunnerVault;
let ingest: VaultIngest;
let hearing: VaultHearing;
/** What the fake hears in a file, by its bytes; the files it was handed. */
let says: (body: string) => string;
/** The timed pieces the fake hears a file in; null: one piece, its words. */
let timed: (body: string) => TranscriptSegment[] | null;
let heard: string[];
let state: ReturnType<Transcriber['state']>;

before(async () => {
  db = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
});
after(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.batch([{ sql: 'DELETE FROM "Post"' }, { sql: 'DELETE FROM "Upload"' }]);
  says = () => '';
  timed = () => null;
  heard = [];
  state = 'ready';
  const store = new FsObjectStore(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-vault-hearing-')));
  const transcriber: Transcriber = {
    state: () => state,
    hear: async (file) => {
      const body = fs.readFileSync(file, 'utf-8');
      heard.push(`${path.extname(file)}:${body}`);
      if (body === 'BROKEN') throw new UnhearableError('no sound');
      if (body === 'STUCK') throw new Error('The transcriber stopped (exit null): ');
      const text = says(body);
      return { text, cues: timed(body) ?? (text ? [{ startSec: 0, endSec: 1, text }] : []) };
    }
  };
  hearing = new VaultHearing(db, store, transcriber, () => ingest.kick());
  ingest = new VaultIngest(db, store, embedder, null, hearing);
  vault = new RunnerVault(db, store, '1', () => {}, ingest, null, null, { hearing });
});

async function add(name: string, body: string, contentType: string) {
  const bytes = Buffer.from(body);
  const { ticket } = (await vault.handle('vaultUploadStart', { name, size: bytes.length, contentType }, OWNER)) as {
    ticket: string;
  };
  const { file } = (await vault.handle(
    'vaultWrite',
    { ticket, offset: 0, content: bytes.toString('base64'), last: true },
    OWNER
  )) as { file: RunnerVaultFile };
  return file;
}

const settled = async () => {
  await hearing.settled();
  await ingest.settled();
  await hearing.settled();
};

const rowsOf = (id: string) =>
  db.query<{ text: string; vectors: number }>(
    `SELECT pc."text",
            (SELECT count(*)::int FROM "SearchVector" sv WHERE sv."postContentId" = pc."id") AS "vectors"
       FROM "_postUploads" pu JOIN "PostContent" pc ON pc."postId" = pu."A"
      WHERE pu."B" = $1 ORDER BY pc."seq"`,
    [id]
  );

const source = async (id: string) =>
  (await db.query<{ transcriptSource: string | null }>('SELECT "transcriptSource" FROM "Upload" WHERE "id" = $1', [id]))[0]
    ?.transcriptSource;

describe('the store’s own hearing', () => {
  it('hears a video and an audio file, never a document, and stores the words as a device’s are', async () => {
    says = (body) => `said in ${body}`;
    const video = await add('Events/talk.mkv', 'TALK', 'video/x-matroska');
    const audio = await add('memo.m4a', 'MEMO', 'audio/mp4');
    const doc = await add('notes.txt', 'plain notes', 'text/plain');
    await settled();
    assert.deepEqual(heard, ['.mkv:TALK', '.m4a:MEMO']);
    assert.deepEqual(await rowsOf(video.id), [
      { text: 'Events/talk.mkv', vectors: 1 },
      { text: 'said in TALK', vectors: 1 }
    ]);
    assert.equal(await source(video.id), 'SPEECH');
    assert.equal(await source(audio.id), 'SPEECH');
    assert.equal((await rowsOf(doc.id)).length, 1);
    const found = (await vault.handle('vaultFiles', { query: 'said in MEMO' }, OWNER)) as { files: RunnerVaultFile[] };
    assert.deepEqual(found.files.map((f) => f.id), [audio.id]);
    // Heard once: another kick hears nothing again.
    ingest.kick();
    await settled();
    assert.equal(heard.length, 2);
  });

  it('replaces the words a device heard with the whole file’s', async () => {
    state = 'missing';
    const video = await add('take.mp4', 'TAKE', 'video/mp4');
    await vault.handle('vaultTranscript', { uploadId: video.id, transcript: 'the first ten minutes' }, OWNER);
    await settled();
    assert.deepEqual(heard, [], 'nothing is heard until the part is added');
    state = 'ready';
    says = () => 'the first ten minutes and the two hours after';
    ingest.kick();
    await settled();
    assert.deepEqual(
      (await rowsOf(video.id)).map((r) => r.text),
      ['take.mp4', 'the first ten minutes and the two hours after']
    );
  });

  it('keeps a device’s words when the runner hears none, and does not retry a file it cannot read', async () => {
    const quiet = await add('quiet.mp4', 'QUIET', 'video/mp4');
    await vault.handle('vaultTranscript', { uploadId: quiet.id, transcript: 'a whisper' }, OWNER);
    const broken = await add('broken.mov', 'BROKEN', 'video/quicktime');
    await settled();
    ingest.kick();
    await settled();
    assert.deepEqual(heard, ['.mp4:QUIET', '.mov:BROKEN']);
    assert.deepEqual(
      (await rowsOf(quiet.id)).map((r) => r.text),
      ['quiet.mp4', 'a whisper']
    );
    assert.equal((await rowsOf(broken.id)).length, 1);
  });
  it('gives up on a file the transcriber keeps failing on, hears the rest, and tries it again when asked later', async () => {
    says = (body) => `said in ${body}`;
    // Both are in before either is heard, so the order does not turn on how
    // fast the second add is.
    state = 'missing';
    const stuck = await add('stuck.mp4', 'STUCK', 'video/mp4');
    const fine = await add('fine.mp4', 'FINE', 'video/mp4');
    await settled();
    state = 'ready';
    ingest.kick();
    await settled();
    // The next file is heard after its first failure, then it is tried to the cap.
    assert.deepEqual(heard, ['.mp4:STUCK', '.mp4:FINE', '.mp4:STUCK', '.mp4:STUCK']);
    assert.deepEqual((await rowsOf(fine.id)).map((r) => r.text), ['fine.mp4', 'said in FINE']);
    ingest.kick();
    await settled();
    assert.equal(heard.length, 4, 'a skipped file is not tried on the next kick');
    // Asked for now, it is not being heard; asked for an hour on, it is tried again.
    assert.deepEqual(await cuesOf(stuck.id), { state: 'none', cues: [] });
    await db.query(`UPDATE "RunnerHearingFailure" SET "failedAt" = "failedAt" - INTERVAL '2 hours'`);
    assert.deepEqual(await cuesOf(stuck.id), { state: 'hearing', cues: [] });
    await settled();
    assert.equal(heard.length, 7, 'tried to the cap once more');
    assert.deepEqual(await cuesOf(stuck.id), { state: 'none', cues: [] });
  });

  const cuesOf = (id: string) =>
    vault.handle('vaultTranscriptCues', { uploadId: id }, OWNER) as Promise<BoardAgentActionMap['vaultTranscriptCues']['result']>;

  it('keeps the times of what it heard, past a five-minute chunk, and answers them without waiting', async () => {
    const pieces = [
      { startSec: 1.25, endSec: 3.5, text: 'in the first chunk' },
      { startSec: 299.2, endSec: 300.9, text: 'across the boundary' },
      { startSec: 301.4, endSec: 305, text: 'in the second chunk' },
      { startSec: 7260.004, endSec: 7262.5, text: 'two hours in' }
    ];
    says = (body) => (body === 'TALK' ? pieces.map((p) => p.text).join(' ') : '');
    timed = (body) => (body === 'TALK' ? pieces : null);
    state = 'missing';
    const talk = await add('talk.mp4', 'TALK', 'video/mp4');
    const quiet = await add('quiet.mp4', 'QUIET', 'video/mp4');
    // No transcripts part: nothing to wait for.
    assert.deepEqual(await cuesOf(talk.id), { state: 'none', cues: [] });
    state = 'ready';
    // Not heard yet: it is being heard, and the answer does not wait.
    assert.deepEqual(await cuesOf(talk.id), { state: 'hearing', cues: [] });
    await settled();
    assert.deepEqual(await cuesOf(talk.id), { state: 'ready', cues: pieces });
    // Heard, and nothing is said in it.
    assert.deepEqual(await cuesOf(quiet.id), { state: 'ready', cues: [] });
    assert.deepEqual(heard, ['.mp4:TALK', '.mp4:QUIET']);
    await assert.rejects(cuesOf('3f2b8c1e-9a4d-4e7f-b1c2-0d9e8f7a6b5c'));
  });

  it('hears a file again when it was heard before timings were kept, once', async () => {
    says = () => 'said before timings';
    const old = await add('old.mp4', 'OLD', 'video/mp4');
    await settled();
    // As a runner from before left it: heard, no timed lines.
    await db.batch([
      { sql: 'DELETE FROM "RunnerHeardCue"' },
      { sql: 'UPDATE "RunnerHeardUpload" SET "timed" = false' }
    ]);
    assert.deepEqual(await cuesOf(old.id), { state: 'hearing', cues: [] });
    await settled();
    assert.deepEqual(await cuesOf(old.id), {
      state: 'ready',
      cues: [{ startSec: 0, endSec: 1, text: 'said before timings' }]
    });
    assert.deepEqual(heard, ['.mp4:OLD', '.mp4:OLD']);
    assert.deepEqual((await rowsOf(old.id)).map((r) => r.text), ['old.mp4', 'said before timings']);
  });

  it('keeps the timings a device sends with its words, and the runner’s own replace them', async () => {
    state = 'missing';
    const take = await add('take.mp4', 'TAKE', 'video/mp4');
    const sent = [{ startSec: 0.5, endSec: 2, text: 'heard in the browser' }];
    await vault.handle('vaultTranscript', { uploadId: take.id, transcript: 'heard in the browser', cues: sent }, OWNER);
    assert.deepEqual(await cuesOf(take.id), { state: 'ready', cues: sent });
    state = 'ready';
    says = () => 'the whole file';
    timed = () => [{ startSec: 0.4, endSec: 9, text: 'the whole file' }];
    ingest.kick();
    await settled();
    assert.deepEqual(await cuesOf(take.id), {
      state: 'ready',
      cues: [{ startSec: 0.4, endSec: 9, text: 'the whole file' }]
    });
  });

  it('reads the script’s pieces as timed lines; one from before timings starts where the last ended', () => {
    assert.deepEqual(
      heardFrom([
        { text: 'one', start: 299.5, end: 300.5 },
        { text: 'two', start: 300.5, end: 304 },
        { done: true }
      ]),
      {
        text: 'one two',
        cues: [
          { startSec: 299.5, endSec: 300.5, text: 'one' },
          { startSec: 300.5, endSec: 304, text: 'two' }
        ]
      }
    );
    assert.deepEqual(heardFrom([{ text: 'one', end: 4 }, { text: 'two', end: 9 }]).cues, [
      { startSec: 0, endSec: 4, text: 'one' },
      { startSec: 4, endSec: 9, text: 'two' }
    ]);
  });
});
