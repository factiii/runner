import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';

import { BLOB_KIND, newMasterKey, openBlob, sealBlob, sealFile } from '@shared/vault-core/crypto';
import { sealPaths } from '@shared/vault-core/sealMigration';

import {
  recoverVaultRestore,
  removeSetAside,
  RUNNER_CLOUD_KEY_NEEDED,
  VAULT_NOT_ENCRYPTED_BACKUP,
  VaultSnapshots
} from './vaultSnapshots';

// A runner store's backups (.specs/oakbox-stores.md → Backups for the runner
// stores): ciphertext only, never a key, and a restore that merges, opening
// the backup under the key of the store it came from. The merge itself runs
// on a real database in vaultSeal.test.ts.

const DAY = 86_400_000;
const START = Date.UTC(2026, 10, 21, 3);
const OBJECT = 'a'.repeat(64);

let runnerDir: string;
let root: string;
let vk: Buffer;
let clock: number;
let state: 'locked' | 'unlocked' | 'plain';
let storeId: string;
/** What each merge opened: the backup's dump, decrypted. */
let opened: string[];
const keys = {
  sealed: () => state !== 'plain',
  busy: () => false,
  unlocked: () => state === 'unlocked',
  key: () => vk,
  storeId: () => (state === 'plain' ? null : storeId)
};
const make = (store: 'vault' | 'runner' = 'vault') =>
  new VaultSnapshots({
    runnerDir,
    root,
    store,
    keys,
    now: () => clock,
    live: () => ({
      db: { query: async () => [], batch: async () => [] },
      objects: { head: async () => null } as never,
      done: () => undefined
    }),
    openDump: async (plain) => {
      opened.push(plain.toString());
      return { query: async () => [], batch: async () => [], close: async () => undefined };
    }
  });

const writeStore = (text: string, key = vk) => {
  const { dump, objects } = sealPaths(root);
  fs.mkdirSync(objects, { recursive: true });
  fs.writeFileSync(dump, sealBlob(key, BLOB_KIND.dump, Buffer.from(text)));
  fs.rmSync(path.join(objects, OBJECT), { force: true });
  sealFile(key, path.join(objects, OBJECT), Buffer.from(text));
  fs.writeFileSync(
    path.join(objects, `${OBJECT}.json`),
    sealBlob(key, BLOB_KIND.meta, Buffer.from(JSON.stringify({ size: text.length })))
  );
};
const dumpText = () => openBlob(vk, BLOB_KIND.dump, fs.readFileSync(sealPaths(root).dump)).toString();
const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });

beforeEach(() => {
  runnerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-snapshots-'));
  root = path.join(runnerDir, 'parts', 'vault');
  fs.mkdirSync(root, { recursive: true });
  vk = newMasterKey();
  clock = START;
  state = 'locked';
  storeId = 'vault-1';
  opened = [];
  fs.writeFileSync(
    sealPaths(root).keys,
    JSON.stringify({ v: 2, vaultId: 'vault-1', wrapped: 'WRAPPED-KEY-MARKER' })
  );
  writeStore('first');
});

describe('Vault backups', () => {
  it('runs while locked, and carries ciphertext only and no key', async () => {
    const snapshots = make();
    const name = await snapshots.run();
    assert.ok(name);
    const { dir, retentionDays, sameDisk } = snapshots.status();
    assert.equal(retentionDays, 30);
    assert.equal(sameDisk, true);
    const files = walk(path.join(dir, name));
    assert.ok(!files.some((file) => path.basename(file).includes('keys')));
    for (const file of files) {
      const bytes = fs.readFileSync(file);
      assert.ok(!bytes.includes('WRAPPED-KEY-MARKER'));
      assert.ok(!bytes.includes(vk));
      assert.ok(!bytes.includes(vk.toString('base64')));
      if (path.basename(file) !== 'manifest.json') assert.ok(!bytes.includes('first'));
    }
  });

  it('refuses a Vault that is not encrypted, and a plaintext file in a sealed one', async () => {
    state = 'plain';
    await assert.rejects(make().run(), { message: VAULT_NOT_ENCRYPTED_BACKUP });
    state = 'locked';
    fs.writeFileSync(path.join(sealPaths(root).objects, 'b'.repeat(64)), 'plain words');
    const snapshots = make();
    await assert.rejects(snapshots.run(), /not encrypted/);
    assert.deepEqual(snapshots.status().snapshots, []);
    assert.deepEqual(fs.readdirSync(snapshots.status().dir), []);
  });

  it('keeps the set days, and always the newest', async () => {
    const snapshots = make();
    snapshots.saveSettings({ dir: null, retentionDays: 7 });
    await snapshots.run();
    clock += 6 * DAY;
    await snapshots.run();
    clock += 2 * DAY;
    await snapshots.run();
    assert.equal(snapshots.status().snapshots.length, 2);
    clock += 100 * DAY;
    await snapshots.run();
    assert.equal(snapshots.status().snapshots.length, 1);
  });

  it('takes another folder, and refuses one inside the stores', async () => {
    const snapshots = make();
    const elsewhere = path.join(runnerDir, 'elsewhere');
    assert.equal(snapshots.saveSettings({ dir: elsewhere, retentionDays: 90 }).dir, elsewhere);
    const name = await snapshots.run();
    assert.ok(fs.existsSync(path.join(elsewhere, name as string, 'db.sealed')));
    assert.throws(() => snapshots.saveSettings({ dir: path.join(root, 'x'), retentionDays: 30 }), /outside/);
    assert.throws(() => snapshots.saveSettings({ dir: 'relative/path', retentionDays: 30 }), /full path/);
  });

  it('restores only while unlocked, merging from the backup under this store’s key', async () => {
    const snapshots = make();
    const name = (await snapshots.run()) as string;
    clock += DAY;
    writeStore('second');
    await assert.rejects(snapshots.restore(name), /locked/i);
    assert.deepEqual(opened, []);

    state = 'unlocked';
    assert.deepEqual(await snapshots.restore(name), { files: 0, notes: 0, missing: [] });
    assert.deepEqual(opened, ['first']);
    // A merge changes nothing that is there.
    assert.equal(dumpText(), 'second');
  });

  it('refuses a damaged backup or another Vault, with nothing opened', async () => {
    const snapshots = make();
    const name = (await snapshots.run()) as string;
    state = 'unlocked';
    const dumpFile = path.join(snapshots.status().dir, name, 'db.sealed');
    const good = fs.readFileSync(dumpFile);
    fs.rmSync(dumpFile);
    const bad = Buffer.from(good);
    bad[bad.length - 1] ^= 1;
    fs.writeFileSync(dumpFile, bad);
    await assert.rejects(snapshots.restore(name), /damaged/);
    fs.rmSync(dumpFile);
    fs.writeFileSync(dumpFile, good);

    storeId = 'vault-2';
    await assert.rejects(snapshots.restore(name), /another Vault/);
    assert.deepEqual(opened, []);
  });

  it('backs up Runner Cloud apart, and opens another computer’s backup only with its key', async () => {
    const snapshots = make('runner');
    const name = (await snapshots.run()) as string;
    assert.match(name, /^runner-cloud-/);
    assert.ok(snapshots.status().dir.endsWith(path.join('store-backups', 'runner-cloud')));
    assert.deepEqual(make().status().snapshots, []);
    assert.equal(snapshots.status().snapshots[0]?.storeId, 'vault-1');

    // A new computer: another store, another key (Runner Cloud's is always
    // in memory).
    state = 'unlocked';
    const old = vk;
    storeId = 'runner-2';
    vk = newMasterKey();
    await assert.rejects(snapshots.restore(name), { message: RUNNER_CLOUD_KEY_NEEDED });
    await assert.rejects(snapshots.restore(name, vk.toString('base64')), /does not open/);
    await snapshots.restore(name, old.toString('base64'));
    assert.deepEqual(opened, ['first']);
  });

  it('puts the Vault back after an older runner’s restore was cut short', () => {
    writeStore('second');
    const aside = path.join(root, 'set-aside', 'then');
    fs.mkdirSync(aside, { recursive: true });
    fs.renameSync(sealPaths(root).dump, path.join(aside, 'db.sealed'));
    fs.writeFileSync(path.join(root, 'restore.json'), JSON.stringify({ aside, hadDump: true }));
    recoverVaultRestore(root);
    assert.equal(dumpText(), 'second');
    assert.ok(!fs.existsSync(path.join(root, 'restore.json')));
    removeSetAside(root);
    assert.ok(!fs.existsSync(path.join(root, 'set-aside')));
  });
});
