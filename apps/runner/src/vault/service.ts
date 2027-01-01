import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

import type {
  BoardAgentAction,
  BoardAgentActionMap,
  RunnerCategorizeStatus,
  RunnerPostThread,
  RunnerStoreName,
  RunnerVaultFile,
  RunnerVaultIngest,
  RunnerVaultNote,
  RunnerVaultStatus
} from '@shared/all/domains/electron';
import { MAX_VAULT_FILE_BYTES, VAULT_SEARCH_MIN_CHARS } from '@shared/all/domains/oakbox';
import type { VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import { chunkPages } from '@shared/all/helpers/postContent';
import { FOLDER_KEEP_FILE } from '@shared/all/helpers/vaultFileTree';
import {
  RUNNER_DISK_FULL,
  RUNNER_FILE_NOT_HERE,
  RUNNER_ONEDRIVE_NO_MOVE,
  RUNNER_ONEDRIVE_NO_VAULT,
  RUNNER_NO_FFMPEG,
  vaultCategorizeStartSchema,
  vaultDeleteSchema,
  vaultDownloadSchema,
  vaultTranscriptCuesSchema,
  vaultFilePostSchema,
  vaultFilesSchema,
  vaultNoteDeleteSchema,
  vaultFactiiiSchema,
  vaultNotesSchema,
  vaultPostSchema,
  vaultReadSchema,
  vaultRenameSchema,
  vaultSearchSchema,
  vaultShareSetSchema,
  vaultFactiiiSharesSchema,
  vaultPublicSetSchema,
  vaultTranscriptSchema,
  vaultUploadStartSchema,
  vaultWriteSchema
} from '@shared/all/validators';

import {
  deletableRows,
  storeEngineAllowed,
  VAULT_NEVER_SHARED,
  VAULT_OLLAMA_ONLY,
  VAULT_REFUSAL,
  vaultActionAllowed,
  vaultOwnerOnly,
  type VaultRole,
  vaultReaders,
  vaultRole
} from '@shared/vault-core/access';
import { containsPattern, likeEscape } from '@shared/vault-core/like';
import { readablePostSql } from '@shared/vault-core/postAccess';
import { VaultChats } from './askChats';
import { type AuditEntry, VaultAudit } from './audit';
import { FolderChanges } from './folderChanges';
import { VaultAskTools } from './askTools';
import type { TranscriptSegment } from '@shared/all/domains/mediaTranscript';
import type { VaultCategorize } from './categorize';
import type { VaultDb } from './db';
import type { Embedder } from './embedder';
import { type FindingsRun, VaultEngagement } from './engagement';
import type { FetchTagChanges, TagFeedSync } from './tagFeed';
import type { PrivateTagModel } from './privateTags';
import type { VaultHearing } from './hearing';
import type { VaultIngest } from './ingest';
import type { FsObjectStore } from '@shared/vault-core/objectStore';
import { utc, VaultPosts } from './posts';
import { type PostReader, type ThreadDump, VaultPostThreads } from './postThreads';
import { RunnerFactiiis } from './runnerFactiiis';
import { type FileWords, storeWords, wordRows } from './words';
import { type FfmpegTools, findFfmpeg, type RunTool, trimRecordingFile, trimWorkspace } from './recordingTrim';
import type { JobHandle, StartJob } from '../activity/registry';
import type { RunnerOneDrive } from './oneDrive';

// The Vault's actions (.specs/runner-vault.md "Actions"): the cloud vault's
// rows in the runner's own database, and the bytes in its own store. The SQL
// is plain Postgres on the tables Prisma generates from the server's schema
// (vault.prisma), so it runs on the server's database as it is.
//
// A file is an Upload, a PRIVATE top-level Post linked through `_postUploads`,
// and the Post's content rows. A file lands with its path as its text (the
// cloud's attach-only body) and `ingestStatus` PENDING; the ingest
// (ingest.ts) then reads it, writes its rows and embeds them on this machine.
//
// `vaultFiles`, `vaultSearch`, `vaultDownload` and `vaultDelete` are what the
// web, Oakbox and the phone apps call (shared/utils/helpers/runnerVault.ts)
// for what the server's `onedriveEmbed` answers with `files`, `search`,
// `downloadUrl` and `deleteFiles` (.specs/vault-router.md).
//
// One class, two stores (.specs/runner-vault.md "Two stores"): the daemon
// makes one RunnerVault on the Vault's database and folder, and one on Runner
// Factiii's, the same code on its own paths (`storeName`). Every row it
// answers carries its store. Who is let in is kept in Runner's share
// table; the Vault is the owner's only (.specs/vault.md rule 2), so its
// members are always none and it refuses to let anyone in.

const PAGE = 50;
/** How much of a stored take is read at a time on its way to ffmpeg. */
const TRIM_READ_BYTES = 8 * 1024 * 1024;
const CATEGORIZE_RUNNING =
  'Categorize is running on this runner. Add files once it has finished, or stop it in Organize.';
const DOWNLOAD_EXPIRES_S = 900;
// One string with the app's (runnerFileCall matches it).
export const NOT_HERE = RUNNER_FILE_NOT_HERE;
/** The files one Ask turn reads, and how much of each. About 6k tokens in
 *  all: enough to answer from, small enough for a 1B model's context. */
const ASK_FILES = 4;
const ASK_FILE_CHARS = 6_000;
/** The search box's own cap (vaultSearchSchema). */
const ASK_QUERY_CHARS = 200;
const ASK_TERM_MIN_CHARS = 4;
const ASK_TERMS = 4;
/** Words a question is made of that find every file. */
const ASK_STOP_WORDS = new Set([
  'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'does', 'have',
  'from', 'that', 'this', 'there', 'their', 'about', 'with', 'into', 'your',
  'mine', 'were', 'will', 'would', 'could', 'should', 'please', 'tell', 'show',
  'find', 'many', 'much', 'last', 'next', 'file', 'files'
]);

/** A question's longer words, longest first: the terms Ask searches one by
 *  one when the whole question finds nothing. Exported for its test. */
export const askTerms = (question: string): string[] =>
  [...new Set(question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter((word) => word.length >= ASK_TERM_MIN_CHARS && !ASK_STOP_WORDS.has(word))
    .sort((a, b) => b.length - a.length)
    .slice(0, ASK_TERMS);

/** One store's options (.specs/runner-vault.md "Two stores"). */
export type RunnerVaultOptions = {
  /** Which store this is. The Vault when absent. */
  storeName?: RunnerStoreName;
  /** The bytes free on the disk this store's files are on; null when it
   *  cannot be read (no check then). */
  freeBytes?: () => number | null;
  /** The ffmpeg a recording's trim runs with (recordingTrim.ts). */
  ffmpeg?: () => FfmpegTools | null;
  runTool?: RunTool;
  /** Registers a recording's save in the runner's Activity. */
  startJob?: StartJob;
  /** OneDrive folders synced into this store (oneDrive.ts). Runner's
   *  only: the Vault's files never leave the runner. */
  oneDrive?: RunnerOneDrive;
  /** The store's own hearing: a file's timed lines (hearing.ts `cues`). */
  hearing?: Pick<VaultHearing, 'cues'>;
};

/** Room left on the disk after a file, so a save never fills it. */
export const DISK_HEADROOM_BYTES = 512 * 1024 * 1024;
/** How long a recording's save may wait for its last range: the put
 *  ticket's own life (objectStore.ts, 15 min), plus a minute. */
const RECORDING_SAVE_MS = 16 * 60_000;

/** A screen recording on its way into this store (vaultUploadStart's
 *  `recording`), by its object key: its words, its trim, its Activity job. */
type PendingRecording = {
  transcript?: string;
  trim?: { startSec: number; endSec: number };
  job: JobHandle | null;
  expire: ReturnType<typeof setTimeout>;
};

/** A recording's words as its file's rows (chunkPages' pieces). */
export type RecordingWords = FileWords;

/** The bytes free under `dir` (or its nearest folder that exists). */
export function diskFreeBytes(dir: string): number | null {
  let at = dir;
  for (;;) {
    try {
      const stats = fs.statfsSync(at);
      return stats.bavail * stats.bsize;
    } catch {
      const up = at.slice(0, Math.max(at.lastIndexOf('/'), 1));
      if (up === at) return null;
      at = up;
    }
  }
}

/** Someone else asked to change the runner's own factiiis. */
export const FACTIII_OWNER_ONLY = 'Only the owner of this runner changes its factiiis.';

/** The owner asked to let someone into the Vault. */
export const VAULT_SHARE_REFUSED =
  'Your Vault is never shared. Let people into Runner instead.';

/** Where `files` starts after: a row of another store, by its time and id. */
export type FilesCursor = { at: string; id: string };

/** Who a channel is in the Vault (RunnerVault.enter). */
export type VaultCaller = {
  role: VaultRole;
  members: Set<string>;
  readers: number[];
  caller: string;
  /** A board member (role `board`): of `readers`' files they read only what
   *  the rule lets them (vault-core/postAccess.ts). Absent: every file. */
  viewer?: BoardViewer;
  /** A folder chat's scope (.specs/runner-chat-files.md "Folder scope"):
   *  every read for it is of the files under this folder only, and of no
   *  note. Absent: the whole store. */
  folder?: string | null;
};

/** A board member reading Runner: who, and the boards that let them in. */
type BoardViewer = { userId: number; spaceIds: number[] };

/** SQL: the upload `u` is a file `viewer` may read (public here, or carrying
 *  a factiii shared with them); nothing for the owner and the people let in,
 *  who read every file. */
const readableBy = (viewer: BoardViewer | undefined): string =>
  viewer
    ? `AND EXISTS (
         SELECT 1 FROM "_postUploads" vpu JOIN "Post" vp ON vp."id" = vpu."A"
          WHERE vpu."B" = u."id" AND vp."parentPostId" IS NULL
            AND ${readablePostSql('vp', viewer.userId, viewer.spaceIds)})`
    : '';

type UploadRow = {
  id: string;
  name: string | null;
  key: string;
  userId: number;
  /** ISO, UTC (posts.ts `utc`). */
  createdAt: string;
  ingestStatus: RunnerVaultFile['ingestStatus'] | null;
  uploadSource: string;
  sha256: string | null;
  isPublic: boolean;
};

// The time is read as UTC text, never as the driver's Date: a time with no
// zone is parsed in the machine's zone, which listed a file added in Chicago
// six hours in the future.
const UPLOAD_COLUMNS = `u."id", u."name", u."key", u."userId", ${utc('u."createdAt"')} AS "createdAt", u."ingestStatus", u."uploadSource", u."sha256",
  EXISTS (SELECT 1 FROM "_postUploads" xpu JOIN "Post" xp ON xp."id" = xpu."A"
           WHERE xpu."B" = u."id" AND xp."status" = 'PUBLISHED') AS "isPublic"`;

/** The LIKE pattern of the names under `folder` (its subfolders too), or
 *  null for the whole store. */
export const underFolder = (folder: string | null | undefined): string | null =>
  folder ? `${likeEscape(folder)}/%` : null;

/** SQL for "`column` is not a folder's placeholder" (its empty `.keep`,
 *  vaultFileTree.ts). The Files list shows a folder by it; Ask and a folder
 *  chat never find, read, list or change it. */
export const notKeep = (column: string): string => `${column} NOT LIKE '%/${FOLDER_KEEP_FILE}'`;

const typeOf = (contentType: string): 'IMAGE' | 'VIDEO' | 'DOCUMENT' => {
  if (contentType.startsWith('image/')) return 'IMAGE';
  if (contentType.startsWith('video/')) return 'VIDEO';
  return 'DOCUMENT';
};

export class RunnerVault {
  private members: Promise<Set<string>> | null = null;
  private chatStore: VaultChats | null = null;
  private postStore: VaultPosts | null = null;
  private threadStore: VaultPostThreads | null = null;
  private engagementStore: VaultEngagement | null = null;
  private toolStore: VaultAskTools | null = null;
  private auditStore: VaultAudit | null = null;
  private changeStore: FolderChanges | null = null;
  private readonly recordings = new Map<string, PendingRecording>();

  constructor(
    private readonly db: VaultDb,
    private readonly store: FsObjectStore,
    private readonly ownerId: string,
    /** The members changed: the daemon tells the server. */
    private readonly onMembers: (members: string[]) => void,
    /** Reads and embeds what lands PENDING. */
    private readonly ingest: VaultIngest | null = null,
    /** Embeds a search's query, as the ingest embeds the rows. */
    private readonly embedder: Embedder | null = null,
    /** Categorize on this runner (categorize.ts); null where it has no
     *  models to run it on. */
    private readonly categorizer: VaultCategorize | null = null,
    private readonly options: RunnerVaultOptions = {}
  ) {}

  /** Which of the runner's stores this is. */
  get storeName(): RunnerStoreName {
    return this.options.storeName ?? 'vault';
  }

  /** A row as this store answers it: tagged with the store. */
  private tag<T extends object>(row: T): T & { store: RunnerStoreName } {
    return { ...row, store: this.storeName };
  }

  private categorize(): VaultCategorize {
    if (!this.categorizer) throw new Error('Categorize is not available on this runner.');
    return this.categorizer;
  }

  /** Ask's chats, in this Vault's database (askChats.ts). */
  get chats(): VaultChats {
    return (this.chatStore ??= new VaultChats(this.db));
  }

  /** Ask's research tools over this Vault (askTools.ts). A search's query
   *  is embedded as `search` embeds one; with the embedder not ready or
   *  failing, the tools search by words. */
  get askTools(): VaultAskTools {
    return (this.toolStore ??= new VaultAskTools(this.db, async (text) => {
      if (this.embedder?.state() !== 'ready') return null;
      return this.embedder.embed({ text }).catch(() => null);
    }));
  }

  /** This store's audit log, in its own database (audit.ts). */
  get audit(): VaultAudit {
    return (this.auditStore ??= new VaultAudit(this.db));
  }

  /** A line in the audit log. It never fails or holds up what it records. */
  log(entries: AuditEntry[]): void {
    this.audit.add(entries).catch(() => undefined);
  }

  /** What a folder chat may change (folderChanges.ts). */
  get changes(): FolderChanges {
    return (this.changeStore ??= new FolderChanges(this.db, {
      addText: (name, text, caller) => this.addText(name, text, caller),
      audit: (entries) => this.audit.add(entries).catch(() => undefined)
    }));
  }

  /** A file's page and the kept notes (posts.ts). */
  private get posts(): VaultPosts {
    return (this.postStore ??= new VaultPosts(this.db));
  }

  /** A file's post and the thread under it (postThreads.ts). */
  private get threads(): VaultPostThreads {
    return (this.threadStore ??= new VaultPostThreads(this.db));
  }

  /** What people wrote on a file's post, read here and put on its copy in
   *  the other store by Move to… (daemonVault.ts). */
  threadDump(uploadId: string): Promise<ThreadDump> {
    return this.threads.dump(uploadId);
  }

  threadRestore(uploadId: string, dump: ThreadDump): Promise<void> {
    return this.threads.restore(uploadId, dump);
  }

  /** The thread `postId` is in, with the file its top post is of. Someone's
   *  own repost of a file they no longer read comes with no file: nothing
   *  of it (name, tags, type) leaves, as its download is refused. */
  private async thread(
    postId: string,
    who: PostReader,
    caller: string
  ): Promise<RunnerPostThread> {
    const { topId, readsFile, post, replies } = await this.threads.thread(postId, who);
    const files = readsFile ? await this.filesOfPosts([topId], caller) : null;
    return { post, file: files?.get(topId) ?? null, replies };
  }

  /** The file each post is of, by the post's row id, as a list gives a
   *  file (its tags and its own post). A repost answers with the file it
   *  reposts. */
  private async filesOfPosts(postIds: number[], caller: string): Promise<Map<number, RunnerVaultFile>> {
    const rows = await this.db.query<UploadRow & { postId: number }>(
      `SELECT ${UPLOAD_COLUMNS}, p."id" AS "postId"
         FROM "Post" p
         JOIN "_postUploads" pu ON pu."A" = COALESCE(p."repostId", p."id")
         JOIN "Upload" u ON u."id" = pu."B"
        WHERE p."id" = ANY($1::int[])`,
      [postIds]
    );
    const ids = rows.map((row) => row.id);
    const [tags, posts] = await Promise.all([
      this.tagsOf(ids),
      this.threads.ofUploads(ids, Number(caller))
    ]);
    const files = new Map<number, RunnerVaultFile>();
    for (const row of rows) {
      files.set(row.postId, {
        ...(await this.toFile(row, caller)),
        factiiiIds: tags.get(row.id) ?? [],
        ...(posts.has(row.id) && { post: posts.get(row.id) })
      });
    }
    return files;
  }

  /** The owner's viewing data from their devices (engagement.ts). */
  private get engagement(): VaultEngagement {
    return (this.engagementStore ??= new VaultEngagement(this.db));
  }

  /** The scheduled Findings job's run on this store (findingsJob.ts), over
   *  the owner's viewing data: only the owner pushes it (vault-core/access.ts). */
  runFindings(now: number = Date.now()): Promise<FindingsRun> {
    return this.engagement.runFindings(Number(this.ownerId), now);
  }

  /** Download the public tag-changes feed for the owner's history
   *  (tagFeed.ts), before the Findings job runs. */
  syncTagFeed(fetchPage: FetchTagChanges): Promise<TagFeedSync> {
    return this.engagement.syncTagFeed(Number(this.ownerId), fetchPage);
  }

  /** The owner's private tags (privateTags.ts), with this runner's Ollama,
   *  before the Findings job runs. */
  runPrivateTags(model: PrivateTagModel): Promise<number> {
    return this.engagement.runPrivateTags(Number(this.ownerId), model);
  }

  /** The ingest's counts over the owner's readers (the owner and whoever
   *  they let in), for the owner's Remote connections. Null with no ingest. */
  async ingestCounts(): Promise<RunnerVaultIngest | null> {
    if (!this.ingest) return null;
    return this.ingest.status(vaultReaders(this.ownerId, await this.memberIds()));
  }

  /** Read what is PENDING, in the background. */
  kickIngest(): void {
    this.ingest?.kick();
  }

  /** The accounts the owner let in: the runner's own half of the share.
   *  Always none in the Vault, which is the owner's only. */
  memberIds(): Promise<Set<string>> {
    if (this.storeName === 'vault') return Promise.resolve(new Set());
    if (!this.members) {
      this.members = this.shareRows().then((ids) => new Set(ids));
      this.members.catch(() => {
        this.members = null;
      });
    }
    return this.members;
  }

  /** The ids in this store's share table, as they are. The Vault's are
   *  left from before it was owner only: the daemon moves them to Runner
   *  Factiii (daemonVault.ts `moveVaultShares`). */
  async shareRows(): Promise<string[]> {
    const rows = await this.db.query<{ memberId: number }>(
      'SELECT "memberId" FROM "VaultShare" WHERE "ownerId" = $1 AND "status" = \'ACCEPTED\'',
      [Number(this.ownerId)]
    );
    return rows.map((row) => String(row.memberId));
  }

  /** Let these accounts in at once (the share moved out of the Vault). */
  async letIn(memberIds: readonly string[]): Promise<void> {
    if (this.storeName === 'vault') throw new Error(VAULT_SHARE_REFUSED);
    const ids = memberIds.filter((id) => id !== this.ownerId).map(Number).filter(Number.isSafeInteger);
    if (ids.length === 0) return;
    await this.db.batch(
      ids.map((id) => ({
        sql: `INSERT INTO "VaultShare" ("ownerId", "memberId", "status", "acceptedAt")
              VALUES ($1, $2, 'ACCEPTED', CURRENT_TIMESTAMP)
              ON CONFLICT ("ownerId", "memberId") DO UPDATE SET "status" = 'ACCEPTED'`,
        params: [Number(this.ownerId), id]
      }))
    );
    this.members = null;
    this.onMembers([...(await this.memberIds())]);
  }

  /** Empty this store's share table (the Vault's, once moved). */
  async clearShares(): Promise<void> {
    await this.db.batch([
      { sql: 'DELETE FROM "VaultShare" WHERE "ownerId" = $1', params: [Number(this.ownerId)] }
    ]);
    this.members = null;
  }

  /** Who the channel behind `scope` is in this store: its role, whose files
   *  it reads, and the account it acts as. Throws the refusal; in the Vault
   *  anyone but the owner is refused. */
  async enter(scope: VouchedScope): Promise<VaultCaller> {
    const members = await this.memberIds();
    const role = vaultRole(scope, members, this.storeName);
    if (!role) throw new Error(this.storeName === 'vault' ? VAULT_NEVER_SHARED : VAULT_REFUSAL);
    return {
      role,
      members,
      // A reader of a public board reads the owner's files, not the ones
      // members added for each other.
      // A board member too, and of those only what the rule lets them.
      readers:
        role === 'reader' || role === 'board'
          ? vaultReaders(this.ownerId, new Set())
          : vaultReaders(this.ownerId, members),
      caller: scope.role === 'owner' ? this.ownerId : scope.userId,
      ...(role === 'board' && scope.role === 'member'
        ? { viewer: { userId: Number(scope.userId), spaceIds: scope.boardIds ?? [] } }
        : {})
    };
  }

  /** Answer one action for the channel behind `scope`. Throws the refusal. */
  async handle(
    action: BoardAgentAction,
    payload: unknown,
    scope: VouchedScope
  ): Promise<unknown> {
    const { role, members, readers, caller, viewer } = await this.enter(scope);
    if (!vaultActionAllowed(role, action)) throw new Error(vaultOwnerOnly(action));
    switch (action) {
      case 'vaultStatus':
        // A reader never gets here (vault-core/access.ts READER_ACTIONS).
        return this.status(role === 'owner' ? 'owner' : 'member', readers, members);
      case 'vaultFiles':
        return this.files(vaultFilesSchema.parse(payload ?? {}), readers, caller, true, null, viewer);
      case 'vaultSearch':
        return this.search(vaultSearchSchema.parse(payload), readers, caller, viewer);
      case 'vaultUploadStart': {
        // The cloud's ontology lock: no new file while a run sorts them.
        if (this.categorizer?.running()) throw new Error(CATEGORIZE_RUNNING);
        const file = vaultUploadStartSchema.parse(payload);
        const trim = file.recording?.trim;
        // Refused before a byte is sent: a disk without room for it (a
        // trim also needs the take in the clear and the cut beside it), and
        // a trim with no ffmpeg here to cut it.
        const tools = trim ? (this.options.ffmpeg ?? findFfmpeg)() : null;
        if (trim && !tools) throw new Error(RUNNER_NO_FFMPEG);
        const free = this.options.freeBytes?.() ?? null;
        const needs = file.size * (trim ? 3 : 1) + DISK_HEADROOM_BYTES;
        if (free !== null && free < needs) throw new Error(RUNNER_DISK_FULL);
        const key = `vault/${caller}/${randomUUID()}/${file.name}`;
        const put = await this.store.presignPut(
          key,
          file.contentType,
          file.size,
          MAX_VAULT_FILE_BYTES
        );
        if (file.recording) this.holdRecording(key, file.recording);
        return { ticket: put.url } satisfies BoardAgentActionMap['vaultUploadStart']['result'];
      }
      case 'vaultWrite':
        return this.write(vaultWriteSchema.parse(payload), caller);
      case 'vaultTranscript': {
        const { uploadId, transcript, cues } = vaultTranscriptSchema.parse(payload);
        return {
          added: await this.addTranscript(uploadId, transcript, caller, cues)
        } satisfies BoardAgentActionMap['vaultTranscript']['result'];
      }
      // A file's timed lines, of a file the caller may download.
      case 'vaultTranscriptCues': {
        const { uploadId } = vaultTranscriptCuesSchema.parse(payload);
        const [row] = await this.db.query<{ id: string }>(
          `SELECT u."id" FROM "Upload" u
            WHERE u."id" = $1 AND u."userId" = ANY($2::int[]) ${readableBy(viewer)}`,
          [uploadId, readers]
        );
        if (!row) throw new Error(NOT_HERE);
        return ((await this.options.hearing?.cues(uploadId)) ?? {
          state: 'none',
          cues: []
        }) satisfies BoardAgentActionMap['vaultTranscriptCues']['result'];
      }
      // Its ticket is redeemed with `vaultRead`.
      case 'vaultDownload':
        return this.download(vaultDownloadSchema.parse(payload).uploadId, readers, viewer);
      case 'vaultRead': {
        const { ticket, offset, length } = vaultReadSchema.parse(payload);
        // A synced OneDrive file is read from Microsoft a range at a time.
        const oneDrive = this.options.oneDrive;
        const bytes = oneDrive?.owns(ticket)
          ? await oneDrive.readRange(ticket, offset, length)
          : (await this.store.readSigned(ticket, offset, length)).bytes;
        return {
          content: Buffer.from(bytes).toString('base64'),
          encoding: 'base64'
        } satisfies BoardAgentActionMap['vaultRead']['result'];
      }
      case 'vaultDelete':
        return this.remove(vaultDeleteSchema.parse(payload).uploadIds, readers, caller);
      // The owner's alone (vault-core/access.ts).
      case 'vaultRename':
        return this.rename(vaultRenameSchema.parse(payload).renames, readers);
      // The owner's alone (vault-core/access.ts).
      case 'vaultAudit':
        return this.audit.handle(payload, { userId: Number(caller), who: scope.name });
      case 'vaultShareSet': {
        const { memberId, shared } = vaultShareSetSchema.parse(payload);
        return this.share(memberId, shared);
      }
      // The owner's alone (vault-core/access.ts).
      case 'vaultFactiiiShares':
        return this.setFactiiiShares(vaultFactiiiSharesSchema.parse(payload));
      case 'vaultPublicSet': {
        const { uploadIds, isPublic } = vaultPublicSetSchema.parse(payload);
        return this.setPublic(uploadIds, isPublic);
      }
      // The owner's alone (vault-core/access.ts).
      case 'vaultOneDrive':
        if (!this.options.oneDrive) throw new Error(RUNNER_ONEDRIVE_NO_VAULT);
        return this.options.oneDrive.handle(payload);
      // The owner's alone (vault-core/access.ts), so the caller is the owner.
      // The Vault's own run is Local AI only: Claude and Codex are not
      // offered on it, and refused if asked for (vault-core/access.ts).
      case 'vaultCategorizeStatus':
        return this.categorizeView(await this.categorize().status(Number(caller)));
      case 'vaultCategorizeStart': {
        const run = vaultCategorizeStartSchema.parse(payload);
        if (!storeEngineAllowed(this.storeName, run.engine)) throw new Error(VAULT_OLLAMA_ONLY);
        return this.categorizeView(await this.categorize().start(run, Number(caller)));
      }
      case 'vaultCategorizeCancel':
        return this.categorizeView(await this.categorize().cancel(Number(caller)));
      // The runner's own factiiis (runnerFactiiis.ts): the owner's to make,
      // change and tag with; anyone else reads the ones on files they read.
      case 'vaultFactiii': {
        const call = vaultFactiiiSchema.parse(payload);
        const factiiis = new RunnerFactiiis(this.db, Number(this.ownerId));
        if (call.op !== 'list') {
          if (role !== 'owner') throw new Error(FACTIII_OWNER_ONLY);
          return { factiiis: await factiiis.handle(call), published: await factiiis.published() };
        }
        // Which were published is the owner's to know.
        return role === 'owner'
          ? { factiiis: await factiiis.list(), published: await factiiis.published() }
          : {
              factiiis: await factiiis.list({
                sql: `AND u."userId" = ANY($1::int[]) ${readableBy(viewer)}`,
                params: [readers]
              }),
              published: []
            };
      }
      // For whoever reads the post (postThreads.ts).
      case 'vaultPost': {
        const call = vaultPostSchema.parse(payload);
        const who: PostReader = { userId: Number(caller), readers, viewer };
        if (call.op === 'vote') return this.threads.vote(call.postId, call.type, who);
        if (call.op === 'reposts') {
          const reposts = await this.threads.reposts(who);
          const files = await this.filesOfPosts(reposts.map((one) => one.ofId), caller);
          return {
            reposts: reposts.flatMap(({ post, ofId }) => {
              const file = files.get(ofId);
              return file ? [{ post, file }] : [];
            })
          };
        }
        if (call.op === 'repost') {
          await this.threads.repost(call.postId, call.content, who);
          return this.thread(call.postId, who, caller);
        }
        if (call.op === 'delete') {
          await this.threads.remove(call.postId, who, role === 'owner');
          return { deleted: true };
        }
        if (call.op === 'edit') await this.threads.edit(call.postId, call.content, who);
        if (call.op === 'reply') await this.threads.reply(call.postId, call.content, who);
        return this.thread(call.postId, who, caller);
      }
      // The owner's too (vault-core/access.ts).
      case 'vaultFilePost': {
        const { uploadId } = vaultFilePostSchema.parse(payload);
        const [row] = await this.db.query<UploadRow>(
          `SELECT ${UPLOAD_COLUMNS} FROM "Upload" u WHERE u."id" = $1 AND u."userId" = ANY($2::int[])`,
          [uploadId, readers]
        );
        if (!row) throw new Error(NOT_HERE);
        return this.posts.filePost(await this.toFile(row, caller));
      }
      case 'vaultNotes':
        return {
          notes: (
            await this.posts.notes(Number(caller), vaultNotesSchema.parse(payload ?? {}).noteId)
          ).map((note) => this.tag(note))
        };
      case 'vaultNoteDelete':
        return {
          deleted: await this.posts.deleteNote(vaultNoteDeleteSchema.parse(payload).noteId, Number(caller))
        };
      // The owner's viewing data (engagement.ts), owner only (vault-core/access.ts).
      case 'engagementPush':
        return this.engagement.push(payload, Number(caller));
      case 'engagementQuery':
        return this.engagement.query(payload, Number(caller));
      default:
        throw new Error(`Unknown vault action: ${String(action)}`);
    }
  }

  /** Categorize's status as this store offers it: the Vault lists no CLI,
   *  so the app offers Local AI only on it. */
  private categorizeView(status: RunnerCategorizeStatus): RunnerCategorizeStatus {
    if (this.storeName !== 'vault') return status;
    return { ...status, models: { ...status.models, cli: [], signedOut: [] } };
  }

  /** One page of the files for the channel behind `scope`, after `cursor`
   *  when it is a row of another store: the daemon's list over both stores
   *  (daemonVault.ts). Throws the refusal. */
  async listFor(
    scope: VouchedScope,
    input: { query?: string; limit?: number; factiiiId?: number; folder?: string },
    cursor: FilesCursor | null
  ): Promise<BoardAgentActionMap['vaultFiles']['result']> {
    const { role, readers, caller, viewer } = await this.enter(scope);
    if (!vaultActionAllowed(role, 'vaultFiles')) throw new Error(vaultOwnerOnly('vaultFiles'));
    return this.files(input, readers, caller, true, cursor, viewer);
  }

  /** The account that added this file, or null when it is not here: Move
   *  to… takes the owner's own only (daemonVault.ts `move`). */
  async uploaderOf(uploadId: string): Promise<string | null> {
    const [row] = await this.db.query<{ userId: number }>('SELECT "userId" FROM "Upload" WHERE "id" = $1', [
      uploadId
    ]);
    return row ? String(row.userId) : null;
  }

  /** Where a page after this file starts, or null when it is not here. */
  async cursorOf(uploadId: string): Promise<FilesCursor | null> {
    const [row] = await this.db.query<FilesCursor>(
      'SELECT "createdAt"::text AS "at", "id" FROM "Upload" WHERE "id" = $1',
      [uploadId]
    );
    return row ?? null;
  }

  /**
   * Keep a note for Ask's save tool (ask.ts), the owner's alone as every
   * note is (vault-core/access.ts), then kick the ingest to embed it. An embedder that
   * is not there leaves the row for a later run (ingest.ts `drainNotes`);
   * with none installed the note is found by its words only.
   */
  async keepNote(
    { role, caller }: VaultCaller,
    input: { title: string; body: string; aiResearchId: number | null }
  ): Promise<RunnerVaultNote> {
    if (role !== 'owner') throw new Error(vaultOwnerOnly('vaultNotes'));
    const note = await this.posts.saveNote(input, Number(caller));
    this.ingest?.kick();
    return this.tag(note);
  }

  private async status(
    role: RunnerVaultStatus['role'],
    readers: number[],
    members: ReadonlySet<string>
  ): Promise<RunnerVaultStatus> {
    const [{ files }] = await this.db.query<{ files: number }>(
      'SELECT count(*)::int AS "files" FROM "Upload" WHERE "userId" = ANY($1::int[])',
      [readers]
    );
    const prefixes = readers.map((id) => `vault/${id}/`);
    const objects = await this.store.list('vault/');
    const bytes = objects
      .filter((o) => prefixes.some((p) => o.key.startsWith(p)))
      .reduce((sum, o) => sum + o.size, 0);
    // A status read also picks up a backlog the embedder was not there for.
    this.ingest?.kick();
    return {
      role,
      files,
      bytes,
      members: role === 'owner' ? [...members] : [],
      ...(this.ingest ? { ingest: await this.ingest.status(readers) } : {})
    };
  }

  private async toFile(row: UploadRow, caller: string): Promise<RunnerVaultFile> {
    const synced = row.uploadSource === 'ONEDRIVE';
    const head = synced ? await this.options.oneDrive?.head(row.id) : await this.store.head(row.key);
    return {
      id: row.id,
      name: row.name ?? row.key,
      size: head?.size ?? 0,
      contentType: head?.contentType ?? 'application/octet-stream',
      createdAt: row.createdAt,
      ingestStatus: row.ingestStatus ?? 'PENDING',
      mine: String(row.userId) === caller,
      addedBy: String(row.userId) === caller ? null : String(row.userId),
      store: this.storeName,
      ...(synced ? { oneDrive: true as const } : {}),
      ...(row.isPublic ? { isPublic: true as const } : {}),
      // Duplicates across stores are found by it in the app
      // (.specs/oakbox-stores.md "Copies in two places").
      ...(row.sha256 ? { sha256: row.sha256 } : {})
    };
  }

  private async files(
    input: { query?: string; limit?: number; before?: string; factiiiId?: number; folder?: string | null },
    readers: number[],
    caller: string,
    /** With each file's categories: the list Organize shows. Search and Ask
     *  do not read them. */
    withTags = false,
    /** Start after this row of another store (`listFor`). */
    cursor: FilesCursor | null = null,
    viewer?: BoardViewer
  ): Promise<BoardAgentActionMap['vaultFiles']['result']> {
    const limit = input.limit ?? PAGE;
    const query = input.query?.trim() ?? '';
    const pattern = query.length >= VAULT_SEARCH_MIN_CHARS ? containsPattern(query) : null;
    // The cloud's `files` with `query`: the words in the path, or in the text
    // read out of the file. Newest first, the id breaking a tie.
    const rows = await this.db.query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS}
         FROM "Upload" u
        WHERE u."userId" = ANY($1::int[])
          AND ($2::text IS NULL
               OR u."name" ILIKE $2
               OR EXISTS (
                 SELECT 1 FROM "_postUploads" pu
                   JOIN "Post" p ON p."id" = pu."A"
                   JOIN "PostContent" pc ON pc."postId" = p."id"
                  WHERE pu."B" = u."id" AND p."parentPostId" IS NULL
                    AND p."status" IN ('PRIVATE', 'PUBLISHED') AND pc."text" ILIKE $2))
          AND ($3::text IS NULL OR (u."createdAt", u."id") <
               (SELECT b."createdAt", b."id" FROM "Upload" b WHERE b."id" = $3))
          AND ($5::int IS NULL OR EXISTS (
                 SELECT 1 FROM "_postUploads" pu
                   JOIN "PostFactiiiCount" c ON c."postId" = pu."A"
                  WHERE pu."B" = u."id" AND c."factiiiId" = $5))
          AND ($6::text IS NULL OR (u."createdAt", u."id") < ($6::timestamp(3), $7::text))
          AND ($8::text IS NULL OR u."name" LIKE $8)
          ${readableBy(viewer)}
        ORDER BY u."createdAt" DESC, u."id" DESC
        LIMIT $4`,
      [
        readers,
        pattern,
        input.before ?? null,
        limit + 1,
        input.factiiiId ?? null,
        cursor?.at ?? null,
        cursor?.id ?? null,
        underFolder(input.folder)
      ]
    );
    const page = rows.slice(0, limit);
    const ids = page.map((row) => row.id);
    const tags = withTags ? await this.tagsOf(ids) : null;
    // A list for a person's screen carries each file's post, for its card.
    const posts = withTags ? await this.threads.ofUploads(ids, Number(caller)) : null;
    return {
      files: await Promise.all(
        page.map(async (row) => ({
          ...(await this.toFile(row, caller)),
          ...(tags && { factiiiIds: tags.get(row.id) ?? [] }),
          ...(posts?.has(row.id) && { post: posts.get(row.id) })
        }))
      ),
      more: rows.length > limit
    };
  }

  /** The categories Categorize tagged each file with, in one read. */
  private async tagsOf(uploadIds: string[]): Promise<Map<string, number[]>> {
    if (uploadIds.length === 0) return new Map();
    const rows = await this.db.query<{ uploadId: string; factiiiIds: number[] }>(
      `SELECT pu."B" AS "uploadId", array_agg(DISTINCT c."factiiiId") AS "factiiiIds"
         FROM "_postUploads" pu
         JOIN "PostFactiiiCount" c ON c."postId" = pu."A"
        WHERE pu."B" = ANY($1::text[])
        GROUP BY pu."B"`,
      [uploadIds]
    );
    return new Map(rows.map((row) => [row.uploadId, row.factiiiIds.map(Number)]));
  }

  /**
   * Oakbox's search on this machine (.specs/runner-vault.md "Search across
   * vaults"): the cloud search's two passes. The words in a file's name or
   * text own the answer; only when no file has them is the query embedded
   * here and every file ranked by its nearest row (`MIN(<=>)`). Without Vault
   * search, or with an embedder that does not answer, the words pass is the
   * whole answer. The query goes nowhere else. The caller's kept notes are
   * found in both passes, as the cloud's search finds a saved note.
   */
  private async search(
    input: { query: string; limit?: number; folder?: string | null },
    readers: number[],
    caller: string,
    viewer?: BoardViewer
  ): Promise<BoardAgentActionMap['vaultSearch']['result']> {
    const limit = input.limit ?? PAGE;
    const folder = input.folder ?? null;
    const words = await this.words(input.query, limit, readers, caller, folder, viewer);
    if (words.length > 0) {
      return { hits: words.map((file) => ({ ...file, distance: null })), mode: 'words' };
    }
    if (this.embedder?.state() !== 'ready') return { hits: [], mode: 'names' };
    let vector: number[];
    try {
      vector = await this.embedder.embed({ text: input.query });
    } catch {
      return { hits: [], mode: 'names' };
    }
    const literal = `[${vector.join(',')}]`;
    const rows = await this.db.query<UploadRow & { distance: number }>(
      `SELECT ${UPLOAD_COLUMNS}, MIN(sv."vector" <=> $2::halfvec)::float8 AS "distance"
         FROM "Upload" u
         JOIN "_postUploads" pu ON pu."B" = u."id"
         JOIN "Post" p ON p."id" = pu."A"
         JOIN "PostContent" pc ON pc."postId" = p."id"
         JOIN "SearchVector" sv ON sv."postContentId" = pc."id"
        WHERE u."userId" = ANY($1::int[])
          AND p."parentPostId" IS NULL AND p."status" IN ('PRIVATE', 'PUBLISHED')
          AND ($4::text IS NULL OR u."name" LIKE $4)
          AND ${notKeep('u."name"')}
          ${readableBy(viewer)}
        GROUP BY u."id"
        ORDER BY "distance" ASC, u."id" ASC
        LIMIT $3`,
      [readers, literal, limit, underFolder(folder)]
    );
    const files = await Promise.all(
      rows.map(async ({ distance, ...row }) => ({
        ...(await this.toFile(row, caller)),
        distance: Number(distance)
      }))
    );
    // The caller's notes rank beside the files, nearest first; a folder
    // holds no note.
    const notes = folder
      ? []
      : (await this.posts.noteMeaning(Number(caller), literal, limit)).map((note) => this.tag(note));
    const hits = [...files, ...notes].sort((a, b) => a.distance - b.distance).slice(0, limit);
    return { hits, mode: 'meaning' };
  }

  /** The words pass: the files whose name or text has `query`, then the
   *  caller's notes whose title or text has it. */
  private async words(
    query: string,
    limit: number,
    readers: number[],
    caller: string,
    folder: string | null = null,
    viewer?: BoardViewer
  ): Promise<RunnerVaultFile[]> {
    const listed = await this.files({ query, limit, folder }, readers, caller, false, null, viewer);
    const files = listed.files.filter((file) => !file.name.endsWith(`/${FOLDER_KEEP_FILE}`));
    const trimmed = query.trim();
    if (folder || trimmed.length < VAULT_SEARCH_MIN_CHARS || files.length >= limit) return files;
    const notes = await this.posts.noteWords(
      Number(caller),
      containsPattern(trimmed),
      limit - files.length
    );
    return [...files, ...notes.map((note) => this.tag(note))];
  }

  /**
   * The files Ask reads for a question (.specs/runner-vault-ask.md "Ask with a
   * runner's model"): what Oakbox's search finds for it. A question rarely
   * holds a file's words as one phrase, so when the search finds too few its
   * longer words are tried one by one.
   */
  async askFind(
    question: string,
    { readers, caller, folder = null }: VaultCaller,
    limit = ASK_FILES
  ): Promise<RunnerVaultFile[]> {
    const found = new Map<string, RunnerVaultFile>();
    const take = (files: RunnerVaultFile[]) => {
      for (const file of files) {
        if (found.size < limit && !found.has(file.id)) found.set(file.id, file);
      }
    };
    const query = question.trim().slice(0, ASK_QUERY_CHARS);
    if (query.length >= VAULT_SEARCH_MIN_CHARS) {
      take((await this.search({ query, limit, folder }, readers, caller)).hits);
    }
    for (const term of askTerms(question)) {
      if (found.size >= limit) break;
      take(await this.words(term, limit, readers, caller, folder));
    }
    return [...found.values()];
  }

  /** One file's text as the ingest read it, `[page N]` where it kept a page,
   *  cut at `chars`; null for a file the caller does not read. A note's id
   *  reads the caller's note. */
  async askText(
    uploadId: string,
    { readers, caller, folder = null }: VaultCaller,
    chars: number
  ): Promise<{ file: RunnerVaultFile; text: string } | null> {
    const [row] = await this.db.query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS} FROM "Upload" u WHERE u."id" = $1 AND u."userId" = ANY($2::int[])
          AND ($3::text IS NULL OR u."name" LIKE $3) AND ${notKeep('u."name"')}`,
      [uploadId, readers, underFolder(folder)]
    );
    // Outside a folder chat's folder is not there for it, and nor is a note.
    if (!row && folder) return null;
    if (!row) {
      const note = await this.posts.noteText(Number(caller), uploadId, chars);
      return note && { ...note, file: this.tag(note.file) };
    }
    const rows = await this.db.query<{ text: string; page: number | null }>(
      `SELECT pc."text", pc."page"
         FROM "_postUploads" pu
         JOIN "Post" p ON p."id" = pu."A"
         JOIN "PostContent" pc ON pc."postId" = p."id"
        WHERE pu."B" = $1 AND p."parentPostId" IS NULL
        ORDER BY pc."seq" ASC`,
      [uploadId]
    );
    const text = rows
      .map((r) => (r.page === null ? r.text : `[page ${r.page}] ${r.text}`))
      .join('\n')
      .slice(0, chars);
    return { file: await this.toFile(row, caller), text };
  }

  /**
   * Every row of text the store holds for a folder chat's files, in order,
   * for a whole-file pass (ask.ts): the files named (`fileIds`), else every
   * file under the chat's folder. Null outside a folder chat, and when the
   * folder holds more than `maxFiles`. Rows the store already has
   * (`PostContent`): nothing is read from disk.
   */
  async wholeText(
    { readers, caller, folder }: VaultCaller,
    fileIds: string[] | undefined,
    maxFiles: number
  ): Promise<{ file: RunnerVaultFile; parts: { text: string; page: number | null }[] }[] | null> {
    if (!folder) return null;
    const rows = await this.db.query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS} FROM "Upload" u
        WHERE u."userId" = ANY($1::int[]) AND u."name" LIKE $2
          AND ($3::text[] IS NULL OR u."id" = ANY($3::text[]))
          AND ${notKeep('u."name"')}
        ORDER BY u."name" ASC LIMIT $4`,
      [readers, underFolder(folder), fileIds?.length ? fileIds : null, maxFiles + 1]
    );
    if (rows.length === 0 || rows.length > maxFiles) return null;
    const parts = await this.db.query<{ uploadId: string; text: string; page: number | null }>(
      `SELECT pu."B" AS "uploadId", pc."text", pc."page"
         FROM "_postUploads" pu
         JOIN "Post" p ON p."id" = pu."A"
         JOIN "PostContent" pc ON pc."postId" = p."id"
        WHERE pu."B" = ANY($1::text[]) AND p."parentPostId" IS NULL
        ORDER BY pu."B", pc."seq" ASC`,
      [rows.map((row) => row.id)]
    );
    return Promise.all(
      rows.map(async (row) => ({
        file: await this.toFile(row, caller),
        parts: parts.filter((part) => part.uploadId === row.id).map(({ text, page }) => ({ text, page }))
      }))
    );
  }

  /** The pages the ingest kept of each of these files' text, by file id: a
   *  file whose text has no pages is not in it (citations.ts). */
  async pagesOf(uploadIds: string[]): Promise<Map<string, number[]>> {
    if (uploadIds.length === 0) return new Map();
    const rows = await this.db.query<{ uploadId: string; pages: number[] }>(
      `SELECT pu."B" AS "uploadId", array_agg(DISTINCT pc."page") AS "pages"
         FROM "_postUploads" pu
         JOIN "PostContent" pc ON pc."postId" = pu."A"
        WHERE pu."B" = ANY($1::text[]) AND pc."page" IS NOT NULL
        GROUP BY pu."B"`,
      [uploadIds]
    );
    return new Map(rows.map((row) => [row.uploadId, row.pages.map(Number)]));
  }

  /** What a model with no tools (Ollama) answers from: the files `askFind`
   *  finds, ASK_FILE_CHARS of each. */
  async askPassages(
    question: string,
    entered: VaultCaller
  ): Promise<{ file: RunnerVaultFile; text: string }[]> {
    const files = await this.askFind(question, entered);
    const read = await Promise.all(
      files.map((file) => this.askText(file.id, entered, ASK_FILE_CHARS))
    );
    return read.flatMap((passage) => (passage ? [passage] : []));
  }

  private async write(
    input: { ticket: string; offset: number; content: string; last?: boolean },
    caller: string
  ): Promise<BoardAgentActionMap['vaultWrite']['result']> {
    // A ticket names a key under its maker's folder: only they redeem it.
    const { key, received, head } = this.store.writeSigned(
      input.ticket,
      input.offset,
      Buffer.from(input.content, 'base64'),
      input.last === true,
      (ticketKey) => ticketKey.startsWith(`vault/${caller}/`)
    );
    if (!head) return { received, file: null };
    const name = key.split('/').slice(3).join('/');
    const id = randomUUID();
    const recording = this.recordings.get(key) ?? null;
    if (recording) {
      clearTimeout(recording.expire);
      this.recordings.delete(key);
    }
    let sha256 = head.sha256;
    try {
      if (recording?.trim) sha256 = (await this.trimStored(key, head.contentType, recording.trim)).sha256;
      // The kept words, as the file's own rows after its path: the ingest
      // embeds every row of a file it does not open (a video), so Oakbox's
      // search and Ask find the recording by what was said, on this runner
      // only (.specs/screen-recording-places.md → Where a recording is stored).
      const words = recording?.transcript ? chunkPages([{ text: recording.transcript }]) : [];
      // Upload, Post, its content rows and the link, together.
      await this.db.batch([
        ...this.fileRows(id, key, name, caller, head.contentType, sha256),
        ...wordRows(id, words)
      ]);
    } catch (err) {
      await this.store.delete(key);
      recording?.job?.end('failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
    recording?.job?.end('done');
    this.ingest?.kick();
    const [row] = await this.db.query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS} FROM "Upload" u WHERE u."id" = $1`,
      [id]
    );
    return { received, file: await this.toFile(row, caller) };
  }

  /** A recording's words (its rows after its path), for its copy
   *  (recordingJobs.ts). */
  async recordingWords(uploadId: string): Promise<RecordingWords> {
    return this.db.query<{ text: string; page: number | null }>(
      `SELECT pc."text", pc."page" FROM "PostContent" pc
         JOIN "_postUploads" pu ON pu."A" = pc."postId"
        WHERE pu."B" = $1 AND pc."seq" > 1
        ORDER BY pc."seq"`,
      [uploadId]
    );
  }

  /** Words for a file stored with none (a recording's copy). */
  async addRecordingWords(uploadId: string, words: RecordingWords, cues?: TranscriptSegment[]): Promise<void> {
    if (words.length === 0) return;
    await storeWords(this.db, uploadId, words, false, cues);
    this.ingest?.kick();
  }

  /** An added file's words, heard on the device that sent it and following
   *  it (.specs/runner-vault.md "Speech"): the caller's own file, and only
   *  one that has no rows past its path yet. */
  private async addTranscript(uploadId: string, transcript: string, caller: string, cues?: TranscriptSegment[]): Promise<boolean> {
    const [file] = await this.db.query<{ heard: boolean }>(
      `SELECT EXISTS (
                SELECT 1 FROM "PostContent" pc JOIN "_postUploads" pu ON pu."A" = pc."postId"
                 WHERE pu."B" = u."id" AND pc."seq" > 1
              ) AS "heard"
         FROM "Upload" u WHERE u."id" = $1 AND u."userId" = $2`,
      [uploadId, Number(caller)]
    );
    if (!file || file.heard) return false;
    await this.addRecordingWords(uploadId, chunkPages([{ text: transcript }]), cues);
    return true;
  }

  /** A new file's rows: its Upload, its Post with the path as its text, and
   *  the link, PENDING for the ingest. */
  private fileRows(id: string, key: string, name: string, caller: string, contentType: string, sha256: string) {
    return [
      {
        sql: `INSERT INTO "Upload" ("id", "key", "name", "userId", "type", "uploadSource", "ingestStatus", "sha256")
              VALUES ($1, $2, $3, $4, $5::"UploadType", 'S3', 'PENDING', $6)`,
        params: [id, key, name, Number(caller), typeOf(contentType), sha256]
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
        params: [Number(caller), name, id]
      }
    ];
  }

  /** A text file written on the runner itself (a folder chat's draft,
   *  folderChanges.ts), stored and read as any added file. Resolves its id. */
  private async addText(name: string, text: string, caller: string): Promise<string> {
    const id = randomUUID();
    // The key never holds the name: a draft's path is only its row's.
    const key = `vault/${caller}/${id}/draft.txt`;
    const head = await this.store.put(key, Buffer.from(text), 'text/plain');
    try {
      await this.db.batch(this.fileRows(id, key, name, caller, 'text/plain', head.sha256));
    } catch (err) {
      await this.store.delete(key);
      throw err;
    }
    this.ingest?.kick();
    return id;
  }

  /** A recording's save begins: its words and trim wait for the last range,
   *  and Activity shows it (a Vault one as its type alone). One that never
   *  finishes is dropped with its ticket. */
  private holdRecording(key: string, recording: { transcript?: string; trim?: { startSec: number; endSec: number } }): void {
    const job =
      this.options.startJob?.({
        type: 'recording',
        title: 'Saving a screen recording',
        vault: this.storeName === 'vault'
      }) ?? null;
    const expire = setTimeout(() => {
      if (this.recordings.get(key)?.job === job) this.recordings.delete(key);
      job?.end('failed', 'The recording did not finish arriving.');
    }, RECORDING_SAVE_MS);
    expire.unref?.();
    this.recordings.set(key, { ...recording, job, expire });
  }

  /** Cut the stored take to its trim with this machine's ffmpeg, and store
   *  the cut in its place under the same key. */
  private async trimStored(
    key: string,
    contentType: string,
    trim: { startSec: number; endSec: number }
  ): Promise<{ sha256: string }> {
    const tools = (this.options.ffmpeg ?? findFfmpeg)();
    if (!tools) throw new Error(RUNNER_NO_FFMPEG);
    const work = trimWorkspace();
    try {
      // Out of the store a range at a time, so a long take is never whole
      // in memory on its way to ffmpeg.
      const head = await this.store.head(key);
      if (!head) throw new Error(NOT_HERE);
      const fd = fs.openSync(work.source, 'w', 0o600);
      try {
        for (let offset = 0; offset < head.size; offset += TRIM_READ_BYTES) {
          fs.writeSync(fd, await this.store.getRange(key, offset, Math.min(TRIM_READ_BYTES, head.size - offset)));
        }
      } finally {
        fs.closeSync(fd);
      }
      await trimRecordingFile(work.source, work.output, trim, tools, this.options.runTool);
      const cut = await this.store.put(key, fs.readFileSync(work.output), contentType);
      return { sha256: cut.sha256 };
    } finally {
      work.done();
    }
  }

  private async download(
    uploadId: string,
    readers: number[],
    viewer?: BoardViewer
  ): Promise<BoardAgentActionMap['vaultDownload']['result']> {
    const [row] = await this.db.query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS} FROM "Upload" u
        WHERE u."id" = $1 AND u."userId" = ANY($2::int[]) ${readableBy(viewer)}`,
      [uploadId, readers]
    );
    if (row?.uploadSource === 'ONEDRIVE') {
      const remote = await this.options.oneDrive?.openDownload(row.id);
      if (!remote) throw new Error(NOT_HERE);
      return { ...remote, name: row.name ?? row.key };
    }
    const head = row ? await this.store.head(row.key) : null;
    if (!row || !head) throw new Error(NOT_HERE);
    const name = row.name ?? row.key;
    return {
      ticket: await this.store.presignGet(row.key, DOWNLOAD_EXPIRES_S, name.split('/').pop()),
      size: head.size,
      name,
      contentType: head.contentType
    };
  }

  private async remove(
    uploadIds: string[],
    readers: number[],
    caller: string
  ): Promise<BoardAgentActionMap['vaultDelete']['result']> {
    const rows = await this.db.query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS} FROM "Upload" u WHERE u."id" = ANY($1::text[]) AND u."userId" = ANY($2::int[])`,
      [uploadIds, readers]
    );
    // A synced file leaves with its folder, or when it is deleted in
    // OneDrive: deleted here alone, the next sync would bring it back.
    const { mine, kept } = deletableRows(
      rows.filter((row) => row.uploadSource !== 'ONEDRIVE'),
      caller
    );
    if (mine.length > 0) {
      const ids = mine.map((row) => row.id);
      // Posts first (a post links to its upload many-to-many, so no cascade
      // reaches it), the rows second, the objects last, as the cloud does.
      await this.db.batch([
        {
          sql: `DELETE FROM "Post" WHERE "id" IN (
                  SELECT pu."A" FROM "_postUploads" pu WHERE pu."B" = ANY($1::text[]))
                AND "userId" = $2 AND "parentPostId" IS NULL`,
          params: [ids, Number(caller)]
        },
        { sql: 'DELETE FROM "Upload" WHERE "id" = ANY($1::text[])', params: [ids] }
      ]);
      await this.store.deleteMany(mine.map((row) => row.key));
    }
    return { deleted: mine.length, kept: rows.length - mine.length };
  }

  /**
   * Rename or move files inside this store (.specs/runner-chat-files.md): a
   * folder is only the path in a file's name, so this rewrites names and
   * nothing on disk (the object keeps its key). The file's page keeps its
   * title. A synced OneDrive file stays where its folder is.
   */
  private async rename(
    renames: { uploadId: string; name: string }[],
    readers: number[]
  ): Promise<BoardAgentActionMap['vaultRename']['result']> {
    const rows = await this.db.query<{ id: string; uploadSource: string }>(
      'SELECT "id", "uploadSource" FROM "Upload" WHERE "id" = ANY($1::text[]) AND "userId" = ANY($2::int[])',
      [renames.map((r) => r.uploadId), readers]
    );
    if (rows.some((row) => row.uploadSource === 'ONEDRIVE')) throw new Error(RUNNER_ONEDRIVE_NO_MOVE);
    const here = new Set(rows.map((row) => row.id));
    const kept = renames.filter((r) => here.has(r.uploadId));
    if (kept.length === 0) throw new Error(NOT_HERE);
    await this.db.batch(
      kept.map((r) => ({
        sql: 'UPDATE "Upload" SET "name" = $2 WHERE "id" = $1',
        params: [r.uploadId, r.name]
      }))
    );
    return { renamed: kept.length };
  }

  private async share(memberId: string, shared: boolean): Promise<RunnerVaultStatus> {
    if (memberId === this.ownerId) throw new Error('The owner already opens this vault.');
    // Who is let in is kept in Runner (the daemon sends this there);
    // the Vault is never shared.
    if (this.storeName === 'vault') throw new Error(VAULT_SHARE_REFUSED);
    await this.db.batch([
      shared
        ? {
            sql: `INSERT INTO "VaultShare" ("ownerId", "memberId", "status", "acceptedAt")
                  VALUES ($1, $2, 'ACCEPTED', CURRENT_TIMESTAMP)
                  ON CONFLICT ("ownerId", "memberId") DO UPDATE SET "status" = 'ACCEPTED'`,
            params: [Number(this.ownerId), Number(memberId)]
          }
        : {
            sql: 'DELETE FROM "VaultShare" WHERE "ownerId" = $1 AND "memberId" = $2',
            params: [Number(this.ownerId), Number(memberId)]
          }
    ]);
    this.members = null;
    const members = await this.memberIds();
    this.onMembers([...members]);
    return this.status('owner', vaultReaders(this.ownerId, members), members);
  }

  /** The factiiis the owner shared with a person or a board
   *  (.specs/factiiis.md → Sharing): the whole list, replacing the one kept.
   *  Runner only; the Vault is never shared. With `prune` (the server's
   *  copy of the list, daemon.ts `runner:factiii-shares`) nothing is added:
   *  only what is kept here and not in the list goes. */
  private async setFactiiiShares({
    shares,
    prune
  }: BoardAgentActionMap['vaultFactiiiShares']['payload']): Promise<
    BoardAgentActionMap['vaultFactiiiShares']['result']
  > {
    if (this.storeName === 'vault') throw new Error(VAULT_SHARE_REFUSED);
    const owner = Number(this.ownerId);
    if (prune) {
      const gone = await this.db.query(
        `DELETE FROM "FactiiiShare" fs
          WHERE fs."ownerId" = $1 AND NOT EXISTS (
            SELECT 1 FROM json_to_recordset($2::json) AS s("factiiiId" int, "userId" int, "spaceId" int)
             WHERE s."factiiiId" = fs."factiiiId"
               AND s."userId" IS NOT DISTINCT FROM fs."userId"
               AND s."spaceId" IS NOT DISTINCT FROM fs."spaceId")
          RETURNING fs."id"`,
        [owner, JSON.stringify(shares)]
      );
      if (gone.length > 0) this.onMembers([...(await this.memberIds())]);
      return { shares: shares.length };
    }
    await this.db.batch([
      { sql: 'DELETE FROM "FactiiiShare" WHERE "ownerId" = $1', params: [owner] },
      ...shares.map((share) => ({
        sql: `INSERT INTO "FactiiiShare" ("factiiiId", "ownerId", "userId", "spaceId")
              VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        params: [share.factiiiId, owner, share.userId, share.spaceId]
      }))
    ]);
    this.onMembers([...(await this.memberIds())]);
    return { shares: shares.length };
  }

  /** Make the owner's files public on this runner (read by everyone let
   *  onto it), or private again. Runner only. */
  private async setPublic(
    uploadIds: string[],
    isPublic: boolean
  ): Promise<BoardAgentActionMap['vaultPublicSet']['result']> {
    if (this.storeName === 'vault') throw new Error(VAULT_SHARE_REFUSED);
    const rows = await this.db.query<{ id: number }>(
      `UPDATE "Post" SET "status" = $3::"PostStatus"
        WHERE "userId" = $2 AND "parentPostId" IS NULL AND "status" = $4::"PostStatus"
          AND "id" IN (SELECT pu."A" FROM "_postUploads" pu WHERE pu."B" = ANY($1::text[]))
        RETURNING "id"`,
      [
        uploadIds,
        Number(this.ownerId),
        isPublic ? 'PUBLISHED' : 'PRIVATE',
        isPublic ? 'PRIVATE' : 'PUBLISHED'
      ]
    );
    this.onMembers([...(await this.memberIds())]);
    return { changed: rows.length };
  }

  /** Whether the owner shares anything here with the boards this runner is
   *  on: a factiii share, or a public file. Until then the runner names no
   *  board to the server, and no board member is sent here. */
  async sharesWithBoards(): Promise<boolean> {
    if (this.storeName === 'vault') return false;
    const [row] = await this.db.query<{ shared: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM "FactiiiShare" WHERE "ownerId" = $1)
           OR EXISTS (SELECT 1 FROM "Post" p WHERE p."userId" = $1 AND p."status" = 'PUBLISHED'
                        AND EXISTS (SELECT 1 FROM "_postUploads" pu WHERE pu."A" = p."id")) AS "shared"`,
      [Number(this.ownerId)]
    );
    return row?.shared === true;
  }
}
