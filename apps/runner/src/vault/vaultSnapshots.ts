import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import type { RunnerStoreName, RunnerVaultSnapshots } from '@shared/all/domains/electron';
import type { VaultObjectStore } from '@shared/all/domains/vaultStore';
import { VAULT_LOCKED, VAULT_SNAPSHOT_DEFAULT_RETENTION } from '@shared/all/validators';
import {
  atomicWrite,
  BLOB_KIND,
  isSealedBlob,
  isSealedStream,
  openBlob,
  streamPlainSize
} from '@shared/vault-core/crypto';
import { sealPaths } from '@shared/vault-core/sealMigration';

import type { VaultDb } from './db';
import { mergeBackup, type MergeDb, type MergeResult } from './storeMerge';

// The nightly backup of a runner store, the Vault or Runner Cloud
// (.specs/oakbox-stores.md → Backups for the runner stores). Hard rule (Jon,
// 2026-11-21): a backup carries no key, and nothing unlocks the Vault on its
// own. So this copies only what is ciphertext at rest (`db.sealed` and the
// sealed objects with their sealed sidecars), checks each file's format as it
// lands, and never copies `keys.json`. It runs while the Vault is locked, with
// no key.
//
// Runner Cloud is backed up the same way, one instance per store (Jon,
// 2026-11-24): its key stays out of the backup too; the owner's device keeps
// a copy of it (`vaultSnapshots { withKey }`), which is what opens a backup
// on a new computer.
//
// A restore merges (Jon, 2026-11-24; storeMerge.ts): what the backup holds
// and the store does not is added, and nothing there is changed. It needs the
// Vault unlocked, and the backup to open under the store's key, or under the
// key the owner's device sends for a backup of another computer's store.
//
// An older runner's restore swapped the store instead, setting the current
// one aside; `recoverVaultRestore` and `removeSetAside` still tidy up after it.

const DAY_MS = 86_400_000;
const CHECK_EVERY_MS = 3_600_000;
/** A night's run is due this long after the last attempt. */
const DUE_AFTER_MS = 23 * 3_600_000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** A backup's folder name starts with its store's. */
const PREFIX: Record<RunnerStoreName, string> = { vault: 'vault', runner: 'runner-cloud' };
const WHAT: Record<RunnerStoreName, string> = { vault: 'Vault', runner: 'Runner Cloud' };
const OBJECT_FILE = /^[0-9a-f]{64}(\.json)?$/;
const MAGIC_BYTES = 4;
const MANIFEST = 'manifest.json';
const DUMP = 'db.sealed';
const OBJECTS = 'objects';

export const VAULT_NOT_ENCRYPTED_BACKUP =
  'Encrypt your Vault first: only an encrypted Vault is backed up.';
const RUNNER_CLOUD_EMPTY = 'Runner Cloud has nothing in it to back up yet.';
const WRONG_VAULT = 'This backup belongs to another Vault, so this Vault’s key cannot open it. Nothing was changed.';
export const RUNNER_CLOUD_KEY_NEEDED =
  'This backup is from another computer’s Runner Cloud. Restore it from a device that kept that Runner Cloud’s key, or enter the key.';
const WRONG_KEY = 'That key does not open this backup. Nothing was changed.';
const DAMAGED = 'This backup is damaged. Nothing was changed.';

type Retention = RunnerVaultSnapshots['retentionDays'];
type Settings = {
  dir: string | null;
  retentionDays: Retention;
  lastAttemptAt: number;
  lastError: string | null;
};
type Manifest = { v: 1; store: RunnerStoreName; vaultId: string; createdAt: string; bytes: number };
/** The store's encryption, as the daemon holds it. */
export type SnapshotKeys = {
  /** Encrypted, so there is something to back up. */
  sealed(): boolean;
  /** Being encrypted in place now. */
  busy(): boolean;
  /** Its key is in memory (Runner Cloud's always is). */
  unlocked(): boolean;
  key(): Buffer;
  /** The id its key file names, or null with none. */
  storeId(): string | null;
};
/** The store a restore merges into: its database and files, open, and the
 *  ingest to kick once the rows are in. */
export type SnapshotLive = {
  db: Pick<VaultDb, 'query' | 'batch'>;
  objects: VaultObjectStore;
  done(): void;
};

const restorePaths = (root: string) => ({
  journal: path.join(root, 'restore.json'),
  next: path.join(root, 'restore.next'),
  setAside: path.join(root, 'set-aside')
});

const stampOf = (at: Date, prefix = PREFIX.vault) =>
  `${prefix}-${at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;

const nameRule = (prefix: string) => new RegExp(`^${prefix}-(\\d{4})(\\d{2})(\\d{2})T(\\d{2})(\\d{2})(\\d{2})Z$`);

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const isInside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Undo a restore a crash cut short: the set-aside store goes back. */
export function recoverVaultRestore(root: string): void {
  const { journal, next } = restorePaths(root);
  if (!fs.existsSync(journal)) return;
  const { aside, hadDump } = JSON.parse(fs.readFileSync(journal, 'utf-8')) as { aside: string; hadDump: boolean };
  const { dump, objects } = sealPaths(root);
  const asideDump = path.join(aside, DUMP);
  const asideObjects = path.join(aside, OBJECTS);
  if (fs.existsSync(asideDump)) fs.renameSync(asideDump, dump);
  else if (!hadDump) fs.rmSync(dump, { force: true });
  if (fs.existsSync(asideObjects)) {
    fs.rmSync(objects, { recursive: true, force: true });
    fs.renameSync(asideObjects, objects);
  }
  fs.rmSync(aside, { recursive: true, force: true });
  fs.rmSync(next, { recursive: true, force: true });
  fs.rmSync(journal, { force: true });
}

/** With the Vault erased, what a restore set aside goes too. */
export function removeSetAside(root: string): void {
  const { next, setAside } = restorePaths(root);
  fs.rmSync(setAside, { recursive: true, force: true });
  fs.rmSync(next, { recursive: true, force: true });
}

async function hasMagic(file: string, check: (bytes: Uint8Array) => boolean): Promise<boolean> {
  const handle = await fsp.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAGIC_BYTES), 0, MAGIC_BYTES, 0);
    return check(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** Copy one file, or hard-link last night's copy when it has not changed, so
 *  30 nights of a large Vault take one Vault's space plus what changed. */
async function copyFile(from: string, to: string, previous: string | null): Promise<number> {
  const stat = await fsp.stat(from);
  if (previous) {
    const old = await fsp.stat(previous).catch(() => null);
    if (old?.size === stat.size && Math.trunc(old.mtimeMs) === Math.trunc(stat.mtimeMs)) {
      const linked = await fsp.link(previous, to).then(
        () => true,
        () => false
      );
      if (linked) return stat.size;
    }
  }
  await fsp.copyFile(from, to);
  await fsp.chmod(to, FILE_MODE);
  await fsp.utimes(to, stat.atime, stat.mtime);
  return stat.size;
}

export class VaultSnapshots {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly root: string;
  private readonly store: RunnerStoreName;
  private readonly home: string;
  private readonly settingsFile: string;
  private readonly name: RegExp;
  private readonly keys: SnapshotKeys;
  private readonly live: () => SnapshotLive;
  private readonly openDump: (plain: Buffer) => Promise<MergeDb>;
  private readonly now: () => number;

  constructor(options: {
    runnerDir: string;
    root: string;
    store?: RunnerStoreName;
    keys: SnapshotKeys;
    live: () => SnapshotLive;
    /** A database started from a backup's decrypted dump, to merge from. */
    openDump: (plain: Buffer) => Promise<MergeDb>;
    now?: () => number;
  }) {
    this.root = options.root;
    this.store = options.store ?? 'vault';
    // Under `parts`, as a board's folder is `<runner dir>/<slug>`.
    this.home = path.join(options.runnerDir, 'parts', 'store-backups');
    // The Vault's file keeps the name it had before Runner Cloud's backups.
    this.settingsFile = path.join(this.home, this.store === 'vault' ? 'settings.json' : 'runner-cloud.json');
    this.name = nameRule(PREFIX[this.store]);
    this.keys = options.keys;
    this.live = options.live;
    this.openDump = options.openDump;
    this.now = options.now ?? Date.now;
  }

  private get defaultDir() {
    return path.join(this.home, PREFIX[this.store]);
  }

  private timeOf(name: string): number | null {
    const m = this.name.exec(name);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
  }

  private settings(): Settings {
    const fallback: Settings = {
      dir: null,
      retentionDays: VAULT_SNAPSHOT_DEFAULT_RETENTION,
      lastAttemptAt: 0,
      lastError: null
    };
    try {
      return { ...fallback, ...(JSON.parse(fs.readFileSync(this.settingsFile, 'utf-8')) as Partial<Settings>) };
    } catch {
      return fallback;
    }
  }

  private write(settings: Settings): void {
    fs.mkdirSync(this.home, { recursive: true, mode: DIR_MODE });
    atomicWrite(this.settingsFile, JSON.stringify(settings));
  }

  private dir(settings = this.settings()): string {
    return settings.dir ?? this.defaultDir;
  }

  /** Backup names in the folder, newest first. */
  private names(dir: string): string[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return [];
    }
    return entries
      .filter((name) => this.name.test(name) && fs.existsSync(path.join(dir, name, MANIFEST)))
      .sort()
      .reverse();
  }

  private manifest(dir: string, name: string): Manifest {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, name, MANIFEST), 'utf-8')) as Manifest;
    if (parsed.v !== 1 || parsed.store !== this.store) throw new Error(DAMAGED);
    return parsed;
  }

  status(): RunnerVaultSnapshots {
    const settings = this.settings();
    const dir = this.dir(settings);
    const snapshots = this.names(dir).flatMap((name) => {
      try {
        const { createdAt, bytes, vaultId } = this.manifest(dir, name);
        return [{ name, createdAt, bytes, storeId: vaultId }];
      } catch {
        return [];
      }
    });
    return {
      dir,
      defaultDir: this.defaultDir,
      retentionDays: settings.retentionDays,
      sameDisk: this.sameDisk(dir),
      running: this.running,
      lastError: settings.lastError,
      storeId: this.keys.storeId(),
      snapshots
    };
  }

  private sameDisk(dir: string): boolean {
    let at = dir;
    while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
    return fs.statSync(at).dev === fs.statSync(this.root, { throwIfNoEntry: false })?.dev;
  }

  saveSettings(input: { dir: string | null; retentionDays: Retention }): RunnerVaultSnapshots {
    if (input.dir !== null) {
      if (!path.isAbsolute(input.dir)) throw new Error('Choose a full path to a folder on this computer.');
      const dir = path.normalize(input.dir);
      fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      const real = fs.realpathSync(dir);
      const store = fs.realpathSync(path.dirname(this.root));
      if (isInside(real, store) && !isInside(real, fs.realpathSync(path.dirname(this.defaultDir)))) {
        throw new Error(`Choose a folder outside the ${WHAT[this.store]}’s own.`);
      }
      fs.accessSync(real, fs.constants.W_OK);
      input = { ...input, dir };
    }
    this.write({ ...this.settings(), dir: input.dir, retentionDays: input.retentionDays });
    return this.status();
  }

  private get notEncrypted() {
    return this.store === 'vault' ? VAULT_NOT_ENCRYPTED_BACKUP : RUNNER_CLOUD_EMPTY;
  }

  private get alreadyRunning() {
    return `A ${WHAT[this.store]} backup is already running.`;
  }

  /** One backup now. Refused for a store that is not encrypted. */
  async run(): Promise<string | null> {
    if (this.running) throw new Error(this.alreadyRunning);
    if (!this.keys.sealed() || this.keys.busy()) throw new Error(this.notEncrypted);
    this.running = true;
    const settings = this.settings();
    try {
      const name = await this.copy(settings);
      this.write({ ...this.settings(), lastAttemptAt: this.now(), lastError: null });
      return name;
    } catch (err) {
      this.write({ ...this.settings(), lastAttemptAt: this.now(), lastError: message(err) });
      throw err;
    } finally {
      this.running = false;
    }
  }

  private async copy(settings: Settings): Promise<string | null> {
    const paths = sealPaths(this.root);
    const vaultId = this.keys.storeId();
    if (!vaultId || fs.existsSync(paths.plainDb)) throw new Error(this.notEncrypted);
    if (!fs.existsSync(paths.dump)) return null;

    const dir = this.dir(settings);
    await fsp.mkdir(dir, { recursive: true, mode: DIR_MODE });
    const name = stampOf(new Date(this.now()), PREFIX[this.store]);
    const stage = path.join(dir, `${name}.part`);
    const newest = this.names(dir)[0];
    const previous = newest ? path.join(dir, newest) : null;
    await fsp.rm(stage, { recursive: true, force: true });
    await fsp.mkdir(path.join(stage, OBJECTS), { recursive: true, mode: DIR_MODE });
    try {
      // The database first: the files it names are then all still there.
      const target = path.join(stage, DUMP);
      let bytes = await copyFile(paths.dump, target, previous && path.join(previous, DUMP));
      if (!(await hasMagic(target, isSealedBlob))) {
        throw new Error(`The ${WHAT[this.store]}’s database is not encrypted. Nothing was backed up.`);
      }
      const files = await fsp.readdir(paths.objects).catch(() => [] as string[]);
      for (const file of files.filter((entry) => OBJECT_FILE.test(entry))) {
        const to = path.join(stage, OBJECTS, file);
        const size = await copyFile(path.join(paths.objects, file), to, previous && path.join(previous, OBJECTS, file)).catch(
          (err: NodeJS.ErrnoException) => {
            // Deleted from the Vault while this ran.
            if (err.code === 'ENOENT') return null;
            throw err;
          }
        );
        if (size === null) continue;
        if (!(await hasMagic(to, file.endsWith('.json') ? isSealedBlob : isSealedStream))) {
          throw new Error(`A ${WHAT[this.store]} file is not encrypted. Nothing was backed up.`);
        }
        bytes += size;
      }
      const manifest: Manifest = {
        v: 1,
        store: this.store,
        vaultId,
        createdAt: new Date(this.now()).toISOString(),
        bytes
      };
      await fsp.writeFile(path.join(stage, MANIFEST), JSON.stringify(manifest), { mode: FILE_MODE });
      await fsp.rm(path.join(dir, name), { recursive: true, force: true });
      await fsp.rename(stage, path.join(dir, name));
    } catch (err) {
      await fsp.rm(stage, { recursive: true, force: true });
      throw err;
    }
    await this.prune(dir, settings.retentionDays);
    return name;
  }

  /** Past the retention days, except the newest, which always stays. */
  private async prune(dir: string, days: number): Promise<void> {
    const cutoff = this.now() - days * DAY_MS;
    for (const name of this.names(dir).slice(1)) {
      const time = this.timeOf(name);
      if (time !== null && time < cutoff) await fsp.rm(path.join(dir, name), { recursive: true, force: true });
    }
  }

  /** Check a backup under the key it was sealed with: every sealed record
   *  opens and every file is the length its sidecar signs for. */
  private verify(source: string, vk: Buffer): void {
    try {
      openBlob(vk, BLOB_KIND.dump, fs.readFileSync(path.join(source, DUMP)));
      const objects = path.join(source, OBJECTS);
      for (const file of fs.readdirSync(objects).filter((entry) => entry.endsWith('.json'))) {
        const meta = JSON.parse(openBlob(vk, BLOB_KIND.meta, fs.readFileSync(path.join(objects, file))).toString('utf-8')) as {
          size: number;
        };
        const body = path.join(objects, file.slice(0, -'.json'.length));
        if (streamPlainSize(fs.statSync(body).size) !== meta.size) throw new Error(DAMAGED);
      }
    } catch {
      throw new Error(DAMAGED);
    }
  }

  /** Merge a backup into the store: what is missing is added. `given` is
   *  the key of the store it came from, from the owner's device, for a
   *  backup of another computer's store. */
  async restore(name: string, given?: string): Promise<MergeResult> {
    if (this.running) throw new Error(this.alreadyRunning);
    if (!this.keys.unlocked()) throw new Error(VAULT_LOCKED);
    this.running = true;
    try {
      const dir = this.dir();
      const source = path.join(dir, name);
      if (!this.names(dir).includes(name)) throw new Error('That backup is not there any more.');
      const ours = this.manifest(dir, name).vaultId === this.keys.storeId();
      if (!ours && !given) throw new Error(this.store === 'vault' ? WRONG_VAULT : RUNNER_CLOUD_KEY_NEEDED);
      const vk = ours ? this.keys.key() : Buffer.from(given as string, 'base64');
      try {
        this.verify(source, vk);
      } catch (err) {
        throw ours ? err : new Error(WRONG_KEY);
      }
      const backup = await this.openDump(openBlob(vk, BLOB_KIND.dump, fs.readFileSync(path.join(source, DUMP))));
      try {
        const live = this.live();
        const merged = await mergeBackup({ backup, objectsDir: path.join(source, OBJECTS), vk, live });
        live.done();
        return merged;
      } finally {
        await backup.close();
      }
    } finally {
      this.running = false;
    }
  }

  /** Hourly, so a Mac asleep at night still gets its backup when it wakes. */
  start(): void {
    this.timer = setInterval(() => {
      if (this.running || !this.keys.sealed() || this.keys.busy()) return;
      if (this.now() - this.settings().lastAttemptAt < DUE_AFTER_MS) return;
      void this.run().catch((err: unknown) => console.error(`[${PREFIX[this.store]}] backup: ${message(err)}`));
    }, CHECK_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
