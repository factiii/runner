import { createHash } from 'node:crypto';

import type { BoardAgentActionMap, RunnerAuditRow } from '@shared/all/domains/electron';
import { vaultAuditSchema } from '@shared/all/validators';

import type { VaultDb } from './db';
import { underFolder } from './service';

// A store's audit log (.specs/runner-chat-files.md "Audit log"): who, which
// file, what and when, for everything an AI does with the store's files and
// every change the owner approves. One table in the store's OWN database, so
// the Vault's log is sealed with the Vault and readable only while it is
// unlocked, and no file name sits in plaintext on disk. Never a question, an
// answer or a file's text. Kept until the owner clears it.
//
// Each row carries the hash of the row before it, so a quiet edit shows
// (`intact`).

export const AUDIT_MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: 'runner_0005_audit',
    sql: `CREATE TABLE "RunnerAudit" (
  "id" SERIAL PRIMARY KEY,
  "at" TEXT NOT NULL,
  "userId" INTEGER NOT NULL,
  "who" TEXT NOT NULL,
  "chatId" TEXT,
  "engine" TEXT,
  "model" TEXT,
  "action" TEXT NOT NULL,
  "uploadId" TEXT,
  "path" TEXT,
  "result" TEXT NOT NULL,
  "prev" TEXT NOT NULL,
  "hash" TEXT NOT NULL
);`
  }
];

/** What an AI or the owner did. `engine-refused`: an engine the store does
 *  not allow was asked for (the Vault's Ollama-only rule). */
export type AuditAction =
  | 'read'
  | 'search'
  | 'draft'
  | 'propose'
  | 'approved'
  | 'refused'
  | 'rename'
  | 'move'
  | 'remove'
  | 'edit'
  | 'undo'
  | 'cleared'
  | 'engine-refused';

/** Who a line is about, and the chat and model it happened in. */
export type AuditActor = {
  userId: number;
  who: string;
  chatId?: string | null;
  engine?: string | null;
  model?: string | null;
};

export type AuditEntry = AuditActor & {
  action: AuditAction;
  uploadId?: string | null;
  path?: string | null;
  result?: string;
};

type StoredRow = RunnerAuditRow & { prev: string; hash: string };

const PAGE = 100;
const FIRST = '';
const COLUMNS =
  '"id", "at", "userId", "who", "chatId", "engine", "model", "action", "uploadId", "path", "result", "prev", "hash"';

const hashOf = (prev: string, row: Omit<RunnerAuditRow, 'id'>): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        prev,
        row.at,
        row.userId,
        row.who,
        row.chatId,
        row.engine,
        row.model,
        row.action,
        row.uploadId,
        row.path,
        row.result
      ])
    )
    .digest('hex');

export class VaultAudit {
  /** Writes go one after another, each on the hash of the one before. */
  private tail: Promise<unknown> = Promise.resolve();
  private last: string | null = null;

  constructor(
    private readonly db: VaultDb,
    private readonly now: () => number = Date.now
  ) {}

  /** Write lines, in order. */
  add(entries: AuditEntry[]): Promise<void> {
    const run = this.tail.then(async () => {
      if (this.last === null) {
        const [row] = await this.db.query<{ hash: string }>(
          'SELECT "hash" FROM "RunnerAudit" ORDER BY "id" DESC LIMIT 1'
        );
        this.last = row?.hash ?? FIRST;
      }
      let prev = this.last;
      const statements = entries.map((entry) => {
        const row = {
          at: new Date(this.now()).toISOString(),
          userId: entry.userId,
          who: entry.who,
          chatId: entry.chatId ?? null,
          engine: entry.engine ?? null,
          model: entry.model ?? null,
          action: entry.action,
          uploadId: entry.uploadId ?? null,
          path: entry.path ?? null,
          result: entry.result ?? 'ok'
        };
        const hash = hashOf(prev, row);
        const statement = {
          sql: `INSERT INTO "RunnerAudit" ("at", "userId", "who", "chatId", "engine", "model", "action", "uploadId", "path", "result", "prev", "hash")
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          params: [...Object.values(row), prev, hash]
        };
        prev = hash;
        return statement;
      });
      if (statements.length === 0) return;
      await this.db.batch(statements);
      this.last = prev;
    });
    // A failed write does not stop the ones after it.
    this.tail = run.catch(() => {
      this.last = null;
    });
    return run;
  }

  /** `vaultAudit`, for the owner (vault-core/access.ts). */
  async handle(payload: unknown, actor: AuditActor): Promise<BoardAgentActionMap['vaultAudit']['result']> {
    const input = vaultAuditSchema.parse(payload);
    if (input.op === 'clear') {
      await this.tail;
      await this.db.batch([{ sql: 'DELETE FROM "RunnerAudit"' }]);
      this.last = FIRST;
      // The log starts again with who cleared it.
      await this.add([{ ...actor, action: 'cleared' }]);
    }
    await this.tail;
    const limit = input.limit ?? PAGE;
    const under = underFolder(input.folder);
    const rows = await this.db.query<StoredRow>(
      `SELECT ${COLUMNS} FROM "RunnerAudit"
        WHERE ($1::int IS NULL OR "id" < $1)
          AND ($2::text IS NULL OR "path" LIKE $2 OR "path" = $3)
        ORDER BY "id" DESC LIMIT $4`,
      [input.before ?? null, under, input.folder ?? null, limit + 1]
    );
    const page = rows.slice(0, limit);
    // Each row is its own hash, and (with no folder filter, where the page
    // is consecutive) follows the row under it.
    const intact = page.every(
      ({ id: _id, prev, hash, ...row }, i) =>
        hash === hashOf(prev, { ...row, userId: Number(row.userId) }) &&
        (under !== null || i === page.length - 1 || prev === page[i + 1].hash)
    );
    return {
      rows: page.map(({ prev: _prev, hash: _hash, ...row }) => ({
        ...row,
        id: Number(row.id),
        userId: Number(row.userId)
      })),
      more: rows.length > limit,
      intact
    };
  }
}
