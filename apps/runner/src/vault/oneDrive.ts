import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

import type {
  BoardAgentActionMap,
  RunnerOneDriveFolder,
  RunnerOneDriveState
} from '@shared/all/domains/electron';
import {
  type OneDriveTokens,
  OneDriveSignedOutError,
  pollDeviceCode,
  refreshOneDriveTokens,
  startDeviceCode
} from '@shared/all/helpers/oneDriveDeviceCode';
import {
  DeltaExpiredError,
  type DriveItem,
  type FolderChanges,
  makeOneDriveGraph
} from '@shared/all/helpers/oneDriveGraph';
import { ONEDRIVE_ROOT_NAME, oneDriveInsideSynced } from '@shared/all/helpers/vaultStorageSources';
import {
  RUNNER_FILE_NOT_HERE,
  RUNNER_ONEDRIVE_BUSY,
  RUNNER_ONEDRIVE_NOT_CONNECTED,
  RUNNER_ONEDRIVE_RECONNECT,
  vaultOneDriveSchema
} from '@shared/all/validators';
import { atomicWrite, BLOB_KIND, openBlob, sealBlob } from '@shared/vault-core/crypto';
import { RUNNER_STORAGE_TICKET_SCHEME } from '@shared/vault-core/objectStore';

import type { VaultDb } from './db';

// OneDrive on the runner (.specs/runner-vault.md "OneDrive on the runner"):
// the fifth files/index pair, OneDrive files with Runner Cloud's index. The
// runner signs in to Microsoft itself (a device code, read-only), walks the
// folders its owner picks and writes each file as a PENDING row of Runner
// Cloud, which the store's own ingest then reads and embeds. The bytes stay
// in OneDrive: nothing is copied here, and nothing reaches Factiii.
//
// The server's sync (apps/server/src/helpers/vaultIngest.ts) is the model:
// the same Graph client, the same change-feed bookmark, the same rules for a
// changed, re-uploaded or deleted file.
//
// Never the Vault: its files do not leave the runner (.specs/vault.md rule
// 3), and these live at Microsoft.

/** Refresh when the access token is this close to expiry. */
const REFRESH_BUFFER_MS = 5 * 60_000;
const DOWNLOAD_TICKET_MS = 15 * 60_000;
/** An unattended check of the synced folders runs at most this often. */
export const ONEDRIVE_AUTO_SYNC_GAP_MS = 15 * 60_000;
const MAX_ERROR = 500;
const DEFAULT_TYPE = 'application/octet-stream';

const graph = makeOneDriveGraph((message) => new Error(message));

class StoppedError extends Error {}

type Saved = { clientId: string; refreshToken: string | null };

type FolderRow = {
  id: number;
  externalId: string;
  name: string;
  status: RunnerOneDriveFolder['status'];
  error: string | null;
  lastSyncedAt: Date | null;
  deltaLink: string | null;
  files: number;
  pending: number;
  failed: number;
};

type SyncedRow = {
  id: string;
  externalId: string;
  name: string;
  sourceCTag: string | null;
  sha256: string | null;
  ingestStatus: string | null;
};

const uploadType = (contentType: string): 'IMAGE' | 'VIDEO' | 'DOCUMENT' => {
  if (contentType.startsWith('image/')) return 'IMAGE';
  if (contentType.startsWith('video/')) return 'VIDEO';
  return 'DOCUMENT';
};

const reason = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR);

export type RunnerOneDriveOptions = {
  db: VaultDb;
  /** The runner's owner: every synced file is theirs. */
  ownerId: number;
  /** Where the sign-in is kept, sealed. */
  tokenFile: string;
  /** Runner Cloud's key (runnerCloudSeal.ts), which seals the sign-in. */
  key: () => Buffer;
  /** Files were written PENDING: the store's ingest reads them. */
  kick: () => void;
  now?: () => number;
};

export class RunnerOneDrive {
  private saved: Saved | null | undefined;
  private access: OneDriveTokens | null = null;
  private pending: {
    clientId: string;
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    expiresAt: number;
  } | null = null;
  private signInError: string | null = null;
  private run: {
    folderId: string;
    folderName: string;
    found: number;
    stage: 'checking' | 'listing';
    stop: boolean;
  } | null = null;
  /** What the last sync that changed anything did (the apps' done line). */
  private lastRun: NonNullable<RunnerOneDriveState['lastRun']> | null = null;
  private readonly tickets = new Map<string, { url: string; size: number; expiresAt: number }>();
  private lastAuto = 0;
  private tidied = false;

  constructor(private readonly options: RunnerOneDriveOptions) {}

  private get db() {
    return this.options.db;
  }
  private now() {
    return (this.options.now ?? Date.now)();
  }

  // ── The sign-in, sealed under Runner Cloud's key ──

  private read(): Saved | null {
    if (this.saved !== undefined) return this.saved;
    try {
      const plain = openBlob(this.options.key(), BLOB_KIND.secret, fs.readFileSync(this.options.tokenFile));
      this.saved = JSON.parse(plain.toString('utf-8')) as Saved;
    } catch {
      this.saved = null;
    }
    return this.saved;
  }

  private save(saved: Saved | null): void {
    this.saved = saved;
    if (!saved) {
      fs.rmSync(this.options.tokenFile, { force: true });
      return;
    }
    atomicWrite(
      this.options.tokenFile,
      sealBlob(this.options.key(), BLOB_KIND.secret, Buffer.from(JSON.stringify(saved)))
    );
    fs.chmodSync(this.options.tokenFile, 0o600);
  }

  /** An access token, refreshed when it is about to lapse. Microsoft rotates
   *  the refresh token on each use, so the new one is saved at once. */
  private async token(): Promise<string> {
    const saved = this.read();
    if (!saved) throw new Error(RUNNER_ONEDRIVE_NOT_CONNECTED);
    if (!saved.refreshToken) throw new Error(RUNNER_ONEDRIVE_RECONNECT);
    if (this.access && this.access.expiresAt - REFRESH_BUFFER_MS > this.now()) {
      return this.access.accessToken;
    }
    try {
      this.access = await refreshOneDriveTokens(saved.clientId, saved.refreshToken);
    } catch (err) {
      if (!(err instanceof OneDriveSignedOutError)) throw err;
      // Refused for good: dropped, so nothing asks Microsoft again until the
      // owner signs in.
      this.access = null;
      this.save({ clientId: saved.clientId, refreshToken: null });
      throw new Error(RUNNER_ONEDRIVE_RECONNECT);
    }
    this.save({ clientId: saved.clientId, refreshToken: this.access.refreshToken });
    return this.access.accessToken;
  }

  // ── The action ──

  async handle(payload: unknown): Promise<BoardAgentActionMap['vaultOneDrive']['result']> {
    const input = vaultOneDriveSchema.parse(payload);
    switch (input.op) {
      case 'status':
        void this.autoSync();
        return this.state();
      case 'connectStart': {
        const start = await startDeviceCode(input.clientId);
        this.signInError = null;
        this.pending = {
          clientId: input.clientId,
          deviceCode: start.deviceCode,
          userCode: start.userCode,
          verificationUri: start.verificationUri,
          expiresAt: this.now() + start.expiresIn * 1000
        };
        return this.state();
      }
      case 'connectPoll':
        await this.poll();
        return this.state();
      case 'disconnect':
        // The sign-in goes; what was synced stays searchable, as on Cloud.
        if (this.run) this.run.stop = true;
        this.pending = null;
        this.access = null;
        this.save(null);
        return this.state();
      case 'browse': {
        const children = await graph.listFolderChildren(await this.token(), input.parentId ?? null);
        return {
          ...(await this.state()),
          browse: children
            .filter((item) => item.folder)
            .map((item) => ({ id: item.id, name: item.name }))
            .sort((a, b) => a.name.localeCompare(b.name))
        };
      }
      case 'sync':
        await this.start(input.folderId);
        return this.state();
      case 'unsync':
        await this.unsync(input.folderId);
        return this.state();
      case 'stop':
        if (this.run) this.run.stop = true;
        return this.state();
    }
  }

  private async poll(): Promise<void> {
    const pending = this.pending;
    if (!pending) return;
    if (pending.expiresAt <= this.now()) {
      this.pending = null;
      this.signInError = 'The code expired. Start again.';
      return;
    }
    const answer = await pollDeviceCode(pending.clientId, pending.deviceCode);
    if (answer.status === 'pending') return;
    this.pending = null;
    if (answer.status === 'complete') {
      this.access = answer.tokens;
      this.save({ clientId: pending.clientId, refreshToken: answer.tokens.refreshToken });
      return;
    }
    if (answer.status === 'expired') this.signInError = 'The code expired. Start again.';
    else if (answer.status === 'declined') this.signInError = 'The sign-in was declined at Microsoft.';
    else this.signInError = answer.message;
  }

  private async folders(): Promise<FolderRow[]> {
    // A sync does not outlive the process that ran it: one left SYNCING by
    // the last one is put back as a Stop puts it.
    if (!this.tidied && !this.run) {
      this.tidied = true;
      await this.db.query(
        `UPDATE "VaultFolder" SET "status" = (CASE WHEN "lastSyncedAt" IS NULL THEN 'PENDING' ELSE 'SYNCED' END)::"VaultFolderStatus"
          WHERE "status" = 'SYNCING' AND "provider" = 'ONEDRIVE'`
      );
    }
    return this.db.query<FolderRow>(
      `SELECT f."id", f."externalId", f."name", f."status", f."error", f."lastSyncedAt", f."deltaLink",
              (SELECT count(*)::int FROM "Upload" u WHERE u."vaultFolderId" = f."id") AS "files",
              (SELECT count(*)::int FROM "Upload" u
                WHERE u."vaultFolderId" = f."id" AND u."ingestStatus" = 'PENDING') AS "pending",
              (SELECT count(*)::int FROM "Upload" u
                WHERE u."vaultFolderId" = f."id" AND u."ingestStatus" = 'FAILED') AS "failed"
         FROM "VaultFolder" f
        WHERE f."userId" = $1 AND f."provider" = 'ONEDRIVE'
        ORDER BY f."name", f."id"`,
      [this.options.ownerId]
    );
  }

  private async state(): Promise<RunnerOneDriveState> {
    const saved = this.read();
    // With no sign-in ever made there is nothing to list, and no reason to
    // start the store's database.
    const folders = saved || this.run ? await this.folders() : [];
    return {
      connected: Boolean(saved?.refreshToken),
      needsReconnect: Boolean(saved && !saved.refreshToken),
      signIn: this.pending
        ? {
            userCode: this.pending.userCode,
            verificationUri: this.pending.verificationUri,
            expiresAt: new Date(this.pending.expiresAt).toISOString()
          }
        : null,
      signInError: this.signInError,
      folders: folders.map((f) => ({
        id: f.externalId,
        name: f.name,
        status: f.status,
        error: f.error,
        lastSyncedAt: f.lastSyncedAt ? new Date(f.lastSyncedAt).toISOString() : null,
        files: f.files,
        pending: f.pending,
        failed: f.failed
      })),
      sync: this.run
        ? {
            folderId: this.run.folderId,
            folderName: this.run.folderName,
            found: this.run.found,
            stage: this.run.stage
          }
        : null,
      lastRun: this.lastRun,
      syncAll: true
    };
  }

  // ── Sync ──

  /** "Sync now": the whole folder is listed again. Answers once the folder is
   *  tracked; the walk goes on in the background. */
  private async start(asked: string): Promise<void> {
    if (this.run) throw new Error(RUNNER_ONEDRIVE_BUSY);
    // Before anything is tracked: a bad folder or a dead sign-in is the
    // caller's error, not a folder that sits failed.
    const token = await this.token();
    const meta = await graph.getItemMeta(token, asked);
    // `root` (Sync all of OneDrive) is stored under the drive's real id, so
    // every synced folder is inside it and absorbed below.
    const folderId = meta.id;
    if (asked === 'root') meta.name = ONEDRIVE_ROOT_NAME;
    // A file belongs to the outermost synced folder (.specs/runner-vault.md
    // "OneDrive on the runner"): a folder inside a synced one is refused, and
    // synced folders inside this one are taken over below.
    const synced = await this.folders();
    const nesting = await graph.folderNesting(
      token,
      folderId,
      synced.map((f) => f.externalId)
    );
    const outer = synced.find((f) => f.externalId === nesting.outer);
    if (outer) throw new Error(oneDriveInsideSynced(outer.name));
    const [folder] = await this.db.query<FolderRow>(
      `INSERT INTO "VaultFolder" ("userId", "provider", "externalId", "name", "status", "updatedAt")
       VALUES ($1, 'ONEDRIVE', $2, $3, 'SYNCING', CURRENT_TIMESTAMP)
       ON CONFLICT ("userId", "provider", "externalId")
       DO UPDATE SET "name" = EXCLUDED."name", "status" = 'SYNCING', "error" = NULL, "updatedAt" = CURRENT_TIMESTAMP
       RETURNING "id", "externalId", "name", "status", "error", "lastSyncedAt", "deltaLink",
                 0 AS "files", 0 AS "pending", 0 AS "failed"`,
      [this.options.ownerId, folderId, meta.name]
    );
    // Their files move to this folder as they are, read and embedded already;
    // the walk below lists them, so none is added twice or seen as gone.
    const inner = synced.filter((f) => nesting.inner.includes(f.externalId)).map((f) => f.id);
    if (inner.length > 0) {
      await this.db.batch([
        {
          sql: 'UPDATE "Upload" SET "vaultFolderId" = $1 WHERE "vaultFolderId" = ANY($2::int[])',
          params: [folder!.id, inner]
        },
        { sql: 'DELETE FROM "VaultFolder" WHERE "id" = ANY($1::int[])', params: [inner] }
      ]);
    }
    void this.sync(folder!, true);
  }

  /** An unattended check of every folder that has synced before
   *  (.specs/oakbox-stores.md → OneDrive auto sync), from each one's
   *  bookmark. At most once per ONEDRIVE_AUTO_SYNC_GAP_MS; never queued
   *  behind a sync that is running. */
  async autoSync(): Promise<void> {
    if (this.run || !this.read()?.refreshToken) return;
    if (this.now() - this.lastAuto < ONEDRIVE_AUTO_SYNC_GAP_MS) return;
    this.lastAuto = this.now();
    try {
      for (const folder of await this.folders()) {
        if (!folder.lastSyncedAt || this.run) continue;
        await this.sync(folder, false);
      }
    } catch (err) {
      console.error(`[runner-cloud] OneDrive check: ${reason(err)}`);
    }
  }

  /** Resolves when no sync is running. For the tests. */
  async settled(): Promise<void> {
    while (this.run) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  private setFolder(id: number, set: string, params: unknown[] = []): Promise<unknown> {
    return this.db.query(
      `UPDATE "VaultFolder" SET ${set}, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`,
      [id, ...params]
    );
  }

  /** One pass over a folder. Never throws: a failure lands on the folder. */
  private async sync(folder: FolderRow, full: boolean): Promise<void> {
    // From the bookmark it is only a check until the feed names a change,
    // and a check shows nothing (.specs/oakbox-stores.md → Sync banner).
    const run = {
      folderId: folder.externalId,
      folderName: folder.name,
      found: 0,
      stage: (full || !folder.deltaLink ? 'listing' : 'checking') as 'checking' | 'listing',
      stop: false
    };
    this.run = run;
    const getToken = () => this.token();
    const check = () => {
      if (run.stop) throw new StoppedError();
    };
    try {
      let changes: FolderChanges | undefined;
      if (!full && folder.deltaLink) {
        try {
          changes = await graph.walkFolderChanges(getToken, folder.externalId, { since: folder.deltaLink });
        } catch (err) {
          // A bookmark Graph can no longer answer from: the full walk below
          // ends on a fresh one.
          if (!(err instanceof DeltaExpiredError)) throw err;
        }
      }
      const fromBookmark = changes !== undefined;
      if (changes && changes.files.length === 0 && changes.deletedIds.length === 0) {
        // Only checked: the bookmark moves and the folder never shows as syncing.
        await this.setFolder(
          folder.id,
          `"lastSyncedAt" = CURRENT_TIMESTAMP, "deltaLink" = COALESCE($2, "deltaLink"), "status" = 'SYNCED', "error" = NULL`,
          [changes.deltaLink]
        );
        return;
      }
      await this.setFolder(folder.id, `"status" = 'SYNCING', "error" = NULL`);
      run.stage = 'listing';
      changes ??= await graph.walkFolderChanges(getToken, folder.externalId, {
        onPage: ({ files }) => {
          run.found = files;
          check();
        }
      });
      run.found = changes.files.length;

      const rows = await this.db.query<SyncedRow>(
        `SELECT "id", "externalId", "name", "sourceCTag", "sha256", "ingestStatus" FROM "Upload"
          WHERE "vaultFolderId" = $1 AND "uploadSource" = 'ONEDRIVE' AND "externalId" IS NOT NULL
          ORDER BY "createdAt", "id"`,
        [folder.id]
      );
      const byItem = new Map(rows.map((row) => [row.externalId, row]));
      const live = new Set(changes.files.map(({ file }) => file.id));
      const deleted = new Set(changes.deletedIds);
      // A pass from the bookmark is told what is gone; a full walk sees what
      // it did not list.
      const gone = rows.filter((row) => (fromBookmark ? deleted.has(row.externalId) : !live.has(row.externalId)));
      // A re-uploaded file (same bytes, new item id) keeps its record: the
      // oldest gone row per hash is offered to an unknown item.
      const orphans = new Map<string, SyncedRow>();
      for (const row of gone) if (row.sha256 && !orphans.has(row.sha256)) orphans.set(row.sha256, row);
      const kept = new Set<string>();
      const counts = { added: 0, changed: 0, removed: 0 };

      for (const { file, folderPath } of changes.files) {
        check();
        const name = [folder.name, ...folderPath, file.name].join('/');
        const key = ['onedrive', String(this.options.ownerId), name].join('/');
        const sha256 = file.file?.hashes?.sha256Hash?.toLowerCase() ?? null;
        const item = [file.size ?? 0, file.file?.mimeType ?? DEFAULT_TYPE];
        const known = byItem.get(file.id);
        if (known) {
          // Unchanged since it was read: nothing to read again. Its path is
          // brought up to date (a folder taken over by its parent, a renamed
          // folder), which is a name only.
          if (known.ingestStatus === 'EMBEDDED' && (!file.cTag || file.cTag === known.sourceCTag)) {
            if (known.name !== name) {
              await this.db.query('UPDATE "Upload" SET "name" = $2, "key" = $3 WHERE "id" = $1', [known.id, name, key]);
            }
            continue;
          }
          counts.changed += 1;
          await this.db.batch([
            {
              sql: `UPDATE "Upload" SET "ingestStatus" = 'PENDING', "ingestError" = NULL, "sourceCTag" = $2,
                           "sha256" = $3, "name" = $4, "key" = $5, "ontologyAt" = NULL WHERE "id" = $1`,
              params: [known.id, file.cTag ?? null, sha256, name, key]
            },
            this.itemRow(known.id, item)
          ]);
          continue;
        }
        const orphan = sha256 ? orphans.get(sha256) : undefined;
        if (orphan && sha256) {
          orphans.delete(sha256);
          kept.add(orphan.id);
          await this.db.batch([
            {
              sql: `UPDATE "Upload" SET "externalId" = $2, "sourceCTag" = $3, "name" = $4, "key" = $5 WHERE "id" = $1`,
              params: [orphan.id, file.id, file.cTag ?? null, name, key]
            },
            this.itemRow(orphan.id, item)
          ]);
          continue;
        }
        counts.added += 1;
        await this.add(folder.id, file, name, key, sha256, item);
      }

      // Gone from OneDrive, so gone from Runner Cloud. A full walk's list is
      // minutes old, so each row is asked about first; only a 404 removes it.
      const leaving: string[] = [];
      for (const row of gone) {
        if (kept.has(row.id)) continue;
        check();
        if (!fromBookmark && !(await graph.itemIsGone(await getToken(), row.externalId))) continue;
        leaving.push(row.id);
      }
      await this.drop(leaving);
      counts.removed = leaving.length;
      if (full || counts.added + counts.changed + counts.removed > 0) {
        this.lastRun = { folderName: folder.name, ...counts, finishedAt: new Date(this.now()).toISOString() };
      }

      await this.setFolder(
        folder.id,
        `"status" = 'SYNCED', "error" = NULL, "lastSyncedAt" = CURRENT_TIMESTAMP, "deltaLink" = COALESCE($2, "deltaLink")`,
        [changes.deltaLink]
      );
    } catch (err) {
      // Stopped: as it was before, and the bookmark does not move.
      await (
        err instanceof StoppedError
          ? this.setFolder(
              folder.id,
              `"status" = (CASE WHEN "lastSyncedAt" IS NULL THEN 'PENDING' ELSE 'SYNCED' END)::"VaultFolderStatus"`
            )
          : this.setFolder(folder.id, `"status" = 'ERROR', "error" = $2`, [reason(err)])
      ).catch(() => undefined);
    } finally {
      this.run = null;
      // What was written before a stop or a failure is still read.
      this.options.kick();
    }
  }

  private itemRow(uploadId: string, [size, contentType]: (string | number)[]) {
    return {
      sql: `INSERT INTO "RunnerOneDriveItem" ("uploadId", "size", "contentType") VALUES ($1, $2, $3)
            ON CONFLICT ("uploadId") DO UPDATE SET "size" = EXCLUDED."size", "contentType" = EXCLUDED."contentType"`,
      params: [uploadId, size, contentType]
    };
  }

  /** A new file's rows, as a file added here gets them (service.ts `write`):
   *  Upload, its PRIVATE post whose body is the path, and the link. */
  private async add(
    folderId: number,
    file: DriveItem,
    name: string,
    key: string,
    sha256: string | null,
    item: (string | number)[]
  ): Promise<void> {
    const id = randomUUID();
    await this.db.batch([
      {
        sql: `INSERT INTO "Upload" ("id", "key", "name", "userId", "type", "uploadSource", "externalId",
                                    "sourceCTag", "ingestStatus", "sha256", "vaultFolderId")
              VALUES ($1, $2, $3, $4, $5::"UploadType", 'ONEDRIVE', $6, $7, 'PENDING', $8, $9)`,
        params: [
          id,
          key,
          name,
          this.options.ownerId,
          uploadType(String(item[1])),
          file.id,
          file.cTag ?? null,
          sha256,
          folderId
        ]
      },
      {
        sql: `WITH post AS (
                INSERT INTO "Post" ("userId", "title", "content", "status", "updatedAt")
                VALUES ($1, $2, $2, 'PRIVATE', CURRENT_TIMESTAMP) RETURNING "id"
              ), content AS (
                INSERT INTO "PostContent" ("postId", "seq", "text")
                SELECT "id", 1, $2 FROM post
              )
              INSERT INTO "_postUploads" ("A", "B") SELECT "id", $3 FROM post`,
        params: [this.options.ownerId, name, id]
      },
      this.itemRow(id, item)
    ]);
  }

  /** Take files out of Runner Cloud: each one's private post, then its row.
   *  Nothing in OneDrive is touched, and there are no bytes here to delete. */
  private async drop(uploadIds: string[]): Promise<void> {
    if (uploadIds.length === 0) return;
    await this.db.batch([
      {
        sql: `DELETE FROM "Post" WHERE "id" IN (
                SELECT pu."A" FROM "_postUploads" pu WHERE pu."B" = ANY($1::text[]))
              AND "userId" = $2 AND "status" = 'PRIVATE' AND "parentPostId" IS NULL`,
        params: [uploadIds, this.options.ownerId]
      },
      { sql: 'DELETE FROM "Upload" WHERE "id" = ANY($1::text[])', params: [uploadIds] }
    ]);
  }

  private async unsync(folderId: string): Promise<void> {
    if (this.run?.folderId === folderId) throw new Error(RUNNER_ONEDRIVE_BUSY);
    const [folder] = await this.db.query<{ id: number }>(
      `SELECT "id" FROM "VaultFolder" WHERE "userId" = $1 AND "provider" = 'ONEDRIVE' AND "externalId" = $2`,
      [this.options.ownerId, folderId]
    );
    if (!folder) return;
    const rows = await this.db.query<{ id: string }>('SELECT "id" FROM "Upload" WHERE "vaultFolderId" = $1', [
      folder.id
    ]);
    await this.drop(rows.map((row) => row.id));
    await this.db.query('DELETE FROM "VaultFolder" WHERE "id" = $1', [folder.id]);
  }

  // ── A synced file's bytes, for the ingest and for a download ──

  /** Size and type of a synced file, or null when the row is not one. */
  async head(uploadId: string): Promise<{ size: number; contentType: string } | null> {
    const [row] = await this.db.query<{ size: string; contentType: string }>(
      'SELECT "size"::text AS "size", "contentType" FROM "RunnerOneDriveItem" WHERE "uploadId" = $1',
      [uploadId]
    );
    return row ? { size: Number(row.size), contentType: row.contentType } : null;
  }

  private async itemId(uploadId: string): Promise<string> {
    const [row] = await this.db.query<{ externalId: string | null }>(
      `SELECT "externalId" FROM "Upload" WHERE "id" = $1 AND "uploadSource" = 'ONEDRIVE'`,
      [uploadId]
    );
    if (!row?.externalId) throw new Error(RUNNER_FILE_NOT_HERE);
    return row.externalId;
  }

  /** The whole file, for the ingest to read. */
  async get(uploadId: string): Promise<Uint8Array> {
    return graph.downloadItemBytes(await this.token(), await this.itemId(uploadId));
  }

  /** A ticket `vaultRead` redeems: Microsoft's own short-lived link, read a
   *  range at a time, so nothing is copied here. */
  async openDownload(uploadId: string): Promise<{ ticket: string; size: number; contentType: string } | null> {
    const head = await this.head(uploadId);
    if (!head) return null;
    const url = await graph.getItemDownloadUrl(await this.token(), await this.itemId(uploadId));
    const now = this.now();
    for (const [ticket, held] of this.tickets) if (held.expiresAt <= now) this.tickets.delete(ticket);
    const ticket = `${RUNNER_STORAGE_TICKET_SCHEME}onedrive:${randomUUID()}`;
    this.tickets.set(ticket, { url, size: head.size, expiresAt: now + DOWNLOAD_TICKET_MS });
    return { ticket, ...head };
  }

  owns(ticket: string): boolean {
    return ticket.startsWith(`${RUNNER_STORAGE_TICKET_SCHEME}onedrive:`);
  }

  async readRange(ticket: string, offset: number, length: number): Promise<Uint8Array> {
    const held = this.tickets.get(ticket);
    if (!held || held.expiresAt <= this.now()) throw new Error('That download has expired. Open the file again.');
    if (length === 0 || offset >= held.size) return new Uint8Array();
    const end = Math.min(held.size, offset + length) - 1;
    const res = await fetch(held.url, { headers: { Range: `bytes=${offset}-${end}` } });
    if (!res.ok) throw new Error(`OneDrive download failed (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
