import type { RunnerFactiiiCall, RunnerFactiiiPublished, RunnerOnlyFactiii } from '@shared/all/domains/electron';
import { RUNNER_FILE_NOT_HERE } from '@shared/all/validators';

import type { VaultDb } from './db';
import { utc } from './posts';

// Factiiis made on the runner itself (.specs/factiiis.md "Factiiis on a
// runner", Jon 2026-12-30): private to the store until their owner publishes
// them to Factiii. A row here always has an id below zero, and Factiii's own
// ids are always above it, so the two never collide in the columns that
// already hold factiii ids (PostFactiiiCount, FactiiiShare) and the sign
// alone says which a tag is: below zero is only on this runner, above it is
// Factiii's. The database refuses any other id in this table.

/** Beside the generated tables (db.ts `migrate`): where the ids come from,
 *  the rule that they stay below zero, and the record of each one published
 *  (which id Factiii gave it, and when). */
export const FACTIII_MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: 'runner_0201_factiiis',
    sql: `CREATE SEQUENCE "RunnerFactiiiId";
ALTER TABLE "Factiii" ADD CONSTRAINT "Factiii_runner_only" CHECK ("id" < 0);
CREATE TABLE "RunnerFactiiiSync" (
  "factiiiId" INTEGER NOT NULL PRIMARY KEY CHECK ("factiiiId" < 0),
  "serverId" INTEGER NOT NULL CHECK ("serverId" > 0),
  "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);`
  }
];

export const FACTIII_NAME_TAKEN = 'You already have a factiii with that name on this runner.';

const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'factiii';

const COLUMNS = `f."id", f."name", f."slug", f."description",
  (SELECT count(*)::int FROM "PostFactiiiCount" c WHERE c."factiiiId" = f."id") AS "posts"`;

export class RunnerFactiiis {
  constructor(
    private readonly db: VaultDb,
    private readonly ownerId: number
  ) {}

  /** The owner's factiiis here. `readableUpload`, for anyone else: SQL over
   *  the upload `u` that says they read it; they are told only of the
   *  factiiis on files they read. */
  async list(readableUpload?: { sql: string; params: unknown[] }): Promise<RunnerOnlyFactiii[]> {
    if (!readableUpload) {
      return this.db.query<RunnerOnlyFactiii>(
        `SELECT ${COLUMNS} FROM "Factiii" f WHERE f."userId" = $1 ORDER BY f."name"`,
        [this.ownerId]
      );
    }
    return this.db.query<RunnerOnlyFactiii>(
      `SELECT ${COLUMNS} FROM "Factiii" f
        WHERE EXISTS (
          SELECT 1 FROM "PostFactiiiCount" c
            JOIN "_postUploads" pu ON pu."A" = c."postId"
            JOIN "Upload" u ON u."id" = pu."B"
           WHERE c."factiiiId" = f."id" ${readableUpload.sql})
        ORDER BY f."name"`,
      readableUpload.params
    );
  }

  /** The ones the owner published to Factiii: the id Factiii gave each, and
   *  when. Their tags here name that id now. */
  published(): Promise<RunnerFactiiiPublished[]> {
    return this.db.query<RunnerFactiiiPublished>(
      `SELECT "serverId", ${utc('"syncedAt"')} AS "syncedAt" FROM "RunnerFactiiiSync" ORDER BY "syncedAt"`
    );
  }

  /** The owner's calls: make, change, delete, tag, and record a publish. */
  async handle(call: Exclude<RunnerFactiiiCall, { op: 'list' }>): Promise<RunnerOnlyFactiii[]> {
    switch (call.op) {
      case 'save': {
        const slug = slugOf(call.name);
        const [taken] = await this.db.query(
          `SELECT 1 FROM "Factiii" WHERE "userId" = $1 AND "slug" = $2 AND "id" <> COALESCE($3::int, 0)`,
          [this.ownerId, slug, call.id ?? null]
        );
        if (taken) throw new Error(FACTIII_NAME_TAKEN);
        const rows = await this.db.query(
          call.id === undefined
            ? `INSERT INTO "Factiii" ("id", "name", "slug", "description", "userId", "updatedAt")
               SELECT -nextval('"RunnerFactiiiId"')::int, $2, $3, $4, $1, CURRENT_TIMESTAMP
                -- Two saves of one name at once: the second makes nothing.
                WHERE NOT EXISTS (SELECT 1 FROM "Factiii" WHERE "userId" = $1 AND "slug" = $3)
               RETURNING "id"`
            : `UPDATE "Factiii" SET "name" = $2, "slug" = $3, "description" = $4, "updatedAt" = CURRENT_TIMESTAMP
                WHERE "userId" = $1 AND "id" = $5 RETURNING "id"`,
          [this.ownerId, call.name, slug, call.description ?? null, ...(call.id === undefined ? [] : [call.id])]
        );
        if (rows.length === 0) throw new Error(call.id === undefined ? FACTIII_NAME_TAKEN : RUNNER_FILE_NOT_HERE);
        break;
      }
      case 'delete':
        // Its tags and any share naming it go with it.
        await this.db.batch([
          { sql: 'DELETE FROM "PostFactiiiCount" WHERE "factiiiId" = $1 AND $1 < 0', params: [call.id] },
          { sql: 'DELETE FROM "FactiiiShare" WHERE "factiiiId" = $1 AND $1 < 0', params: [call.id] },
          { sql: 'DELETE FROM "Factiii" WHERE "id" = $1 AND "userId" = $2', params: [call.id, this.ownerId] }
        ]);
        break;
      case 'tag': {
        const rows = call.on
          ? await this.db.query(
              `WITH c AS (
                 INSERT INTO "PostFactiiiCount" ("factiiiId", "postId")
                 SELECT f."id", pu."A" FROM "Factiii" f, "_postUploads" pu
                   JOIN "Post" p ON p."id" = pu."A"
                  WHERE f."id" = $1 AND f."userId" = $3 AND pu."B" = $2
                    AND p."userId" = $3 AND p."parentPostId" IS NULL
                 ON CONFLICT ("factiiiId", "postId") DO UPDATE SET "factiiiId" = EXCLUDED."factiiiId"
                 RETURNING "id"
               )
               INSERT INTO "PostFactiii" ("postFactiiiCountId", "userId", "status", "updatedAt")
               SELECT c."id", $3, 'APPROVED', CURRENT_TIMESTAMP FROM c
                WHERE NOT EXISTS (SELECT 1 FROM "PostFactiii" t WHERE t."postFactiiiCountId" = c."id")
               RETURNING (SELECT count(*) FROM c) AS "n"`,
              [call.id, call.uploadId, this.ownerId]
            )
          : await this.db.query(
              `DELETE FROM "PostFactiiiCount" c USING "_postUploads" pu
                WHERE c."factiiiId" = $1 AND $1 < 0 AND c."postId" = pu."A" AND pu."B" = $2 RETURNING c."id"`,
              [call.id, call.uploadId]
            );
        // An untag of a tag already gone is fine; a tag that named no file
        // or no factiii of the owner's is refused.
        if (call.on && rows.length === 0 && !(await this.tagged(call.id, call.uploadId))) {
          throw new Error(RUNNER_FILE_NOT_HERE);
        }
        break;
      }
      case 'published': {
        // Factiii made it: its tags here now name Factiii's id, the record
        // says so, and the runner's own row is gone. No post was sent.
        const [mine] = await this.db.query(
          'SELECT 1 FROM "Factiii" WHERE "id" = $1 AND "userId" = $2',
          [call.id, this.ownerId]
        );
        if (!mine) throw new Error(RUNNER_FILE_NOT_HERE);
        await this.db.batch([
          {
            sql: `INSERT INTO "RunnerFactiiiSync" ("factiiiId", "serverId") VALUES ($1, $2)`,
            params: [call.id, call.serverId]
          },
          {
            // A post already carrying Factiii's one keeps that tag.
            sql: `DELETE FROM "PostFactiiiCount" c WHERE c."factiiiId" = $1
                   AND EXISTS (SELECT 1 FROM "PostFactiiiCount" o
                                WHERE o."postId" = c."postId" AND o."factiiiId" = $2)`,
            params: [call.id, call.serverId]
          },
          {
            sql: 'UPDATE "PostFactiiiCount" SET "factiiiId" = $2 WHERE "factiiiId" = $1',
            params: [call.id, call.serverId]
          },
          // A share naming the runner's one goes with it, as when it is deleted.
          { sql: 'DELETE FROM "FactiiiShare" WHERE "factiiiId" = $1 AND $1 < 0', params: [call.id] },
          { sql: 'DELETE FROM "Factiii" WHERE "id" = $1', params: [call.id] }
        ]);
        break;
      }
    }
    return this.list();
  }

  private async tagged(factiiiId: number, uploadId: string): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT 1 FROM "PostFactiiiCount" c JOIN "_postUploads" pu ON pu."A" = c."postId"
        WHERE c."factiiiId" = $1 AND pu."B" = $2`,
      [factiiiId, uploadId]
    );
    return rows.length > 0;
  }
}
