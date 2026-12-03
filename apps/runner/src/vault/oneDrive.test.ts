import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type {
  BoardAgentActionMap,
  RunnerOneDriveState,
  RunnerVaultFile
} from '@shared/all/domains/electron';
import type { EmbedRequest } from '@shared/all/validators';
import { ONEDRIVE_ROOT_NAME } from '@shared/all/helpers/vaultStorageSources';
import { FsObjectStore, RUNNER_STORAGE_TICKET_SCHEME } from '@shared/vault-core/objectStore';

import { openVaultDb, type VaultDb } from './db';
import type { Embedder } from './embedder';
import { VaultIngest } from './ingest';
import { ONEDRIVE_AUTO_SYNC_GAP_MS, RunnerOneDrive } from './oneDrive';
import { RunnerVault } from './service';

// OneDrive on the runner against a faked Microsoft (sign-in and Graph), on a
// real database: the device-code sign-in and its sealed token, a folder
// synced into Runner Cloud and read by the store's own ingest, the change
// feed (changed, re-uploaded and deleted files), and what a synced file
// refuses.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const MEMBER = { role: 'member' as const, userId: '2', name: 'Member', vault: true, spaceSlugs: [] };
const ENGINE = path.resolve(__dirname, '../..');
const CLIENT_ID = '11111111-2222-3333-4444-555555555555';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const FOLDER = 'FOLDER1';

type Item = { id: string; name: string; parent: string; body?: string; cTag?: string; folder?: true };

/** What Microsoft holds, and what it was asked. */
const ms = {
  items: new Map<string, Item>(),
  /** What the change feed answers from the bookmark. */
  changes: [] as (Item | { id: string; deleted: true })[],
  signedIn: false,
  refreshRefused: false,
  refreshToken: 'refresh-1',
  calls: [] as string[]
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const wire = (item: Item | { id: string; deleted: true }) => {
  if ('deleted' in item) return { id: item.id, deleted: { state: 'deleted' } };
  return {
    id: item.id,
    name: item.name,
    // As Graph: a top-level item's parent is the root, by its path.
    parentReference: { id: item.parent, ...(item.parent === 'root' && { path: '/drive/root:' }) },
    ...(item.folder
      ? { folder: { childCount: 1 } }
      : { size: Buffer.byteLength(item.body ?? ''), cTag: item.cTag ?? 'c1', file: { mimeType: 'text/plain' } })
  };
};

const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  ms.calls.push(url);
  if (url.endsWith('/devicecode')) {
    return json({
      device_code: 'device-1',
      user_code: 'ABCD-EFGH',
      verification_uri: 'https://microsoft.com/devicelogin',
      expires_in: 900,
      interval: 5
    });
  }
  if (url.endsWith('/token')) {
    const form = new URLSearchParams(String(init?.body));
    if (form.get('grant_type') === 'refresh_token') {
      if (ms.refreshRefused) return json({ error: 'invalid_grant' }, 400);
      ms.refreshToken = `refresh-${Number(ms.refreshToken.split('-')[1]) + 1}`;
      return json({ access_token: 'access', refresh_token: ms.refreshToken, expires_in: 3600 });
    }
    if (!ms.signedIn) return json({ error: 'authorization_pending' }, 400);
    return json({ access_token: 'access', refresh_token: ms.refreshToken, expires_in: 3600 });
  }
  if (url.startsWith('https://dl.example/')) {
    const body = Buffer.from(ms.items.get(url.split('/').pop()!)?.body ?? '');
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '') ?? [];
    return new Response(body.subarray(Number(from), Number(to) + 1), { status: 206 });
  }
  if (url === `${GRAPH}/delta?token=1`) {
    return json({ value: ms.changes.map(wire), '@odata.deltaLink': `${GRAPH}/delta?token=1` });
  }
  if (url.startsWith(`${GRAPH}/me/drive/root/children`)) {
    return json({ value: [...ms.items.values()].filter((i) => i.parent === 'root').map(wire) });
  }
  // The drive itself, as Graph: its own id, and no parent.
  const ROOT: Item = { id: 'root', name: 'root', parent: '', folder: true };
  if (url.startsWith(`${GRAPH}/me/drive/root?`)) return json({ id: ROOT.id, name: ROOT.name });
  const [, id, rest] = /\/me\/drive\/items\/([^/?]+)(.*)$/.exec(url) ?? [];
  const item = id === ROOT.id ? ROOT : id ? ms.items.get(id) : undefined;
  if (!item) return json({ error: { code: 'itemNotFound' } }, 404);
  if (rest?.startsWith('/delta')) {
    // The folder and what is under it, as Graph lists a folder's delta.
    const under = (i: Item): boolean =>
      i.id === id || i.parent === id || (ms.items.has(i.parent) && under(ms.items.get(i.parent)!));
    return json({
      value: [...ms.items.values()].filter(under).map(wire),
      '@odata.deltaLink': `${GRAPH}/delta?token=1`
    });
  }
  if (rest === '/content') return new Response(item.body ?? '');
  if (rest === '') return json({ ...wire(item), '@microsoft.graph.downloadUrl': `https://dl.example/${item.id}` });
  return json(wire(item));
}) as typeof fetch;

class FakeEmbedder implements Embedder {
  state() {
    return 'ready' as const;
  }
  async embed(body: EmbedRequest) {
    return Array.from({ length: body.clipImage ? 512 : 768 }, (_, i) => (i === 0 ? 1 : 0));
  }
  async read() {
    return [];
  }
  stop() {}
}

let db: VaultDb;
let vault: RunnerVault;
let ingest: VaultIngest;
let oneDrive: RunnerOneDrive;
let tokenFile: string;
let clock: number;
const realFetch = globalThis.fetch;
const key = randomBytes(32);

const od = (payload: BoardAgentActionMap['vaultOneDrive']['payload'], scope: typeof OWNER | typeof MEMBER = OWNER) =>
  vault.handle('vaultOneDrive', payload, scope) as Promise<RunnerOneDriveState>;

const files = async () =>
  ((await vault.handle('vaultFiles', {}, OWNER)) as { files: RunnerVaultFile[] }).files.sort((a, b) =>
    a.name.localeCompare(b.name)
  );

async function connect() {
  await od({ op: 'connectStart', clientId: CLIENT_ID });
  ms.signedIn = true;
  return od({ op: 'connectPoll' });
}

async function syncNow() {
  await od({ op: 'sync', folderId: FOLDER });
  await oneDrive.settled();
  await ingest.settled();
}

before(async () => {
  globalThis.fetch = fakeFetch;
  db = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
});
after(async () => {
  globalThis.fetch = realFetch;
  await db.close();
});
beforeEach(async () => {
  await db.batch([
    { sql: 'DELETE FROM "Post"' },
    { sql: 'DELETE FROM "Upload"' },
    { sql: 'DELETE FROM "VaultFolder"' }
  ]);
  ms.items = new Map<string, Item>([
    [FOLDER, { id: FOLDER, name: 'Taxes', parent: 'root', folder: true }],
    ['SUB', { id: 'SUB', name: '2025', parent: FOLDER, folder: true }],
    ['A', { id: 'A', name: 'notes.txt', parent: FOLDER, body: 'alpha notes about deductions' }],
    ['B', { id: 'B', name: 'return.txt', parent: 'SUB', body: 'the filed return' }]
  ]);
  ms.changes = [];
  ms.signedIn = false;
  ms.refreshRefused = false;
  ms.refreshToken = 'refresh-1';
  ms.calls = [];
  clock = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-onedrive-'));
  tokenFile = path.join(dir, 'onedrive.sealed');
  const store = new FsObjectStore(path.join(dir, 'objects'), Date.now, RUNNER_STORAGE_TICKET_SCHEME);
  oneDrive = new RunnerOneDrive({
    db,
    ownerId: 1,
    tokenFile,
    key: () => key,
    kick: () => ingest.kick(),
    now: () => clock
  });
  ingest = new VaultIngest(db, store, new FakeEmbedder(), oneDrive);
  vault = new RunnerVault(db, store, '1', () => {}, ingest, null, null, null, {
    storeName: 'runner',
    oneDrive
  });
});

describe('OneDrive on the runner', () => {
  it('signs in with a device code and seals the token', async () => {
    const start = await od({ op: 'connectStart', clientId: CLIENT_ID });
    assert.equal(start.connected, false);
    assert.equal(start.signIn?.userCode, 'ABCD-EFGH');
    assert.equal((await od({ op: 'connectPoll' })).connected, false);
    ms.signedIn = true;
    const done = await od({ op: 'connectPoll' });
    assert.equal(done.connected, true);
    assert.equal(done.signIn, null);
    const onDisk = fs.readFileSync(tokenFile);
    assert.ok(!onDisk.includes('refresh-1'), 'the refresh token is not on disk in the clear');
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    // Read-only: the runner never asks Microsoft for write.
    assert.ok(!ms.calls.some((url) => url.includes('ReadWrite')));
  });

  it('lists the drive folders to pick from', async () => {
    await connect();
    const { browse } = await od({ op: 'browse' });
    assert.deepEqual(browse, [{ id: FOLDER, name: 'Taxes' }]);
  });

  it('syncs a folder into Runner Cloud and reads it without copying it', async () => {
    await connect();
    await syncNow();
    const listed = await files();
    assert.deepEqual(
      listed.map((f) => [f.name, f.ingestStatus, f.oneDrive, f.size]),
      [
        ['Taxes/2025/return.txt', 'EMBEDDED', true, 16],
        ['Taxes/notes.txt', 'EMBEDDED', true, 28]
      ]
    );
    const state = await od({ op: 'status' });
    assert.deepEqual(
      state.folders.map((f) => [f.id, f.name, f.status, f.files]),
      [[FOLDER, 'Taxes', 'SYNCED', 2]]
    );
    // Its text is in the index.
    const [row] = await db.query<{ text: string }>(
      `SELECT pc."text" FROM "PostContent" pc JOIN "_postUploads" pu ON pu."A" = pc."postId" WHERE pu."B" = $1`,
      [listed[1]!.id]
    );
    assert.equal(row?.text, 'alpha notes about deductions');
    // A download is Microsoft's bytes, a range at a time.
    const head = (await vault.handle('vaultDownload', { uploadId: listed[1]!.id }, OWNER)) as {
      ticket: string;
      size: number;
    };
    const { content } = (await vault.handle('vaultRead', { ticket: head.ticket, offset: 6, length: 5 }, OWNER)) as {
      content: string;
    };
    assert.equal(Buffer.from(content, 'base64').toString(), 'notes');
  });

  it('brings in what changed since the bookmark, and drops what is gone', async () => {
    await connect();
    await syncNow();
    const before = await files();
    ms.items.set('A', { ...ms.items.get('A')!, body: 'alpha notes, revised', cTag: 'c2' });
    ms.items.delete('B');
    ms.changes = [ms.items.get('A')!, { id: 'B', deleted: true }];
    clock += ONEDRIVE_AUTO_SYNC_GAP_MS;
    await oneDrive.autoSync();
    await ingest.settled();
    const now = await files();
    assert.deepEqual(
      now.map((f) => [f.id, f.name, f.size]),
      [[before[1]!.id, 'Taxes/notes.txt', 20]]
    );
    const [row] = await db.query<{ text: string }>(
      `SELECT pc."text" FROM "PostContent" pc JOIN "_postUploads" pu ON pu."A" = pc."postId" WHERE pu."B" = $1`,
      [now[0]!.id]
    );
    assert.equal(row?.text, 'alpha notes, revised');
  });

  it('tells the apps what is waiting to be read and what the last sync changed', async () => {
    await connect();
    await od({ op: 'sync', folderId: FOLDER });
    await oneDrive.settled();
    // Listed and being read: the banner's "Reading" counts these down (how
    // far the ingest got by now is the ingest's business).
    let state = await od({ op: 'status' });
    assert.equal(state.folders[0]?.files, 2);
    assert.equal(typeof state.folders[0]?.pending, 'number');
    assert.deepEqual(
      { ...state.lastRun, finishedAt: undefined },
      { folderName: 'Taxes', added: 2, changed: 0, removed: 0, finishedAt: undefined }
    );
    await ingest.settled();
    state = await od({ op: 'status' });
    assert.deepEqual(
      state.folders.map((f) => [f.pending, f.failed]),
      [[0, 0]]
    );

    // An unattended pass that changed one file and lost another says so.
    ms.items.set('A', { ...ms.items.get('A')!, body: 'changed', cTag: 'c2' });
    ms.items.delete('B');
    ms.changes = [ms.items.get('A')!, { id: 'B', deleted: true }];
    clock += ONEDRIVE_AUTO_SYNC_GAP_MS;
    await oneDrive.autoSync();
    state = await od({ op: 'status' });
    assert.deepEqual(
      [state.lastRun?.added, state.lastRun?.changed, state.lastRun?.removed],
      [0, 1, 1]
    );

    // One that found nothing leaves the last run as it was.
    ms.changes = [];
    clock += ONEDRIVE_AUTO_SYNC_GAP_MS;
    await oneDrive.autoSync();
    assert.equal((await od({ op: 'status' })).lastRun?.changed, 1);
  });

  it('checks unattended at most once per gap', async () => {
    await connect();
    await syncNow();
    await oneDrive.autoSync();
    ms.calls = [];
    await oneDrive.autoSync();
    assert.deepEqual(ms.calls, []);
    clock += ONEDRIVE_AUTO_SYNC_GAP_MS;
    await oneDrive.autoSync();
    assert.ok((ms.calls as string[]).some((url) => url.endsWith('/delta?token=1')));
  });

  it('keeps a synced file on a delete, and removes it with its folder', async () => {
    await connect();
    await syncNow();
    const ids = (await files()).map((f) => f.id);
    assert.deepEqual(await vault.handle('vaultDelete', { uploadIds: ids }, OWNER), { deleted: 0, kept: 2 });
    assert.equal((await files()).length, 2);
    const state = await od({ op: 'unsync', folderId: FOLDER });
    assert.deepEqual(state.folders, []);
    assert.deepEqual(await files(), []);
    const [{ count }] = await db.query<{ count: number }>('SELECT count(*)::int AS "count" FROM "Post"');
    assert.equal(count, 0);
  });

  it('takes over a synced folder inside the one synced next, without reading it again', async () => {
    await connect();
    await od({ op: 'sync', folderId: 'SUB' });
    await oneDrive.settled();
    await ingest.settled();
    const [inner, ...rest] = await files();
    assert.equal(inner?.name, '2025/return.txt');
    assert.equal(rest.length, 0);
    const reads = ms.calls.filter((url) => url.includes('dl.example/B')).length;

    await syncNow();
    const listed = await files();
    assert.deepEqual(
      listed.map((f) => [f.name, f.ingestStatus]),
      [
        ['Taxes/2025/return.txt', 'EMBEDDED'],
        ['Taxes/notes.txt', 'EMBEDDED']
      ]
    );
    // The same record, under its new path, and its bytes not read again.
    assert.equal(listed[0]!.id, inner!.id);
    assert.equal(ms.calls.filter((url) => url.includes('dl.example/B')).length, reads);
    const state = await od({ op: 'status' });
    assert.deepEqual(
      state.folders.map((f) => [f.id, f.files]),
      [[FOLDER, 2]]
    );
  });

  it('syncs the whole drive, taking over what was synced and refusing more', async () => {
    await connect();
    await syncNow();
    const state = await od({ op: 'sync', folderId: 'root' });
    assert.equal(state.syncAll, true);
    await oneDrive.settled();
    await ingest.settled();
    assert.deepEqual(
      (await od({ op: 'status' })).folders.map((f) => [f.id, f.name, f.files]),
      [['root', ONEDRIVE_ROOT_NAME, 2]]
    );
    assert.deepEqual(
      (await files()).map((f) => f.name),
      ['All of OneDrive/Taxes/2025/return.txt', 'All of OneDrive/Taxes/notes.txt']
    );
    await assert.rejects(od({ op: 'sync', folderId: FOLDER }), /inside All of OneDrive/);
  });

  it('refuses a folder inside one already synced', async () => {
    await connect();
    await syncNow();
    await assert.rejects(od({ op: 'sync', folderId: 'SUB' }), /inside Taxes, which is already synced/);
    assert.deepEqual(
      (await od({ op: 'status' })).folders.map((f) => f.id),
      [FOLDER]
    );
  });

  it('asks for a new sign-in when Microsoft refuses the saved one', async () => {
    await connect();
    await syncNow();
    ms.refreshRefused = true;
    clock += 2 * 60 * 60_000;
    await assert.rejects(od({ op: 'browse' }), /Sign in again/);
    const state = await od({ op: 'status' });
    assert.equal(state.connected, false);
    assert.equal(state.needsReconnect, true);
    // What was synced stays.
    assert.equal((await files()).length, 2);
  });

  it('forgets the sign-in on disconnect', async () => {
    await connect();
    assert.equal((await od({ op: 'disconnect' })).connected, false);
    assert.equal(fs.existsSync(tokenFile), false);
    await assert.rejects(od({ op: 'browse' }), /not connected/);
  });

  it('is the owner’s alone, and never the Vault’s', async () => {
    await db.query(
      `INSERT INTO "VaultShare" ("ownerId", "memberId", "status", "acceptedAt") VALUES (1, 2, 'ACCEPTED', CURRENT_TIMESTAMP)
       ON CONFLICT DO NOTHING`
    );
    await assert.rejects(od({ op: 'status' }, MEMBER), /Only the owner/);
    const theVault = new RunnerVault(db, new FsObjectStore(fs.mkdtempSync(path.join(os.tmpdir(), 'v-'))), '1', () => {});
    await assert.rejects(theVault.handle('vaultOneDrive', { op: 'status' }, OWNER), /never the Vault/);
  });
});
