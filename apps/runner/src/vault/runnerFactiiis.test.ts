import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type {
  BoardAgentActionMap,
  RunnerFactiiiCall,
  RunnerOnlyFactiii,
  RunnerVaultFile
} from '@shared/all/domains/electron';
import type { VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import { FsObjectStore } from '@shared/vault-core/objectStore';

import { openVaultDb, type VaultDb } from './db';
import { RunnerVault } from './service';

// Factiiis made on the runner (.specs/factiiis.md "Factiiis on a runner"), on
// a real database: their ids never collide with Factiii's, they tag files
// beside Factiii's own tags, only the owner changes them, and a publish
// moves their tags to the id Factiii gave.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const BOB: VouchedScope = { role: 'member', spaceSlugs: [], userId: '2', name: 'Bob', boardIds: [10] };
const ENGINE = path.resolve(__dirname, '../..');
/** A factiii that lives on Factiii's server. */
const SERVER_FACTIII = 82;

let db: VaultDb;
let runner: RunnerVault;

before(async () => {
  db = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
});
after(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.batch([
    { sql: 'DELETE FROM "Post"' },
    { sql: 'DELETE FROM "Upload"' },
    { sql: 'DELETE FROM "Factiii"' },
    { sql: 'DELETE FROM "FactiiiShare"' },
    { sql: 'DELETE FROM "RunnerFactiiiSync"' }
  ]);
  const store = new FsObjectStore(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-factiiis-')));
  runner = new RunnerVault(db, store, '1', () => undefined, null, null, null, { storeName: 'runner' });
});

const call = async (payload: RunnerFactiiiCall, scope: VouchedScope = OWNER) =>
  ((await runner.handle('vaultFactiii', payload, scope)) as { factiiis: RunnerOnlyFactiii[] }).factiiis;

const files = async (scope: VouchedScope = OWNER, factiiiId?: number) =>
  (
    (await runner.handle('vaultFiles', factiiiId === undefined ? {} : { factiiiId }, scope)) as
      BoardAgentActionMap['vaultFiles']['result']
  ).files;

async function add(name: string): Promise<RunnerVaultFile> {
  const bytes = Buffer.from(name);
  const { ticket } = (await runner.handle(
    'vaultUploadStart',
    { name, size: bytes.length, contentType: 'text/plain' },
    OWNER
  )) as { ticket: string };
  const { file } = (await runner.handle(
    'vaultWrite',
    { ticket, offset: 0, content: bytes.toString('base64'), last: true },
    OWNER
  )) as { file: RunnerVaultFile };
  return file;
}

/** Tag a file's post with one of Factiii's own, as Categorize does. */
const tagServer = (uploadId: string) =>
  db.query(
    `INSERT INTO "PostFactiiiCount" ("factiiiId", "postId")
     SELECT $2, pu."A" FROM "_postUploads" pu WHERE pu."B" = $1`,
    [uploadId, SERVER_FACTIII]
  );

describe('factiiis made on a runner', () => {
  it('gives each an id below zero, which the table keeps and Factiii never uses', async () => {
    const [first] = await call({ op: 'save', name: 'Family Trip', description: 'Ours' });
    assert.deepEqual(
      { name: first.name, slug: first.slug, description: first.description, posts: first.posts },
      { name: 'Family Trip', slug: 'family-trip', description: 'Ours', posts: 0 }
    );
    assert.ok(first.id < 0);
    const both = await call({ op: 'save', name: 'Accounts' });
    assert.equal(both.length, 2);
    assert.ok(both.every((one) => one.id < 0));
    assert.equal(new Set(both.map((one) => one.id)).size, 2);
    // The database itself refuses an id Factiii could use.
    await assert.rejects(
      db.query(
        `INSERT INTO "Factiii" ("id", "name", "slug", "userId", "updatedAt") VALUES (82, 'x', 'x', 1, CURRENT_TIMESTAMP)`
      )
    );
    await assert.rejects(call({ op: 'save', name: 'family trip' }), /already have a factiii/);
    // Two saves of one name at the same moment make one.
    await Promise.allSettled([call({ op: 'save', name: 'Twice' }), call({ op: 'save', name: 'Twice' })]);
    assert.equal((await call({ op: 'list' })).filter((one) => one.name === 'Twice').length, 1);
    // A call that names an id of Factiii's is refused before it is read.
    await assert.rejects(call({ op: 'delete', id: SERVER_FACTIII }));
    await assert.rejects(call({ op: 'tag', id: SERVER_FACTIII, uploadId: (await add('a.txt')).id, on: true }));
  });

  it('tags files beside Factiii’s tags, filters by either, and keeps its tags through a rename', async () => {
    const [trip] = await call({ op: 'save', name: 'Trip' });
    const a = await add('a.txt');
    const b = await add('b.txt');
    await tagServer(a.id);
    await tagServer(b.id);
    const tagged = await call({ op: 'tag', id: trip.id, uploadId: a.id, on: true });
    assert.equal(tagged[0].posts, 1);
    // Tagging twice is one tag.
    await call({ op: 'tag', id: trip.id, uploadId: a.id, on: true });
    const listed = await files();
    assert.deepEqual(listed.find((f) => f.id === a.id)?.factiiiIds?.sort((x, y) => x - y), [trip.id, SERVER_FACTIII]);
    assert.deepEqual(listed.find((f) => f.id === b.id)?.factiiiIds, [SERVER_FACTIII]);
    assert.deepEqual((await files(OWNER, trip.id)).map((f) => f.name), ['a.txt']);
    assert.deepEqual((await files(OWNER, SERVER_FACTIII)).map((f) => f.name).sort(), ['a.txt', 'b.txt']);
    const [renamed] = await call({ op: 'save', id: trip.id, name: 'Summer Trip' });
    assert.deepEqual([renamed.id, renamed.name, renamed.posts], [trip.id, 'Summer Trip', 1]);
    assert.equal((await call({ op: 'tag', id: trip.id, uploadId: a.id, on: false }))[0].posts, 0);
    await assert.rejects(call({ op: 'tag', id: trip.id, uploadId: '00000000-0000-4000-8000-000000000000', on: true }));
  });

  it('is the owner’s to change; a reader is told only the ones on files they read', async () => {
    const [trip, work] = await call({ op: 'save', name: 'Trip' }).then(() => call({ op: 'save', name: 'Work' }));
    const open = await add('open.txt');
    const closed = await add('closed.txt');
    await call({ op: 'tag', id: trip.id, uploadId: open.id, on: true });
    await call({ op: 'tag', id: work.id, uploadId: closed.id, on: true });
    await runner.handle('vaultPublicSet', { uploadIds: [open.id], isPublic: true }, OWNER);
    assert.deepEqual((await call({ op: 'list' }, BOB)).map((f) => f.name), ['Trip']);
    await assert.rejects(call({ op: 'save', name: 'Mine' }, BOB), /Only the owner/);
    await assert.rejects(call({ op: 'delete', id: trip.id }, BOB), /Only the owner/);
    await assert.rejects(call({ op: 'tag', id: trip.id, uploadId: open.id, on: false }, BOB), /Only the owner/);
    await assert.rejects(call({ op: 'published', id: trip.id, serverId: 9 }, BOB), /Only the owner/);
  });

  it('deletes one with its tags and leaves Factiii’s tags alone', async () => {
    const [trip] = await call({ op: 'save', name: 'Trip' });
    const a = await add('a.txt');
    await tagServer(a.id);
    await call({ op: 'tag', id: trip.id, uploadId: a.id, on: true });
    assert.deepEqual(await call({ op: 'delete', id: trip.id }), []);
    assert.deepEqual((await files())[0].factiiiIds, [SERVER_FACTIII]);
  });

  it('records a publish: its tags name Factiii’s id, the runner’s row is gone, nothing else moves', async () => {
    const [trip] = await call({ op: 'save', name: 'Trip' });
    const a = await add('a.txt');
    const b = await add('b.txt');
    await tagServer(b.id);
    await call({ op: 'tag', id: trip.id, uploadId: a.id, on: true });
    await call({ op: 'tag', id: trip.id, uploadId: b.id, on: true });
    // Factiii made it with the id a post here already carries: one tag, not two.
    assert.deepEqual(await call({ op: 'published', id: trip.id, serverId: SERVER_FACTIII }), []);
    const listed = await files();
    assert.deepEqual(listed.map((f) => f.factiiiIds), [[SERVER_FACTIII], [SERVER_FACTIII]]);
    const sync = await db.query<{ factiiiId: number; serverId: number }>(
      'SELECT "factiiiId", "serverId" FROM "RunnerFactiiiSync"'
    );
    assert.deepEqual(sync, [{ factiiiId: trip.id, serverId: SERVER_FACTIII }]);
    // The owner is told which were published and when; a reader is not.
    const state = (scope: VouchedScope) =>
      runner.handle('vaultFactiii', { op: 'list' }, scope) as Promise<{ published: { serverId: number; syncedAt: string }[] }>;
    const { published } = await state(OWNER);
    assert.deepEqual(published.map((one) => one.serverId), [SERVER_FACTIII]);
    assert.ok(Math.abs(Date.parse(published[0].syncedAt) - Date.now()) < 60_000, 'a UTC time');
    assert.deepEqual((await state(BOB)).published, []);
    await assert.rejects(call({ op: 'published', id: trip.id, serverId: 5 }));
    // The next one made never reuses a published id.
    const [next] = await call({ op: 'save', name: 'Next' });
    assert.notEqual(next.id, trip.id);
  });
});
