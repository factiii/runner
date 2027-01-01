import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { BoardAgentActionMap, RunnerVaultFile } from '@shared/all/domains/electron';
import type { VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import { VAULT_NEVER_SHARED } from '@shared/vault-core/access';
import { FsObjectStore } from '@shared/vault-core/objectStore';

import { type AskEngines, VaultAsk } from './ask';
import { openVaultDb, type VaultDb } from './db';
import { RunnerVault } from './service';

// What a member of a board the runner is on reads in Runner
// (.specs/runner-vault.md "Sharing"), on a real database: the owner's public
// files and the ones carrying a factiii shared with them or their board, by
// the rule Factiii's server runs (shared/vault-core/postAccess.ts). Nothing
// else, and never the Vault.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const BOARD = 10;
const HAPPY = 100;
const boardMember = (userId: string, boardIds: number[] = [BOARD]): VouchedScope => ({
  role: 'member',
  spaceSlugs: [],
  userId,
  name: `user ${userId}`,
  boardIds
});
const BOB = boardMember('2');
const EVE = boardMember('3', [BOARD + 1]);
const ENGINE = path.resolve(__dirname, '../..');

let db: VaultDb;
let runner: RunnerVault;
let vault: RunnerVault;
let reports = 0;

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
    { sql: 'DELETE FROM "VaultShare"' },
    { sql: 'DELETE FROM "FactiiiShare"' }
  ]);
  reports = 0;
  const store = new FsObjectStore(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-board-share-')));
  const make = (storeName: 'runner' | 'vault') =>
    new RunnerVault(db, store, '1', () => (reports += 1), null, null, null, { storeName });
  runner = make('runner');
  vault = make('vault');
});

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

/** Tag a file's post with a factiii, as Categorize does. */
const tag = (uploadId: string, factiiiId = HAPPY) =>
  db.query(
    `INSERT INTO "PostFactiiiCount" ("factiiiId", "postId")
     SELECT $2, pu."A" FROM "_postUploads" pu WHERE pu."B" = $1`,
    [uploadId, factiiiId]
  );

const names = async (scope: VouchedScope) =>
  (
    (await runner.handle('vaultFiles', {}, scope)) as BoardAgentActionMap['vaultFiles']['result']
  ).files
    .map((file) => file.name)
    .sort();

const share = (shares: BoardAgentActionMap['vaultFactiiiShares']['payload']['shares']) =>
  runner.handle('vaultFactiiiShares', { shares }, OWNER);

describe('a board member in Runner', () => {
  it('lists a file at the time it was added, in UTC, whatever zone the machine is in', async () => {
    const before = Date.now();
    const added = await add('now.txt');
    const { files } = (await runner.handle('vaultFiles', {}, OWNER)) as BoardAgentActionMap['vaultFiles']['result'];
    for (const file of [added, files[0]]) {
      assert.match(file.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      // Not the driver's local-time parse, which read it hours off.
      assert.ok(Math.abs(new Date(file.createdAt).getTime() - before) < 60_000, file.createdAt);
    }
  });

  it('reads nothing of a private file until something is shared', async () => {
    const file = await add('private.txt');
    assert.deepEqual(await names(BOB), []);
    await assert.rejects(runner.handle('vaultDownload', { uploadId: file.id }, BOB));
    await assert.rejects(runner.handle('vaultTranscriptCues', { uploadId: file.id }, BOB));
    assert.deepEqual(await names(OWNER), ['private.txt']);
    assert.equal(await runner.sharesWithBoards(), false);
  });

  it('reads a public file, listed, searched and downloaded; private again closes it', async () => {
    const open = await add('open-notes.txt');
    await add('private.txt');
    assert.deepEqual(await runner.handle('vaultPublicSet', { uploadIds: [open.id], isPublic: true }, OWNER), {
      changed: 1
    });
    assert.equal(await runner.sharesWithBoards(), true);
    assert.ok(reports > 0, 'the daemon is told, so it names its boards to the server');
    assert.deepEqual(await names(BOB), ['open-notes.txt']);
    assert.deepEqual(await names(EVE), ['open-notes.txt'], 'public is everyone let onto the runner');
    const found = (await runner.handle('vaultSearch', { query: 'notes' }, BOB)) as BoardAgentActionMap['vaultSearch']['result'];
    assert.deepEqual(found.hits.map((hit) => hit.name), ['open-notes.txt']);
    const none = (await runner.handle('vaultSearch', { query: 'private' }, BOB)) as BoardAgentActionMap['vaultSearch']['result'];
    assert.deepEqual(none.hits, []);
    const { ticket } = (await runner.handle('vaultDownload', { uploadId: open.id }, BOB)) as { ticket: string };
    assert.ok(ticket);
    // Its timed lines are read as the file is (none here: nothing heard it).
    assert.deepEqual(await runner.handle('vaultTranscriptCues', { uploadId: open.id }, BOB), { state: 'none', cues: [] });
    const [listed] = (
      (await runner.handle('vaultFiles', {}, OWNER)) as BoardAgentActionMap['vaultFiles']['result']
    ).files.filter((file) => file.id === open.id);
    assert.equal(listed?.isPublic, true);

    await runner.handle('vaultPublicSet', { uploadIds: [open.id], isPublic: false }, OWNER);
    assert.deepEqual(await names(BOB), []);
  });

  it('reads a private file carrying a factiii shared with them by name', async () => {
    const happy = await add('happy.txt');
    const other = await add('other.txt');
    await tag(happy.id);
    await tag(other.id, HAPPY + 1);
    await share([{ factiiiId: HAPPY, userId: 2, spaceId: null }]);
    assert.deepEqual(await names(BOB), ['happy.txt']);
    assert.deepEqual(await names(boardMember('3')), [], 'shared with Bob, not with the board');
    await share([]);
    assert.deepEqual(await names(BOB), [], 'the list replaces the one kept');
  });

  it('reads one shared with their board, and loses it with the board', async () => {
    const happy = await add('happy.txt');
    await tag(happy.id);
    await share([{ factiiiId: HAPPY, userId: null, spaceId: BOARD }]);
    assert.deepEqual(await names(BOB), ['happy.txt']);
    assert.deepEqual(await names(EVE), [], 'a member of another board');
    await assert.rejects(runner.handle('vaultFiles', {}, boardMember('2', [])), 'no board, no way in');
  });

  it('drops what Factiii no longer lists and adds nothing, when the list is the server’s', async () => {
    const happy = await add('happy.txt');
    await tag(happy.id);
    const bob = { factiiiId: HAPPY, userId: 2, spaceId: null };
    const board = { factiiiId: HAPPY, userId: null, spaceId: BOARD };
    await share([bob, board]);
    const prune = (shares: (typeof bob | typeof board)[]) =>
      runner.handle('vaultFactiiiShares', { shares, prune: true }, OWNER);
    // The same list changes nothing, and tells nobody.
    const told = reports;
    await prune([bob, board]);
    assert.equal(reports, told);
    assert.deepEqual(await names(boardMember('3')), ['happy.txt']);
    // The share with the board was removed on Factiii: gone here, Bob's kept.
    await prune([bob]);
    assert.ok(reports > told, 'the daemon is told');
    assert.deepEqual(await names(boardMember('3')), []);
    assert.deepEqual(await names(BOB), ['happy.txt']);
    // One this runner never had is not let in by the server's word.
    await prune([bob, { factiiiId: HAPPY, userId: 3, spaceId: null }]);
    assert.deepEqual(await names(EVE), []);
    await prune([]);
    assert.deepEqual(await names(BOB), []);
    assert.equal(await runner.sharesWithBoards(), false);
  });

  it('only reads: no add, delete, share, public switch or status', async () => {
    const file = await add('open.txt');
    await runner.handle('vaultPublicSet', { uploadIds: [file.id], isPublic: true }, OWNER);
    for (const [action, payload] of [
      ['vaultUploadStart', { name: 'x.txt', size: 1, contentType: 'text/plain' }],
      ['vaultDelete', { uploadIds: [file.id] }],
      ['vaultFactiiiShares', { shares: [] }],
      ['vaultPublicSet', { uploadIds: [file.id], isPublic: false }],
      ['vaultShareSet', { memberId: '2', shared: true }],
      ['vaultStatus', {}],
      ['vaultAsk', { question: 'what is here?' }]
    ] as const) {
      await assert.rejects(runner.handle(action, payload, BOB), `${action} is refused`);
    }
    assert.deepEqual(await names(BOB), ['open.txt']);
    // Ask and its chats have their own door (ask.ts): closed too, before any
    // engine or file is touched.
    const asker = new VaultAsk(runner, {} as AskEngines);
    for (const [action, payload] of [
      ['vaultAskModels', {}],
      ['vaultAsk', { question: 'what is here?', engine: 'ollama', model: 'm' }],
      ['vaultChats', {}]
    ] as const) {
      await assert.rejects(asker.handle(action, payload, BOB), /read only/, `${action} is refused`);
    }
  });

  it('never reaches the Vault, whatever is shared or public', async () => {
    await share([{ factiiiId: HAPPY, userId: 2, spaceId: null }]);
    await assert.rejects(vault.handle('vaultFiles', {}, BOB), new RegExp(VAULT_NEVER_SHARED));
    await assert.rejects(vault.handle('vaultFactiiiShares', { shares: [] }, OWNER));
    await assert.rejects(vault.handle('vaultPublicSet', { uploadIds: ['x'], isPublic: true }, OWNER));
  });
});
