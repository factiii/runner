import type { VaultObjectStore } from '@shared/all/domains/vaultStore';
import { FsObjectStore } from '@shared/vault-core/objectStore';

import type { VaultDb } from './db';

// A runner store's backup merged into the store (.specs/oakbox-stores.md →
// Backups for the runner stores; Jon, 2026-11-24): what the backup holds and
// the store does not is added, nothing already there is changed, as the
// Factiii's restore does. A file is its Upload row, its post and its words;
// a note is its post and words. Both are matched by their ids (the Upload's
// id, the post's uuid), never by the integer ids, which two stores reuse.
//
// A restored file is PENDING again, so the ingest rebuilds its vectors from
// its words, as a new file's. The backup's bytes open under the key of the
// store it came from (`vk`) and are written under this store's, so a backup
// of another computer's store works the same way.
//
// Not restored: OneDrive files (the sync brings them back), synced folders,
// Ask chats, tags and the viewing data.

export type MergeDb = Pick<VaultDb, 'query' | 'batch' | 'close'>;
export type MergeResult = { files: number; notes: number; missing: string[] };

type PostRow = {
  uuid: string;
  userId: number;
  title: string | null;
  content: string;
  status: string;
  createdAt: string;
  id: number;
  /** The file's Upload row as JSON, or null for a note. */
  upload: string | null;
};
type ContentRow = { postId: number; seq: number; text: string; page: number | null };

const POSTS_SQL = `
  SELECT p."id", p."uuid"::text AS "uuid", p."userId", p."title", p."content", p."status"::text AS "status",
         p."createdAt"::text AS "createdAt",
         (SELECT row_to_json(u)::text FROM "_postUploads" pu JOIN "Upload" u ON u."id" = pu."B"
           WHERE pu."A" = p."id" ORDER BY u."id" LIMIT 1) AS "upload"
    FROM "Post" p
   WHERE p."parentPostId" IS NULL`;

/** One post with its words and, for a file, its Upload row and link. */
const INSERT_SQL = `
  WITH upload AS (
    INSERT INTO "Upload" SELECT * FROM json_populate_record(NULL::"Upload", $8::json) WHERE $8::json IS NOT NULL
    RETURNING "id"
  ), post AS (
    INSERT INTO "Post" ("uuid", "userId", "title", "content", "status", "createdAt", "updatedAt")
    VALUES ($1::uuid, $2, $3, $4, $5::"PostStatus", $6::timestamp, CURRENT_TIMESTAMP)
    RETURNING "id"
  ), content AS (
    INSERT INTO "PostContent" ("postId", "seq", "text", "page")
    SELECT post."id", t.seq, t.text, t.page
      FROM post, json_to_recordset($7::json) AS t(seq int, text text, page int)
  )
  INSERT INTO "_postUploads" ("A", "B") SELECT post."id", upload."id" FROM post, upload`;

export async function mergeBackup(options: {
  backup: MergeDb;
  /** The backup's files folder, and the key they open under. */
  objectsDir: string;
  vk: Buffer;
  live: { db: Pick<VaultDb, 'query' | 'batch'>; objects: VaultObjectStore };
}): Promise<MergeResult> {
  const { backup, live } = options;
  const files = new FsObjectStore(options.objectsDir, Date.now, undefined, () => options.vk);
  const posts = await backup.query<PostRow>(POSTS_SQL);
  const have = new Set(
    (
      await live.db.query<{ uuid: string }>('SELECT "uuid"::text AS "uuid" FROM "Post" WHERE "uuid" = ANY($1::uuid[])', [
        posts.map((p) => p.uuid)
      ])
    ).map((row) => row.uuid)
  );
  const uploads = posts.flatMap((p) => (p.upload ? [(JSON.parse(p.upload) as { id: string }).id] : []));
  const haveUploads = new Set(
    (await live.db.query<{ id: string }>('SELECT "id" FROM "Upload" WHERE "id" = ANY($1::text[])', [uploads])).map(
      (row) => row.id
    )
  );
  const result: MergeResult = { files: 0, notes: 0, missing: [] };
  for (const post of posts.filter((p) => !have.has(p.uuid))) {
    let upload: Record<string, unknown> | null = null;
    if (post.upload) {
      upload = JSON.parse(post.upload) as Record<string, unknown>;
      // A file already here under another post, or one OneDrive holds.
      if (haveUploads.has(upload.id as string) || upload.uploadSource !== 'S3') continue;
      const key = upload.key as string;
      const head = await files.head(key);
      if (!head) {
        result.missing.push((upload.name as string | null) ?? key);
        continue;
      }
      if (!(await live.objects.head(key))) await live.objects.put(key, await files.get(key), head.contentType);
      upload = { ...upload, ingestStatus: 'PENDING', ingestError: null, vaultFolderId: null };
    }
    const words = await backup.query<ContentRow>(
      'SELECT "postId", "seq", "text", "page" FROM "PostContent" WHERE "postId" = $1 ORDER BY "seq"',
      [post.id]
    );
    await live.db.batch([
      {
        sql: INSERT_SQL,
        params: [
          post.uuid,
          post.userId,
          post.title,
          post.content,
          post.status,
          post.createdAt,
          JSON.stringify(words.map(({ seq, text, page }) => ({ seq, text, page }))),
          upload && JSON.stringify(upload)
        ]
      }
    ]);
    if (upload) result.files += 1;
    else result.notes += 1;
  }
  return result;
}
