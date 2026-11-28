import { randomUUID } from 'node:crypto';

import type { RunnerChangeSet, RunnerFileChange } from '@shared/all/domains/electron';
import { RUNNER_ONEDRIVE_NO_MOVE, vaultNameSchema } from '@shared/all/validators';
import { z } from 'zod';

import { CHANGE_OWNER_ONLY } from '@shared/vault-core/access';
import type { AuditEntry } from './audit';
import type { VaultDb } from './db';
import { notKeep, underFolder, type VaultCaller } from './service';

// What a folder chat may change (.specs/runner-chat-files.md "The change
// list, approvals and the report"). The AI writes freely only into `Drafts/`
// inside the chat's folder. Anything else it can only ask for: the runner
// turns the ask into one question in plain words, made from the rows and
// never from the model's text, and nothing moves until the owner says yes
// (`vaultAskChange`).
//
// Every change is a new path for a file that stays whole: a rename, a move, a
// remove (a move into `Removed/<date>/`, never a delete) and an edit (a draft
// put in a file's place, the earlier copy set aside in `Removed/`). So an
// undo is every path put back.
//
// The folder is held here, not by the model: a file is named by its id and
// must be under the chat's folder, and a path the model gives is read as one
// inside the folder and refused if it could leave it. A name is a path in the
// store's folder view only; the bytes are kept under a hash of their key, so
// no name is ever a path on the runner's disk.

export const DRAFTS = 'Drafts';
export const REMOVED = 'Removed';
/** A question nobody answered for this long is dropped. */
export const PENDING_MS = 24 * 60 * 60_000;
/** One draft: far over any letter or summary, under one tool call's body. */
const DRAFT_CHARS = 200_000;
const MAX_CHANGES = 200;

export const OUTSIDE_FOLDER = 'That is outside this chat’s folder.';
export const CHANGE_GONE = 'That question is no longer waiting.';
const NOT_IN_FOLDER = 'No such file in this chat’s folder.';

const uploadId = z.string().uuid();
export const writeDraftInput = z.object({
  name: z.string().describe('The draft’s file name, such as "Summary.txt". It is saved in this folder’s Drafts.'),
  text: z.string().min(1).max(DRAFT_CHARS).describe('The whole text of the draft, plain text.')
});
export const proposeChangesInput = z.object({
  changes: z
    .array(
      z.discriminatedUnion('op', [
        z.object({
          op: z.literal('rename'),
          uploadId,
          to: z.string().describe('The new file name, with no folder.')
        }),
        z.object({
          op: z.literal('move'),
          uploadId,
          to: z.string().describe('The folder to move it into, inside this chat’s folder. "" is the folder itself.')
        }),
        z.object({ op: z.literal('remove'), uploadId }),
        z.object({
          op: z.literal('replace'),
          uploadId: uploadId.describe('The file to replace.'),
          with: uploadId.describe('The draft that takes its place.')
        })
      ])
    )
    .min(1)
    .max(MAX_CHANGES)
});

/**
 * A path the model gave, as one inside `folder`, or the refusal. Absolute
 * paths, drive letters, `~`, backslashes, `.` and `..` segments and control
 * characters are refused before anything is looked up.
 */
export function scopedPath(folder: string, raw: string): string {
  const typed = raw.trim();
  if (/^([/\\~]|[a-z]:)/i.test(typed) || typed.includes('\\')) throw new Error(OUTSIDE_FOLDER);
  const rel = typed.startsWith(`${folder}/`) ? typed.slice(folder.length + 1) : typed;
  const parts = rel.split('/');
  if (parts.some((part) => part.trim() === '' || part === '.' || part === '..')) {
    throw new Error(OUTSIDE_FOLDER);
  }
  const parsed = vaultNameSchema.safeParse(`${folder}/${rel}`);
  if (!parsed.success || !parsed.data.startsWith(`${folder}/`)) throw new Error(OUTSIDE_FOLDER);
  return parsed.data;
}

const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/'));
const files = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'}`;

/** The one question for a set of rows, in plain words. */
export function changeQuestion(folder: string, rows: RunnerFileChange[]): string {
  const where = baseOf(folder);
  const asked = rows.filter((row) => row.op !== 'kept');
  const n = asked.length;
  const only = (op: RunnerFileChange['op']) => asked.every((row) => row.op === op);
  if (only('rename')) return `Rename ${files(n)} in ${where}?`;
  if (only('remove')) {
    return `Remove ${files(n)} from ${where}? ${n === 1 ? 'It goes' : 'They go'} to Removed and can be put back.`;
  }
  if (only('edit')) {
    return `Replace ${files(n)} in ${where} with ${n === 1 ? 'its draft' : 'their drafts'}? The earlier ${n === 1 ? 'copy goes' : 'copies go'} to Removed.`;
  }
  if (only('move')) {
    const into = new Set(asked.map((row) => dirOf(row.path)));
    const [dir] = [...into];
    const name = dir === folder ? where : dir.slice(folder.length + 1);
    return into.size === 1 ? `Move ${files(n)} into ${name}?` : `Move ${files(n)} in ${where}?`;
  }
  return `Make ${n} changes to the files in ${where}?`;
}

type Row = { id: string; name: string; userId: number; uploadSource: string };

/** What the changes need of their store (RunnerVault). */
export type ChangeStore = {
  /** A new text file, as an added file: resolves its upload id. */
  addText(name: string, text: string, caller: string): Promise<string>;
  audit(entries: AuditEntry[]): Promise<void>;
};

export class FolderChanges {
  constructor(
    private readonly db: VaultDb,
    private readonly store: ChangeStore,
    private readonly now: () => number = Date.now
  ) {}

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** The files under the chat's folder among `ids`, by id; never a
   *  folder's placeholder. */
  private async inFolder(entered: VaultCaller, ids: string[]): Promise<Map<string, Row>> {
    const rows = await this.db.query<Row>(
      `SELECT "id", "name", "userId", "uploadSource" FROM "Upload"
        WHERE "id" = ANY($1::text[]) AND "userId" = ANY($2::int[]) AND "name" LIKE $3
          AND ${notKeep('"name"')}`,
      [ids, entered.readers, underFolder(entered.folder)]
    );
    return new Map(rows.map((row) => [row.id, row]));
  }

  private async named(entered: VaultCaller, name: string): Promise<Row | null> {
    const [row] = await this.db.query<Row>(
      `SELECT "id", "name", "userId", "uploadSource" FROM "Upload"
        WHERE "name" = $1 AND "userId" = ANY($2::int[]) LIMIT 1`,
      [name, entered.readers]
    );
    return row ?? null;
  }

  /** Where a file set aside goes: `<folder>/Removed/<date>/<its path in the
   *  folder>`, numbered when that is taken. */
  private async removedPath(entered: VaultCaller, folder: string, name: string, taken: Set<string>): Promise<string> {
    const base = `${folder}/${REMOVED}/${this.iso().slice(0, 10)}/${name.slice(folder.length + 1)}`;
    const dot = base.lastIndexOf('.') > base.lastIndexOf('/') ? base.lastIndexOf('.') : base.length;
    for (let n = 1; ; n++) {
      const path = n === 1 ? base : `${base.slice(0, dot)} (${n})${base.slice(dot)}`;
      if (!taken.has(path) && !(await this.named(entered, path))) {
        taken.add(path);
        return path;
      }
    }
  }

  /**
   * write_draft: a new file under `<folder>/Drafts/`, at once and with no
   * question. A draft of that name already there is set aside in `Removed/`
   * first, so the earlier text can be put back. Someone let in replaces only
   * a draft of their own.
   */
  async draft(entered: VaultCaller, input: z.infer<typeof writeDraftInput>): Promise<RunnerFileChange[]> {
    const folder = entered.folder;
    if (!folder) throw new Error(OUTSIDE_FOLDER);
    const typed = input.name.trim().replace(new RegExp(`^${DRAFTS}/`), '');
    // Checked as typed, before an extension is added.
    const given = scopedPath(`${folder}/${DRAFTS}`, typed);
    const path = /\.[A-Za-z0-9]{1,8}$/.test(given) ? given : `${given}.txt`;
    const rows: RunnerFileChange[] = [];
    const earlier = await this.named(entered, path);
    if (earlier) {
      if (entered.role !== 'owner' && String(earlier.userId) !== entered.caller) {
        throw new Error('A draft with that name is already there. Pick another name.');
      }
      const kept = await this.removedPath(entered, folder, path, new Set());
      await this.db.batch([{ sql: 'UPDATE "Upload" SET "name" = $2 WHERE "id" = $1', params: [earlier.id, kept] }]);
      rows.push({ op: 'kept', uploadId: earlier.id, from: path, path: kept });
    }
    const id = await this.store.addText(path, input.text, entered.caller);
    rows.push({ op: 'draft', uploadId: id, from: null, path });
    return rows;
  }

  /**
   * propose_changes: the rows the model asks for, checked against the
   * chat's folder and turned into one pending question. Nothing is changed.
   * A file outside the folder, a path that could leave it, a name already
   * taken or a synced OneDrive file refuses the whole ask.
   */
  async propose(entered: VaultCaller, input: z.infer<typeof proposeChangesInput>): Promise<RunnerChangeSet> {
    const folder = entered.folder;
    if (!folder) throw new Error(OUTSIDE_FOLDER);
    const ids = input.changes.flatMap((c) => (c.op === 'replace' ? [c.uploadId, c.with] : [c.uploadId]));
    const here = await this.inFolder(entered, ids);
    const file = (id: string): Row => {
      const row = here.get(id);
      if (!row) throw new Error(NOT_IN_FOLDER);
      if (row.uploadSource === 'ONEDRIVE') throw new Error(RUNNER_ONEDRIVE_NO_MOVE);
      return row;
    };
    const taken = new Set<string>();
    const free = async (path: string): Promise<string> => {
      if (taken.has(path) || (await this.named(entered, path))) {
        throw new Error(`A file named ${baseOf(path)} is already there. Replace it, or pick another name.`);
      }
      taken.add(path);
      return path;
    };
    const rows: RunnerFileChange[] = [];
    for (const change of input.changes) {
      const row = file(change.uploadId);
      switch (change.op) {
        case 'rename': {
          if (change.to.includes('/')) throw new Error('A new name has no folder in it. Use move for that.');
          const path = await free(scopedPath(dirOf(row.name), change.to));
          rows.push({ op: 'rename', uploadId: row.id, from: row.name, path });
          break;
        }
        case 'move': {
          const dir = change.to.trim().replace(/\/+$/, '');
          const into = dir === '' || dir === folder ? folder : scopedPath(folder, dir);
          const path = await free(`${into}/${baseOf(row.name)}`);
          rows.push({ op: 'move', uploadId: row.id, from: row.name, path });
          break;
        }
        case 'remove':
          rows.push({
            op: 'remove',
            uploadId: row.id,
            from: row.name,
            path: await this.removedPath(entered, folder, row.name, taken)
          });
          break;
        case 'replace': {
          const draft = file(change.with);
          rows.push(
            {
              op: 'kept',
              uploadId: row.id,
              from: row.name,
              path: await this.removedPath(entered, folder, row.name, taken)
            },
            { op: 'edit', uploadId: draft.id, from: draft.name, path: row.name }
          );
          break;
        }
      }
    }
    return { id: randomUUID(), status: 'pending', question: changeQuestion(folder, rows), rows, at: this.iso() };
  }

  /** Is this pending set past its day? */
  expired(set: RunnerChangeSet): boolean {
    return set.status === 'pending' && this.now() - Date.parse(set.at) > PENDING_MS;
  }

  /** Move each file from where the row says it is to where it goes, in
   *  order; a file no longer there is left out. Resolves the rows done. */
  private async moveAll(steps: { uploadId: string; from: string; to: string; row: RunnerFileChange }[]) {
    const done: RunnerFileChange[] = [];
    for (const step of steps) {
      const moved = await this.db.query<{ id: string }>(
        'UPDATE "Upload" SET "name" = $3 WHERE "id" = $1 AND "name" = $2 RETURNING "id"',
        [step.uploadId, step.from, step.to]
      );
      if (moved.length > 0) done.push(step.row);
    }
    return done;
  }

  /**
   * The owner's answer (`vaultAskChange`): yes applies a pending set, no
   * refuses it, undo puts an applied set back (a draft it wrote goes to
   * `Removed/`). Only the owner (ask.ts checks the action; this checks the
   * role again).
   */
  async decide(
    set: RunnerChangeSet,
    decision: 'yes' | 'no' | 'undo',
    entered: VaultCaller,
    folder: string,
    actor: Omit<AuditEntry, 'action'>
  ): Promise<RunnerChangeSet> {
    if (entered.role !== 'owner') throw new Error(CHANGE_OWNER_ONLY);
    const line = (action: AuditEntry['action'], row?: RunnerFileChange, result?: string): AuditEntry => ({
      ...actor,
      action,
      uploadId: row?.uploadId ?? null,
      path: row?.path ?? folder,
      ...(result ? { result } : {})
    });
    if (decision === 'undo') {
      if (set.status !== 'applied') throw new Error('There is nothing to undo.');
      const scoped: VaultCaller = { ...entered, folder };
      const steps = [];
      for (const row of [...set.rows].reverse()) {
        const to = row.from ?? (await this.removedPath(scoped, folder, row.path, new Set()));
        steps.push({ uploadId: row.uploadId, from: row.path, to, row });
      }
      const done = await this.moveAll(steps);
      await this.store.audit([line('undo', undefined, `${done.length} of ${set.rows.length} put back`)]);
      return { ...set, status: 'undone' };
    }
    if (set.status !== 'pending') throw new Error(CHANGE_GONE);
    if (this.expired(set)) return { ...set, status: 'expired' };
    if (decision === 'no') {
      await this.store.audit([line('refused')]);
      return { ...set, status: 'refused' };
    }
    const rows = await this.moveAll(
      set.rows.map((row) => ({ uploadId: row.uploadId, from: row.from ?? row.path, to: row.path, row }))
    );
    await this.store.audit([
      line('approved', undefined, `${rows.length} of ${set.rows.length} changed`),
      ...rows.filter((row) => row.op !== 'kept').map((row) => line(row.op as AuditEntry['action'], row))
    ]);
    return { ...set, status: 'applied', rows };
  }
}
